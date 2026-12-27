import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAttempt } from '../dist/index.js'
import { telemetry } from '../dist/session.js'
import { fixture, issue, quiet, workflow, until } from './support.mjs'

const script = fileURLToPath(new URL('./stdio-fixture.mjs', import.meta.url))
async function context(t, mode, settings = {}) {
  const { dir } = await fixture(t)
  const opts = {
    agent: { max_turns: 2 },
    hooks: { after_run: 'echo cleaned > after' },
    ...settings,
    codex: {
      command: 'node ' + JSON.stringify(script) + ' ' + mode,
      read_timeout_ms: 10000,
      turn_timeout_ms: 2500,
      ...settings.codex,
    },
  }
  const cwd = join(dir, 'jobs', 'DEMO-1')
  const events = []
  const abort = new AbortController()
  const read = (path) => readFile(join(cwd, path), 'utf8')
  const messages = async () =>
    (await read('messages.ndjson'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  const ctx = {
    issue: issue('1', { native_ref: { ticket_id: 'native' } }),
    workflow: workflow(dir, opts),
    log: quiet,
    tracker: { secretEnvironmentNames: ['SYMPHONY_FIXTURE_KEY'] },
    signal: abort.signal,
    attempt: null,
    refresh: async () => issue(),
    onEvent: (e) => events.push(e),
  }
  return { cwd, ctx, events, messages, read, abort }
}

test('handshake, isolated cwd, credential removal, per-turn policy, framing and same-thread continuation', async (t) => {
  const { ctx, events, messages, read, cwd } = await context(t, 'success')
  const saved = {
    LINEAR_API_KEY: process.env.LINEAR_API_KEY,
    SYMPHONY_FIXTURE_KEY: process.env.SYMPHONY_FIXTURE_KEY,
  }
  try {
    process.env.LINEAR_API_KEY = 'fixture'
    process.env.SYMPHONY_FIXTURE_KEY = 'fixture'
    await runAttempt(ctx)
  } finally {
    for (const [key, val] of Object.entries(saved))
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
  }
  const launch = JSON.parse(await read('launch.json'))
  assert.equal(launch.cwd, cwd)
  assert.equal(launch.secret, false)
  const sent = await messages()
  assert.deepEqual(
    sent.map((m) => m.method),
    ['initialize', 'initialized', 'thread/start', 'thread/name/set', 'turn/start', 'turn/start'],
  )
  assert.equal(sent[0].params.capabilities.experimentalApi, true)
  assert.ok(sent[0].params.clientInfo.version)
  assert.equal(sent[2].params.cwd, cwd)
  assert.equal(sent[2].params.approvalPolicy, 'never')
  assert.equal(sent[2].params.sandbox, 'workspace-write')
  assert.equal(sent[4].params.sandboxPolicy.networkAccess, false)
  assert.deepEqual(sent[4].params.sandboxPolicy.writableRoots, [cwd])
  assert.equal(sent[4].params.input[0].text, 'Task DEMO-1')
  assert.match(sent[5].params.input[0].text, /Continue working/)
  assert.doesNotMatch(sent[5].params.input[0].text, /Task DEMO-1/)
  assert.equal(sent[4].params.threadId, sent[5].params.threadId)
  assert.equal(sent[5].params.cwd, cwd)
  assert.deepEqual(
    events.filter((e) => e.event === 'session_started').map((e) => e.session_id),
    ['thread-1', 'thread-2'],
  )
  assert.equal(events.filter((e) => e.event === 'malformed').length, 1)
  assert.equal(events.filter((e) => e.usage?.total_tokens).at(-1).usage.total_tokens, 140)
  assert.deepEqual(events.find((e) => e.rate_limits).rate_limits, { remaining: 15 })
  assert.equal((await read('after')).trim(), 'cleaned')
})
test('host tools receive the bound issue, unsupported tools fail and permissions stay narrow', async (t) => {
  const { ctx, messages } = await context(t, 'tools', {
    agent: { max_turns: 1 },
    codex: { thread_sandbox: 'read-only', turn_sandbox_policy: { type: 'readOnly' } },
  })
  const called = []
  ctx.tracker.tools = [
    { type: 'function', name: 'test_query', description: 'Local fixture', inputSchema: { type: 'object' } },
  ]
  ctx.tracker.executeTool = async (name, args, task) => {
    called.push([name, args, task.native_ref])
    return { success: true, output: { answer: 'ok' } }
  }
  await runAttempt(ctx)
  const rows = await messages()
  const reply = (id) => rows.find((m) => m.id === id).result
  assert.deepEqual(called, [['test_query', { query: 'viewer' }, { ticket_id: 'native' }]])
  assert.deepEqual(rows[2].params.dynamicTools, ctx.tracker.tools)
  assert.equal(rows[4].params.sandboxPolicy.type, 'readOnly')
  assert.equal(reply(11).decision, 'decline')
  assert.equal(reply(12).decision, 'decline')
  assert.deepEqual(reply(13).permissions, {})
  assert.equal(reply(14).success, false)
  assert.equal(reply(15).success, true)
  assert.equal(reply(15).contentItems[0].type, 'inputText')
  assert.equal(JSON.parse(reply(15).contentItems[0].text).answer, 'ok')
})
for (const [mode, category] of [
  ['slow-read', 'response_timeout'],
  ['slow-turn', 'turn_timeout'],
  ['failed', 'turn_failed'],
  ['interrupted', 'turn_cancelled'],
  ['user-input', 'turn_input_required'],
  ['elicitation', 'turn_input_required'],
  ['bad-response', 'response_error'],
  ['exit', 'port_exit'],
  ['huge', 'response_error'],
]) {
  test('subprocess failure maps ' + mode + ' to ' + category + ' and runs cleanup', async (t) => {
    const { ctx, events, read } = await context(t, mode, {
      codex:
        mode === 'slow-read'
          ? { read_timeout_ms: 150 }
          : mode === 'slow-turn'
            ? { turn_timeout_ms: 150 }
            : {},
    })
    await assert.rejects(runAttempt(ctx), { category })
    assert.doesNotMatch(JSON.stringify(events), /never log/)
    assert.equal(await read('after'), 'cleaned\n')
  })
}
test('turn timeout measures silence, and a non-routable refresh ends continuation', async (t) => {
  const { ctx, events } = await context(t, 'heartbeat', { codex: { turn_timeout_ms: 150 } })
  ctx.refresh = async () => undefined
  await runAttempt(ctx)
  assert.equal(events.filter((e) => e.event === 'turn_completed').length, 1)
})
test('early turn completion is buffered until the matching response', async (t) => {
  const { ctx, events } = await context(t, 'early')
  await runAttempt(ctx)
  assert.equal(events.filter((e) => e.event === 'turn_completed').length, 2)
})
test('cancellation tears down the process before after_run', async (t) => {
  const { ctx, events, abort, read } = await context(t, 'slow-turn')
  const job = runAttempt(ctx)
  await until(() => events.some((e) => e.event === 'session_started'))
  const { pid } = JSON.parse(await read('launch.json'))
  abort.abort()
  await assert.rejects(job, { name: 'AbortError' })
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(await read('after'), 'cleaned\n')
})
test('before_run and template failures skip launch and run after_run', async (t) => {
  for (const before_run of ['exit 4', 'true']) {
    const { ctx, read, cwd } = await context(t, 'success', {
      hooks: { before_run, after_run: 'echo cleaned > after' },
    })
    ctx.workflow.prompt = '{{ missing }}'
    await assert.rejects(runAttempt(ctx), {
      category: before_run === 'true' ? 'template_render_error' : 'hook_failed',
    })
    await assert.rejects(access(join(cwd, 'launch.json')))
    assert.equal(await read('after'), 'cleaned\n')
  }
})
test('delta reports are ignored and cumulative wrappers survive', () => {
  assert.deepEqual(
    telemetry('notification', { usage: { total_tokens: 5 }, last_token_usage: { total_tokens: 10 } }).usage,
    {},
  )
  const data = telemetry('token_count', {
    msg: {
      info: { total_token_usage: { total_tokens: 13, input_tokens: 10, output_tokens: 3 } },
      rate_limits: { remaining: 1 },
    },
  })
  assert.deepEqual(data, {
    usage: { total_tokens: 13, input_tokens: 10, output_tokens: 3 },
    rate_limits: { remaining: 1 },
  })
})
