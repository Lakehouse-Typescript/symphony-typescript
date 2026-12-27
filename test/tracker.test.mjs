import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTracker, normalizeIssue } from '../dist/index.js'
import { fixture, issue, quiet, workflow } from './support.mjs'

const raw = (id, extra = {}) => ({
  id,
  identifier: 'ABC-' + id,
  title: 'Review',
  state: { name: 'Todo' },
  assignee: { id: 'viewer-id' },
  ...extra,
})
const page = (nodes, after) => ({
  data: { issues: { nodes, pageInfo: { hasNextPage: after !== undefined, endCursor: after ?? null } } },
})
async function linear(t, respond, extra = {}) {
  const requests = []
  const logs = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const request = { ...JSON.parse(body), auth: req.headers.authorization, path: req.url }
    requests.push(request)
    const payload = respond(request, requests.length, res)
    res.end(JSON.stringify(payload))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/graphql'
  const settings = workflow('/tmp', {
    tracker: {
      kind: 'linear',
      provider: { project_slug: 'my-project', endpoint, api_key: '$CUSTOM_KEY', ...extra },
    },
  })
  const tracker = createTracker(settings, { CUSTOM_KEY: 'private-fixture-value' }, (...entry) =>
    logs.push(entry),
  )
  return { tracker, requests, logs }
}

test('a failed response cleanup keeps the Linear rate limit error', async (t) => {
  const { tracker } = await linear(t, () => ({}))
  const body = new ReadableStream({ cancel() { throw new Error('cleanup failed') } })
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { status: 429 }))
  await assert.rejects(tracker.fetchIssuesByStates(['Todo']), { category: 'tracker_rate_limited' })
})

test('normalization needs explicit eligibility, cleans labels, preserves metadata and parses instants', () => {
  assert.equal(normalizeIssue({ ...issue(), dispatchable: undefined }), null)
  const i = issue('x', {
    labels: [' A ', '', 'B', 'a', 2, null],
    priority: 1.7,
    native_ref: { ticket: 3 },
    blocked_by: [null, { state: 3, id: 'x' }],
    created_at: '2025-02-30T01:05:00Z',
    updated_at: '2026-06-01T12:34:56+02:00',
  })
  assert.deepEqual(i.labels, ['a', 'b'])
  assert.equal(i.priority, null)
  assert.equal(i.created_at, null)
  assert.equal(i.updated_at, '2026-06-01T10:34:56.000Z')
  assert.deepEqual(i.blocked_by, [{ id: 'x', identifier: null, state: null }])
  assert.deepEqual(i.native_ref, { ticket: 3 })
  assert.equal(issue('x', { created_at: '2025-02-01' }).created_at, null)
})

test('file reads apply scope, distinguish malformed records from removals, and reread changes', async (t) => {
  const { dir, board } = await fixture(t, {}, [issue(), { id: 'bad' }, issue('hold', { state: 'Review' })])
  const tracker = createTracker(workflow(dir), {}, quiet)
  assert.deepEqual(await tracker.fetchIssuesByStates([' todo ']), [issue()])
  assert.deepEqual(await tracker.fetchIssuesByIds(['1', '1', 'absent']), [issue()])
  await assert.rejects(tracker.fetchIssuesByIds(['bad']), { category: 'tracker_response' })
  await board([issue('hidden', { dispatchable: false })])
  assert.deepEqual(await tracker.fetchIssuesByIds(['1']), [])
  assert.equal((await tracker.fetchIssuesByStates(['Todo']))[0].dispatchable, false)
  await writeFile(join(dir, 'tasks.json'), 'invalid')
  await assert.rejects(tracker.fetchIssuesByStates(['Todo']), { category: 'tracker_response' })
  assert.deepEqual(await tracker.fetchIssuesByStates([]), [])
  assert.deepEqual(await tracker.fetchIssuesByIds([]), [])
})

test('Linear pages scope and deduplicate records, resolve viewer routing and filter blockers', async (t) => {
  const relation = (state) => ({
    nodes: [
      { type: 'blocks', issue: { id: 'block', identifier: 'B', state: { name: state } } },
      { type: 'related', issue: {} },
    ],
  })
  const { tracker, requests, logs } = await linear(
    t,
    ({ query, variables }) => {
      if (query.includes('SymphonyLinearViewer')) return { data: { viewer: { id: 'viewer-id' } } }
      if (variables.after === null)
        return page(
          [
            raw('1', {
              inverseRelations: relation('In Progress'),
              labels: { nodes: [{ name: ' urgent ' }, { name: 'URGENT' }, null] },
              priority: 2,
            }),
            raw('2', { assignee: null }),
            { id: 'malformed' },
          ],
          'cursor',
        )
      return page([
        raw('2', { assignee: null }),
        raw('3', { inverseRelations: relation('Done'), priority: 'high', branchName: 'topic' }),
        raw('4', { state: { name: 'In Progress' }, inverseRelations: relation('Todo') }),
        raw('5', { inverseRelations: { nodes: [], pageInfo: { hasNextPage: true } } }),
      ])
    },
    { assignee: 'me' },
  )
  assert.deepEqual(await tracker.fetchIssuesByIds([]), [])
  assert.deepEqual(await tracker.fetchIssuesByStates([]), [])
  assert.equal(requests.length, 0)
  const issues = await tracker.fetchIssuesByStates(['Todo', 'In Progress'])
  assert.deepEqual(
    issues.map((i) => [i.id, i.dispatchable]),
    [
      ['1', false],
      ['2', false],
      ['3', true],
      ['4', true],
      ['5', false],
    ],
  )
  assert.equal(issues[0].priority, 2)
  assert.deepEqual(issues[0].labels, ['urgent'])
  assert.deepEqual(issues[0].blocked_by, [{ id: 'block', identifier: 'B', state: 'In Progress' }])
  assert.equal(issues[2].priority, null)
  assert.equal(issues[2].branch_name, 'topic')
  assert.equal(issues[2].native_ref, null)
  assert.deepEqual(
    requests.map((r) => r.variables.after),
    [undefined, null, 'cursor'],
  )
  for (const req of requests.slice(1)) {
    assert.equal(req.auth, 'private-fixture-value')
    assert.equal(req.variables.projectSlug, 'my-project')
    assert.equal(req.variables.first, 50)
    assert.match(req.query, /slugId/)
    assert.match(req.query, /stateNames/)
  }
  assert.equal(logs[0][1], 'malformed_record_omitted')
  assert.doesNotMatch(JSON.stringify(logs), /private-fixture-value/)
})

test('Linear ID batches are scoped, atomic, and strict about malformed snapshots', async (t) => {
  const { tracker, requests } = await linear(t, ({ variables }) =>
    page(variables.ids.map((id) => (id === 'bad' ? { id } : raw(id)))),
  )
  const ids = Array.from({ length: 52 }, (_, i) => String(i))
  const issues = await tracker.fetchIssuesByIds([...ids, '1'])
  assert.deepEqual(
    issues.map((i) => i.id),
    ids,
  )
  assert.deepEqual(
    requests.map((r) => r.variables.ids.length),
    [50, 2],
  )
  assert.ok(requests.every((r) => r.variables.projectSlug === 'my-project' && r.query.includes('slugId')))
  await assert.rejects(tracker.fetchIssuesByIds([...ids, 'bad']), { category: 'tracker_response' })
})

for (const [name, respond, category] of [
  ['cursor missing', () => page([], null), 'tracker_pagination'],
  ['cursor repeated', () => page([], 'loop'), 'tracker_pagination'],
  [
    'partial data',
    () => ({ ...page([raw('1')]), errors: [{ message: 'private-fixture-value' }] }),
    'tracker_response',
  ],
  ['rate limit', () => ({ errors: [{ extensions: { code: 'RATELIMITED' } }] }), 'tracker_rate_limited'],
  [
    'HTTP 429',
    (_r, _n, res) => {
      res.statusCode = 429
    },
    'tracker_rate_limited',
  ],
  [
    'HTTP 401',
    (_r, _n, res) => {
      res.statusCode = 401
    },
    'tracker_auth',
  ],
  [
    'HTTP 500 on page two',
    (_r, n, res) => {
      if (n === 1) return page([raw('1')], 'next')
      res.statusCode = 500
    },
    'tracker_status',
  ],
  ['unexpected payload', () => ({ data: {} }), 'tracker_response'],
  ['broken transport', (_r, _n, res) => res.destroy() && null, 'tracker_request'],
])
  test('Linear error routing for ' + name, async (t) => {
    const { tracker } = await linear(t, respond)
    await assert.rejects(
      tracker.fetchIssuesByStates(['Todo']),
      (e) => e.category === category && !e.message.includes('private-fixture-value'),
    )
  })

test('native tool binds the selected endpoint, token and arguments, with opt-in permission', async (t) => {
  const { tracker, requests } = await linear(t, () => ({ data: { viewer: { id: 'x' } } }), {
    enable_graphql_tool: true,
  })
  const disabled = await linear(t, () => ({}))
  assert.equal(disabled.tracker.tools.length, 0)
  assert.deepEqual(
    tracker.tools.map((t) => t.name),
    ['linear_graphql'],
  )
  assert.ok(tracker.secretEnvironmentNames.includes('CUSTOM_KEY'))
  const run = (name, args) => tracker.executeTool(name, args, issue(), new AbortController().signal)
  assert.equal((await run('other', {})).success, false)
  assert.equal((await run('linear_graphql', { query: ' ', variables: 1 })).success, false)
  const args = { query: 'query Viewer {viewer{id}}', variables: { example: true } }
  assert.deepEqual(await run('linear_graphql', args), {
    success: true,
    output: { data: { viewer: { id: 'x' } } },
  })
  assert.deepEqual(requests, [{ ...args, path: '/graphql', auth: 'private-fixture-value' }])
})
