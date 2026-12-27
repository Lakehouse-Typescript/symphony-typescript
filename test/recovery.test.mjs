import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Orchestrator, SymphonyError, serveStatus } from '../dist/index.js'
import { fixture, issue, quiet, until } from './support.mjs'

const cli = resolve('dist/cli.js')
const run = promisify(execFile)
const hold = async ({ signal }) => {
  if (!signal.aborted) await once(signal, 'abort')
}
const block = async () => {
  throw new SymphonyError('turn_input_required', 'Input requested')
}
const command = (mode) => 'node "' + resolve('test/stdio-fixture.mjs') + '" ' + mode
const root = (dir) => join(dir, 'jobs')
const runtime = async (t, path, worker) => {
  const service = await Orchestrator.create(path, { log: quiet, worker })
  t.after(() => service.stop())
  return service
}
const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  )
async function checkpoint(dir) {
  const files = (await readdir(root(dir))).filter((s) => s.endsWith('.json'))
  assert.equal(files.length, 1)
  return join(root(dir), files[0])
}

test('an exclusive root protects startup cleanup, manual polls and real subprocesses through teardown', async (t) => {
  const { path, dir, board } = await fixture(t, { codex: { command: command('slow-turn') } }, [issue()])
  const service = await runtime(t, path)
  await service.start()
  const launch = join(root(dir), 'DEMO-1/launch.json')
  await until(() => exists(launch))
  const before = await readFile(launch, 'utf8')
  const other = await runtime(t, path, hold)
  await assert.rejects(other.tick(), { category: 'workspace_busy' })
  await board([issue('1', { state: 'Done' })])
  await assert.rejects(other.start(), { category: 'workspace_busy' })
  await assert.rejects(
    run(process.execPath, [cli, path], { timeout: 15000 }),
    (e) => e.code === 1 && /workspace_busy/.test(e.stderr),
  )
  assert.equal(await readFile(launch, 'utf8'), before)
  await service.stop()
  await other.start()
  assert.equal(await exists(launch), false)
})

test(
  'after a crash an orphan hook keeps the lock, then a fresh tracker read recovers the attempt',
  { timeout: 30000 },
  async (t) => {
    const { path, dir, board } = await fixture(
      t,
      {
        hooks: {
          before_run:
            'echo started > started; for i in {1..100}; do if test -f release; then exit 0; fi; sleep .05; done',
        },
      },
      [issue()],
    )
    const child = spawn(process.execPath, [cli, path], { stdio: 'ignore' })
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    })
    const folder = join(root(dir), 'DEMO-1')
    await until(() => exists(join(folder, 'started')))
    const exit = once(child, 'exit')
    child.kill('SIGKILL')
    await exit
    const seen = []
    const next = await runtime(t, path, async (c) => {
      seen.push(c)
      await hold(c)
    })
    await assert.rejects(next.start(), { category: 'workspace_busy' })
    await board([issue('1', { title: 'Edited while stopped' })])
    await writeFile(join(folder, 'release'), '')
    await until(async () => {
      try {
        await next.start()
        return true
      } catch (e) {
        if (e.category !== 'workspace_busy') throw e
        return false
      }
    })
    await until(() => seen.length === 1)
    assert.equal(seen[0].attempt, 1)
    assert.equal(seen[0].issue.title, 'Edited while stopped')
    await next.tick()
    assert.equal(seen.length, 1)
  },
)

test('input requests pause the actual session across polls and restarts until explicit CLI resume', async (t) => {
  const settings = { codex: { command: command('user-input') }, agent: { max_retry_backoff_ms: 30 } }
  const { path, dir, edit } = await fixture(t, settings, [
    issue('1', { description: 'private body', title: 'private title' }),
  ])
  const first = await runtime(t, path)
  await first.start()
  await until(() => first.snapshot().counts.blocked === 1)
  await delay(100)
  await first.tick()
  assert.equal(first.snapshot().counts.retrying, 0)
  assert.equal(first.detail('DEMO-1').status, 'blocked')
  assert.equal(
    (await readFile(join(root(dir), 'DEMO-1/messages.ndjson'), 'utf8')).split('turn/start').length,
    2,
  )
  const file = await checkpoint(dir)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.doesNotMatch(await readFile(file, 'utf8'), /private body|private title|session|token|prompt/)
  await first.stop()
  await edit({ codex: { command: command('slow-turn') } })
  const second = await runtime(t, path)
  await second.start()
  assert.equal(second.snapshot().counts.blocked, 1)
  assert.equal(second.snapshot().blocked[0].title, 'private title')
  assert.equal(second.snapshot().counts.running, 0)
  const server = await serveStatus(second, 0)
  t.after(() => server.close())
  const args = [cli, '--resume', 'DEMO-1', '--port', new URL(server.url).port]
  const result = await run(process.execPath, args, { cwd: dir, timeout: 15000 })
  assert.match(result.stderr, /resumed/)
  assert.equal(second.snapshot().counts.blocked, 0)
  assert.equal(second.detail('DEMO-1').attempts.current_retry_attempt, 1)
  await assert.rejects(run(process.execPath, args, { cwd: dir }), /resume_failed/)
  await until(
    async () =>
      (await readFile(join(root(dir), 'DEMO-1/messages.ndjson'), 'utf8')).split('turn/start').length === 3,
  )
})

test('blocked tasks recheck labels, capacity and tracker health, and resume once under contention', async (t) => {
  const task = issue('1', { identifier: 'demo/1', labels: ['ready'] })
  const { dir, path, board } = await fixture(
    t,
    {
      agent: { max_concurrent_agents: 1 },
      tracker: { kind: 'file', provider: { path: 'tasks.json' }, required_labels: ['Ready'] },
    },
    [task],
  )
  const attempts = []
  const service = await runtime(t, path, async (c) => {
    attempts.push(c)
    if (c.issue.id === '1' && c.attempt === null) return block()
    return hold(c)
  })
  await service.tick()
  await until(() => service.snapshot().counts.blocked)
  const server = await serveStatus(service, 0)
  t.after(() => server.close())
  const url = server.url + '/api/v1/demo%2F1/resume'
  const post = (headers = {}) => fetch(url, { method: 'POST', headers })
  assert.equal((await fetch(url)).status, 405)
  assert.equal((await post({ origin: 'https://example.com' })).status, 403)
  assert.equal((await post({ 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  await writeFile(join(dir, 'tasks.json'), 'bad')
  assert.equal((await post()).status, 503)
  await board([{ ...task, labels: [] }])
  assert.equal((await post()).status, 409)
  await board([task, issue('2', { labels: ['ready'] })])
  await service.tick()
  assert.equal((await (await post()).json()).error.code, 'busy')
  await board([{ ...task, title: 'Updated instructions' }])
  await service.tick()
  await until(() => service.snapshot().counts.running === 0)
  const responses = await Promise.all([post(), post()])
  assert.deepEqual(responses.map((r) => r.status).sort(), [202, 404])
  assert.equal(attempts.length, 3)
  assert.equal(attempts.at(-1).issue.title, 'Updated instructions')
})
test('terminal changes release blocked reservations and clean the workspace', async (t) => {
  const { path, dir, board } = await fixture(t, {}, [issue()])
  const service = await runtime(t, path, block)
  await service.tick()
  await until(() => service.snapshot().counts.blocked)
  const folder = join(root(dir), 'DEMO-1')
  await mkdir(folder)
  await board([issue('1', { state: 'Done' })])
  await service.tick()
  assert.equal(await exists(folder), false)
  assert.equal(service.snapshot().counts.blocked, 0)
  assert.equal(service.detail('DEMO-1'), undefined)
  assert.deepEqual(JSON.parse(await readFile(await checkpoint(dir), 'utf8')).claims, [])
})
test('restart keeps the original retry deadline and attempt count', async (t) => {
  const { path } = await fixture(t, { agent: { max_retry_backoff_ms: 950 } }, [issue()])
  const first = await runtime(t, path, async () => {
    throw new SymphonyError('turn_failed', 'transient')
  })
  await first.tick()
  await until(() => first.snapshot().counts.retrying === 1)
  const due = Date.parse(first.snapshot().retrying[0].due_at)
  await first.stop()
  await delay(120)
  const attempts = []
  const second = await runtime(t, path, async (c) => {
    attempts.push(c.attempt)
    await hold(c)
  })
  await second.start()
  assert.ok(Math.abs(Date.parse(second.snapshot().retrying[0].due_at) - due) < 20)
  assert.deepEqual(attempts, [])
  await until(() => attempts.length > 0)
  assert.deepEqual(attempts, [1])
  assert.ok(Date.now() >= due - 20)
})
test('tracker scopes keep separate blocked claims, and invalid recovery files prevent dispatch', async (t) => {
  const { path, edit, dir } = await fixture(t, {}, [issue()])
  const first = await runtime(t, path, block)
  await first.tick()
  await until(() => first.snapshot().counts.blocked)
  const file = await checkpoint(dir)
  await writeFile(join(dir, 'alt.json'), JSON.stringify([issue('1', { title: 'Other board' })]))
  await edit({ tracker: { kind: 'file', provider: { path: 'alt.json' } } })
  await first.tick()
  await until(() => first.snapshot().blocked[0]?.title === 'Other board')
  await edit({})
  await first.tick()
  assert.equal(first.snapshot().blocked[0].title, 'Work 1')
  await first.stop()
  await writeFile(file, '{"version":1,"claims":[{}]}')
  const other = await runtime(t, path, hold)
  await assert.rejects(other.start(), { category: 'recovery_invalid' })
  assert.equal(other.snapshot().running.length, 0)
  await writeFile(file, '{"version":1,"claims":[]}')
  await other.start()
  assert.equal(other.snapshot().running.length, 1)
})

test('a storage failure pauses dispatch before a worker can touch the workspace', async (t) => {
  const { dir, path, board } = await fixture(t)
  let calls = 0
  const service = await runtime(t, path, async () => {
    calls++
  })
  await service.tick()
  const { rename } = await import('node:fs/promises')
  await rename(root(dir), join(dir, 'moved'))
  await board([issue()])
  await service.tick()
  assert.match(service.snapshot().last_error, /recovery_write_failed/)
  await service.tick()
  assert.equal(calls, 0)
})

test('a switch to a busy root preserves the last valid binding and retries after release', async (t) => {
  const { path, dir, edit } = await fixture(t, {}, [issue()])
  const { path: otherPath } = await fixture(t, { workspace: { root: join(dir, 'other') } })
  const owner = await runtime(t, otherPath, hold)
  await owner.start()
  const service = await runtime(t, path, hold)
  await service.tick()
  await edit({ workspace: { root: 'other' } })
  await service.tick()
  assert.match(service.snapshot().last_error, /workspace_busy/)
  assert.equal(service.detail('DEMO-1').workspace.path, join(root(dir), 'DEMO-1'))
  await owner.stop()
  await service.tick()
  await until(
    () =>
      !service.snapshot().running.length ||
      service.detail('DEMO-1').workspace.path === join(dir, 'other/DEMO-1'),
  )
  await service.tick()
  assert.equal(service.snapshot().last_error, null)
  assert.equal(service.detail('DEMO-1').workspace.path, join(dir, 'other/DEMO-1'))
})
