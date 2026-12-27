import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Orchestrator, SymphonyError, compareIssues, eligible, retryDelay } from '../dist/index.js'
import { fixture, issue, until, workflow } from './support.mjs'

function hold({ signal }) {
  return new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

async function setup(t, { tasks = [issue()], settings = {}, work = hold, options = {} } = {}) {
  const contexts = [],
    logs = []
  const files = await fixture(t, settings, tasks)
  const runtime = await Orchestrator.create(files.path, {
    log: (...entry) => logs.push(entry),
    worker: async (c) => {
      contexts.push(c)
      await work(c)
    },
    ...options,
  })
  t.after(() => runtime.stop())
  return { ...files, runtime, contexts, logs }
}

test('priority 1–4, then age, then identifier determine ordering', () => {
  const items = [
    issue('a', { priority: 0 }),
    issue('b', { priority: 3 }),
    issue('d', { priority: 1 }),
    issue('c', { priority: 1 }),
    issue('z', { priority: 9, created_at: '2026-01-01T00:00:00Z' }),
    issue('e', { priority: 1, created_at: '2025-05-01T00:00:00Z' }),
    issue('f', { priority: 1, created_at: '2020-05-01T00:00:00Z' }),
  ]
  assert.deepEqual(
    items.sort(compareIssues).map((e) => e.id),
    ['f', 'e', 'c', 'd', 'b', 'z', 'a'],
  )
})
test('all labels and explicit dispatchability are required and terminal states win', () => {
  const config = workflow('/tmp').tracker
  const candidate = issue('1', { state: ' TODO ', labels: ['important', ' A '] })
  assert.ok(eligible(candidate, { ...config, requiredLabels: ['a', 'important'] }))
  assert.ok(!eligible(candidate, { ...config, requiredLabels: ['a', ''] }))
  assert.ok(!eligible(candidate, { ...config, terminalStates: ['todo'] }))
  assert.ok(!eligible({ ...candidate, dispatchable: false }, config))
  assert.ok(!eligible({ ...candidate, title: ' ' }, config))
})
test('duplicate polls preserve claims and enforce global and normalized per-state caps', async (t) => {
  const tasks = [
    issue('2'),
    issue('1'),
    issue('3', { state: 'In Progress' }),
    issue('4', { dispatchable: false, priority: 1 }),
    issue('5', { state: 'In Progress' }),
  ]
  const { runtime, contexts, board } = await setup(t, {
    tasks,
    settings: { agent: { max_concurrent_agents: 2, max_concurrent_agents_by_state: { ' TODO ': 1 } } },
  })
  await Promise.all(Array.from({ length: 12 }, () => runtime.tick()))
  await runtime.tick()
  assert.deepEqual(
    contexts.map((c) => c.issue.id),
    ['1', '3'],
  )
  await board([issue('1', { state: 'In Progress' }), issue('2'), issue('3', { state: 'Review' })])
  await runtime.tick()
  await until(() => contexts[1].signal.aborted)
  await runtime.tick()
  assert.equal(runtime.snapshot().running.find((r) => r.issue_id === '1').state, 'In Progress')
  assert.deepEqual(
    contexts.map((c) => c.issue.id),
    ['1', '3', '2'],
  )
  assert.equal(runtime.snapshot().counts.retrying, 0)
})
test('rechecks stale candidates and continues after a failed startup sweep', async (t) => {
  let current = issue('x', { state: 'Review' })
  const tracker = {
    secretEnvironmentNames: [],
    fetchIssuesByStates: async (states) => {
      if (states.includes('Done')) throw Error('sweep')
      return [issue('x')]
    },
    fetchIssuesByIds: async () => [current],
  }
  const { runtime, contexts, logs } = await setup(t, { options: { trackerFactory: () => tracker } })
  await runtime.start()
  assert.ok(logs.some((e) => e[1] === 'startup_cleanup_failed'))
  assert.equal(contexts.length, 0)
  current = issue('x')
  await runtime.tick()
  assert.equal(contexts.length, 1)
})
test('startup, active and retry terminal cleanup preserve other workspaces', async (t) => {
  const { dir, runtime, board } = await setup(t, {
    tasks: [issue('1'), issue('2'), issue('3', { state: 'Done' }), issue('4')],
    work: (c) => (c.issue.id === '4' ? Promise.resolve() : hold(c)),
  })
  const paths = ['1', '2', '3', '4'].map((id) => join(dir, 'jobs', 'DEMO-' + id))
  await Promise.all(paths.map((path) => mkdir(path, { recursive: true })))
  await runtime.start()
  await assert.rejects(access(paths[2]))
  await until(() => runtime.snapshot().retrying.length === 1)
  const retry = runtime.snapshot().retrying[0]
  assert.equal(retry.attempt, 1)
  assert.equal(retry.error, null)
  assert.ok(Date.parse(retry.due_at) - Date.now() <= 1001)
  await board([
    issue('1', { state: 'DONE' }),
    issue('2', { state: 'Review' }),
    issue('4', { state: 'Cancelled' }),
  ])
  await runtime.tick()
  await until(() => runtime.snapshot().running.length === 0)
  await assert.rejects(access(paths[0]))
  await access(paths[1])
  await until(() => !runtime.snapshot().counts.retrying)
  await assert.rejects(access(paths[3]))
})
test('refresh errors keep sessions alive, missing and newly unroutable records release them', async (t) => {
  const tasks = [
    issue('1', { labels: ['ready'] }),
    issue('2', { labels: ['ready'] }),
    issue('3', { labels: ['ready'] }),
  ]
  const { dir, runtime, board, contexts } = await setup(t, {
    tasks,
    settings: {
      tracker: {
        ...workflow('/tmp').tracker,
        provider: { path: 'tasks.json' },
        required_labels: [' Ready '],
      },
    },
  })
  await runtime.tick()
  await writeFile(join(dir, 'tasks.json'), 'bad')
  await runtime.tick()
  assert.equal(runtime.snapshot().counts.running, 3)
  assert.ok(runtime.snapshot().last_error)
  await board([issue('1'), issue('2', { dispatchable: false, labels: ['ready'] })])
  await runtime.tick()
  await until(() => runtime.snapshot().counts.running === 0)
  assert.ok(contexts.every((c) => c.signal.aborted))
  assert.equal(runtime.snapshot().last_error, null)
})
test('file watch reloads policy and prompt, invalid edits gate dispatch while reconciliation continues', async (t) => {
  const { path, runtime, board, edit, contexts, logs } = await setup(t)
  await runtime.start()
  assert.equal(contexts.length, 1)
  await writeFile(path, '---\ninvalid: [\n---')
  await board([issue('1', { state: 'Review' }), issue('2')])
  await until(() => runtime.snapshot().last_error && contexts[0].signal.aborted)
  assert.equal(contexts.length, 1)
  assert.ok(logs.some((l) => l[1] === 'workflow_reload_failed'))
  assert.equal(runtime.snapshot().poll_interval_ms, 30000)
  await edit(
    { polling: { interval_ms: 1100 }, agent: { max_concurrent_agents: 3 }, workspace: { root: 'other' } },
    'reloaded',
  )
  await until(() => contexts.length === 2)
  assert.equal(runtime.snapshot().poll_interval_ms, 1100)
  assert.equal(runtime.snapshot().concurrency, 3)
  assert.equal(contexts[1].workflow.prompt, 'reloaded')
  assert.match(contexts[1].workflow.root, /\/other$/)
  assert.equal(contexts[0].workflow.prompt, 'Task {{ issue.identifier }}')
  assert.notEqual(contexts[0].tracker, contexts[1].tracker)
})
test('normal completion reserves a one-second continuation, bypassing candidate polls', async (t) => {
  const { runtime, contexts } = await setup(t, {
    work: (c) => (c.attempt === null ? Promise.resolve() : hold(c)),
  })
  await runtime.tick()
  await until(() => runtime.snapshot().counts.retrying === 1)
  await runtime.tick()
  assert.equal(contexts.length, 1)
  await until(() => contexts.length === 2)
  assert.deepEqual(
    contexts.map((c) => c.attempt),
    [null, 1],
  )
  assert.equal(runtime.snapshot().counts.running, 1)
})
test('worker failures back off, honor the cap, and refresh only the claimed ID', async (t) => {
  assert.deepEqual(
    [1, 2, 3, 6, 1000].map((n) => retryDelay(n, 300000)),
    [10000, 20000, 40000, 300000, 300000],
  )
  const { runtime, contexts, board } = await setup(t, {
    settings: { agent: { max_retry_backoff_ms: 120 } },
    work: async () => {
      throw new SymphonyError('turn_failed', 'simulated failure')
    },
  })
  await runtime.tick()
  await until(() => runtime.snapshot().retrying[0]?.attempt === 2)
  assert.deepEqual(
    contexts.map((c) => c.attempt),
    [null, 1],
  )
  assert.match(runtime.snapshot().retrying[0].error, /turn_failed/)
  await board([])
  await until(() => !runtime.snapshot().counts.retrying)
  assert.equal(contexts.length, 2)
})
test('retry collisions with full slots requeue with an explicit reason', async (t) => {
  const { runtime, contexts, board } = await setup(t, {
    settings: { agent: { max_concurrent_agents: 1, max_retry_backoff_ms: 150 } },
    work: (c) => (c.issue.id === '1' ? Promise.reject(Error()) : hold(c)),
  })
  await runtime.tick()
  await until(() => runtime.snapshot().counts.retrying === 1)
  await board([issue(), issue('2')])
  await runtime.tick()
  await until(() => runtime.snapshot().retrying[0]?.attempt === 2)
  assert.equal(runtime.snapshot().retrying[0].error, 'no available orchestrator slots')
  assert.deepEqual(
    contexts.map((c) => c.issue.id),
    ['1', '2'],
  )
})
test('stall detection aborts unresponsive sessions, zero disables it', async (t) => {
  const { runtime, contexts, edit } = await setup(t, { settings: { codex: { stall_timeout_ms: 0 } } })
  await runtime.tick()
  await delay(25)
  await runtime.tick()
  assert.equal(contexts[0].signal.aborted, false)
  await edit({ codex: { stall_timeout_ms: 5 } })
  await runtime.tick()
  await until(() => runtime.snapshot().counts.retrying === 1)
  assert.ok(contexts[0].signal.aborted)
  assert.match(runtime.snapshot().retrying[0].error, /stall/)
})
test('usage is cumulative per thread, latest limits and aggregate runtime survive cancellation', async (t) => {
  const { runtime, contexts, logs } = await setup(t, { tasks: [issue(), issue('2')] })
  await runtime.tick()
  for (const context of contexts) {
    const event = {
      timestamp: new Date().toISOString(),
      event: 'session_started',
      session_id: 't-1',
      pid: 3,
      message: '',
    }
    context.onEvent(event)
    for (const n of [4, 4, 3, 8])
      context.onEvent({
        ...event,
        event: 'notification',
        usage: { input_tokens: n, output_tokens: 1, total_tokens: n + 1 },
        rate_limits: { remaining: n },
      })
  }
  const snapshot = runtime.snapshot()
  assert.equal(snapshot.codex_totals.total_tokens, 18)
  assert.equal(snapshot.running[0].turn_count, 1)
  assert.equal(snapshot.rate_limits.remaining, 8)
  assert.equal(
    logs.filter((l) => l[1] === 'session_started' && l[2].session_id === 't-1' && l[2].issue_identifier)
      .length,
    2,
  )
  await delay(20)
  await runtime.stop()
  assert.equal(runtime.snapshot().codex_totals.total_tokens, 18)
  assert.ok(runtime.snapshot().codex_totals.seconds_running >= 0.03)
  assert.equal(runtime.snapshot().counts.running, 0)
})

test('scope changes cancel old retries and wait for teardown even when the incoming ID differs', async (t) => {
  let release
  const closing = new Promise((resolve) => {
    release = resolve
  })
  const { dir, runtime, edit, contexts } = await setup(t, {
    tasks: [issue('1'), issue('2')],
    work: async (c) => {
      if (c.issue.id === '2') return
      await hold(c)
      if (c.issue.id === '1') await closing
    },
  })
  try {
    await runtime.tick()
    await until(() => runtime.snapshot().retrying.length === 1)
    const next = issue('other', { identifier: 'DEMO-1' })
    await writeFile(join(dir, 'next.json'), JSON.stringify([next]))
    await edit({ tracker: { kind: 'file', provider: { path: 'next.json' } } })
    await runtime.tick()
    assert.equal(runtime.snapshot().retrying.length, 0)
    assert.equal(contexts.length, 2)
    assert.ok(contexts[0].signal.aborted)
    release()
    await until(() => !runtime.snapshot().counts.running)
    await runtime.tick()
    assert.equal(contexts.at(-1).issue.id, 'other')
  } finally {
    release()
  }
})
test('a credential rotation retains session bindings and protects both environment names', async (t) => {
  const makeTracker = (w) => {
    const token = w.tracker.provider.key
    return {
      scope: 'same',
      secretEnvironmentNames: [token],
      fetchIssuesByStates: async () => [issue('1'), issue('2')],
      fetchIssuesByIds: async (ids) => ids.map((id) => issue(id)),
      executeTool: async () => ({ success: true, output: token }),
    }
  }
  const version = (key, slots) => ({
    tracker: { kind: 'file', provider: { key } },
    agent: { max_concurrent_agents: slots },
  })
  const { contexts, runtime, edit } = await setup(t, {
    settings: version('OLD_KEY', 1),
    options: { trackerFactory: makeTracker },
  })
  await runtime.tick()
  await edit(version('NEW_KEY', 2))
  await runtime.tick()
  assert.equal(contexts.length, 2)
  assert.equal((await contexts[0].tracker.executeTool()).output, 'OLD_KEY')
  assert.equal((await contexts[1].tracker.executeTool()).output, 'NEW_KEY')
  for (const c of contexts) assert.deepEqual(c.tracker.secretEnvironmentNames, ['OLD_KEY', 'NEW_KEY'])
})
