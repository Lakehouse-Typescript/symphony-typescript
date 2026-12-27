import test from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { Orchestrator, serveStatus } from '../dist/index.js'
import { fixture, issue, quiet, until } from './support.mjs'

const cli = resolve('dist/cli.js')
const command = (cwd, ...args) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 15000 })

test('CLI handles help, bad arguments, missing files and invalid secrets with useful exit codes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'symphony-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.match(command(dir, '--help').stdout, /Usage/)
  assert.match(command(dir, '--unknown').stderr, /invalid_arguments/)
  for (const args of [[], ['missing.md']]) {
    const result = command(dir, ...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /missing_workflow_file/)
  }
  await writeFile(
    join(dir, 'WORKFLOW.md'),
    '---\ntracker:\n  kind: linear\n  provider:\n    api_key: pretend-secret\n    endpoint: http://bad.site\n    project_slug: abc\n---\n',
  )
  const result = command(dir, '--check')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /invalid_tracker_config/)
  assert.doesNotMatch(result.stderr, /pretend-secret/)
})

test(
  'CLI respects default and explicit paths, overrides workflow port and stops on SIGTERM',
  { timeout: 45000 },
  async (t) => {
    const { dir, path } = await fixture(t, { server: { port: 1111 } })
    assert.equal(command(dir, '--check').status, 0)
    assert.equal(command(tmpdir(), path, '--check').status, 0)
    assert.equal(command(dir, '--port', '-1').status, 1)
    const child = spawn(process.execPath, [cli, '--port', '0'], { cwd: dir })
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    })
    let output = ''
    child.stderr.on('data', (chunk) => (output += chunk))
    await until(() => output.includes('dashboard_listening'))
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    assert.ok(url)
    assert.notEqual(url, 'http://127.0.0.1:1111')
    const res = await fetch(url + '/api/v1/state')
    assert.equal(res.status, 200)
    assert.equal((await res.json()).tracker, 'file')
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    assert.deepEqual(await exited, [0, null])
    assert.match(output, /event="stopped"/)
  },
)

test('loopback dashboard, detail, refresh, method and error contracts', async (t) => {
  const item = issue('a', {
    identifier: 'project/123',
    url: 'https://example.com/123',
    title: '<h1>example</h1>',
  })
  const { path } = await fixture(t, { server: { port: 0 } }, [item])
  const runtime = await Orchestrator.create(path, { log: quiet, worker: async () => {} })
  const server = await serveStatus(runtime, runtime.port)
  t.after(async () => {
    await server.close()
    await runtime.stop()
  })
  const request = (path, options) => fetch(server.url + path, options)
  const root = await request('/')
  assert.equal(root.status, 200)
  assert.match(await root.text(), /Run overview/)
  assert.match(root.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  const refresh = await request('/api/v1/refresh', { method: 'POST' })
  assert.equal(refresh.status, 202)
  assert.equal((await refresh.json()).queued, true)
  await until(() => runtime.snapshot().retrying.length === 1)
  const state = await (await request('/api/v1/state')).json()
  assert.equal(state.retrying[0].issue_url, item.url)
  const detail = await (await request('/api/v1/project%2F123')).json()
  assert.equal(detail.status, 'retrying')
  assert.equal(detail.issue_id, item.id)
  assert.match(detail.workspace.path, /project_123-/)
  for (const [url, method, status] of [
    ['/api/v1/missing', 'GET', 404],
    ['/missing', 'GET', 404],
    ['/api/v1/%', 'GET', 400],
    ['/api/v1/refresh', 'GET', 405],
    ['/api/v1/state', 'POST', 405],
    ['/api/v1/a', 'PUT', 405],
  ]) {
    const res = await request(url, { method })
    assert.equal(res.status, status)
    assert.ok((await res.json()).error.code)
  }
  assert.equal(
    (await request('/api/v1/refresh', { method: 'POST', headers: { Origin: 'https://other.test' } })).status,
    403,
  )
  await runtime.stop()
  assert.equal((await request('/api/v1/state')).status, 503)
})
