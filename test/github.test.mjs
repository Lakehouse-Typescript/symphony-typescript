import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { access, readFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createTracker, Orchestrator, serveStatus } from '../dist/index.js'
import { fixture, quiet, until, workflow } from './support.mjs'

const repo = 'my-org/backlog'
const token = 'private-fixture-value'
const issue = (number, extra = {}) => ({
  number,
  node_id: 'I_' + number,
  title: 'Task ' + number,
  body: 'Instructions',
  state: 'open',
  html_url: 'https://github.com/' + repo + '/issues/' + number,
  labels: [{ name: ' Ready ' }, 'Ready'],
  assignees: [{ login: 'Dani' }, { login: 'Sam' }],
  created_at: '2026-01-01T02:00:00+02:00',
  updated_at: null,
  ...extra,
})
const item = (n, extra = {}, content = {}) => ({
  id: 'PVTI_' + n,
  isArchived: false,
  project: { id: 'PVT_1' },
  status: { name: 'Todo' },
  content: {
    __typename: 'Issue',
    id: 'I_' + n,
    number: n,
    title: 'Task ' + n,
    body: 'Instructions',
    state: 'OPEN',
    url: issue(n).html_url,
    repository: { nameWithOwner: 'My-Org/Backlog' },
    labels: { nodes: [{ name: 'Ready' }] },
    assignees: { nodes: [{ login: 'dani' }] },
    ...content,
  },
  ...extra,
})
const page = (nodes, cursor) => ({
  data: {
    node: {
      id: 'PVT_1',
      items: { nodes, pageInfo: { hasNextPage: cursor !== undefined, endCursor: cursor ?? null } },
    },
  },
})
const pull = (checks, extra = {}) => ({
  number: 112,
  url: 'https://github.com/' + repo + '/pull/112',
  isDraft: false,
  headRefName: 'feature',
  headRefOid: 'current',
  repository: { nameWithOwner: repo },
  reviewDecision: 'REVIEW_REQUIRED',
  commits: { nodes: [{ commit: { oid: 'current', statusCheckRollup: checks ? { state: checks } : null } }] },
  ...extra,
})
const review = (nodes) => ({
  data: {
    nodes: [
      {
        id: 'I_1',
        number: 1,
        repository: { nameWithOwner: repo },
        closedByPullRequestsReferences: { nodes },
      },
    ],
  },
})

async function server(t, respond) {
  const calls = []
  const http = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const url = new URL(req.url, 'http://127.0.0.1')
    const request = {
      method: req.method,
      auth: req.headers.authorization,
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      ...(body && JSON.parse(body)),
    }
    calls.push(request)
    const result = respond(request, res, calls.length)
    if (!res.destroyed) res.end(JSON.stringify(result))
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => {
    http.closeAllConnections()
    http.close()
  })
  const api_url = 'http://127.0.0.1:' + http.address().port
  const options = (provider = {}, kind = 'github') => ({
    kind,
    provider: { repo, token: '$TASK_KEY', api_url, ...provider },
  })
  const adapter = (provider, kind) =>
    createTracker(workflow('/tmp', { tracker: options(provider, kind) }), { TASK_KEY: token }, quiet)
  return { calls, api_url, options, adapter }
}

test('GitHub profiles validate endpoints, credentials and scope before any request', () => {
  const adapter = (provider, kind = 'github', env = { GITHUB_TOKEN: token }) =>
    createTracker(workflow('/tmp', { tracker: { kind, provider } }), env, quiet)
  for (const bad of [
    {},
    { repo: 'abc' },
    { repo: 'a/..' },
    { repo: '$MISSING' },
    { repo, api_url: 'http://example.test' },
    { repo, api_url: 'https://token@example.test' },
    { repo, api_url: 'https://example.test/?q=key' },
    { repo, watch_pull_requests: 1 },
    { repo, project_id: 'id' },
    { repo, assignee: '$UNKNOWN' },
  ]) {
    assert.throws(() => adapter(bad), { category: 'invalid_tracker_config' })
  }
  assert.throws(() => adapter({ repo }, 'github_project'), { category: 'invalid_tracker_config' })
  assert.throws(() => adapter({ repo, token: '$MISSING' }), { category: 'missing_tracker_secret' })
  assert.throws(() => adapter({ repo }, 'github', {}), { category: 'missing_tracker_secret' })
  const tracker = adapter({ repo: '$SCOPE', token: '$CUSTOM' }, 'github', { SCOPE: repo, CUSTOM: token })
  assert.ok(tracker.secretEnvironmentNames.includes('CUSTOM'))
  assert.equal(tracker.scope, adapter({ repo: repo.toUpperCase() }).scope)
  assert.notEqual(tracker.scope, adapter({ repo: 'my-org/other' }).scope)
  assert.doesNotMatch(JSON.stringify(tracker), /private-fixture-value/)
  assert.doesNotMatch(JSON.stringify(adapter({ repo, token })), /private-fixture-value/)
  assert.deepEqual(workflow('/tmp', { tracker: { kind: 'github' } }).tracker.activeStates, ['open'])
})

test('repository paging excludes pull requests, constrains subsequent reads and normalizes labels and routing', async (t) => {
  const { adapter, calls } = await server(t, (request, res) => {
    if (request.params.page === '1') {
      res.setHeader(
        'Link',
        '<https://elsewhere.invalid/path?page=2>; rel="next", <https://elsewhere.invalid/path?page=2>; rel="last"',
      )
      return [issue(1), issue(2, { pull_request: {} }), { number: 5 }, issue(3, { assignees: [] })]
    }
    return [issue(1), issue(4), issue(5, { state: 'closed' })]
  })
  const tracker = adapter({ assignee: 'sam' })
  assert.deepEqual(await tracker.fetchIssuesByStates(['Backlog']), [])
  assert.deepEqual(await tracker.fetchIssuesByIds([]), [])
  assert.equal(calls.length, 0)
  const result = await tracker.fetchIssuesByStates([' Open '])
  assert.deepEqual(
    result.map((i) => [i.id, i.identifier, i.dispatchable]),
    [
      ['1', 'GH-1', true],
      ['3', 'GH-3', false],
      ['4', 'GH-4', true],
    ],
  )
  assert.equal(result[0].assignee_id, 'Sam')
  assert.equal(result[0].description, 'Instructions')
  assert.equal(result[0].created_at, '2026-01-01T00:00:00.000Z')
  assert.deepEqual(result[0].labels, ['ready'])
  assert.equal(result[0].native_ref.repo, repo)
  assert.deepEqual(
    calls.map((c) => c.params.page),
    ['1', '2'],
  )
  assert.ok(
    calls.every(
      (c) =>
        c.method === 'GET' &&
        c.path === '/repos/' + repo + '/issues' &&
        c.params.state === 'open' &&
        c.auth === 'Bearer ' + token,
    ),
  )
})

test('repository refresh deduplicates IDs, separates missing tasks from malformed snapshots and respects closure', async (t) => {
  const { adapter, calls } = await server(t, ({ path }, res) => {
    const n = Number(path.split('/').at(-1))
    if (n === 2) {
      res.statusCode = 404
      return { message: 'hidden' }
    }
    if (n === 3) return issue(n, { pull_request: {} })
    if (n === 4) return issue(n, { state: 'closed' })
    if (n === 5) return issue(99)
    if (n === 6) return issue(6, { title: '' })
    return issue(n)
  })
  const tracker = adapter()
  const rows = await tracker.fetchIssuesByIds(['1', '1', '2', '3', '4', '../9'])
  assert.deepEqual(
    rows.map((i) => [i.id, i.dispatchable]),
    [
      ['1', true],
      ['4', false],
    ],
  )
  assert.equal(calls.length, 4)
  for (const id of ['5', '6'])
    await assert.rejects(tracker.fetchIssuesByIds(['1', id]), { category: 'tracker_response' })
})

test('a failed response cleanup keeps the tracker status error', async (t) => {
  const { adapter } = await server(t, () => ({}))
  const body = new ReadableStream({ cancel() { throw new Error('cleanup failed') } })
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { status: 503 }))
  await assert.rejects(adapter().fetchIssuesByStates(['open']), { category: 'tracker_status' })
})

for (const [status, expected] of [
  [401, 'tracker_auth'],
  [403, 'tracker_rate_limited'],
  [429, 'tracker_rate_limited'],
  [503, 'tracker_status'],
  [302, 'tracker_request'],
]) {
  test('GitHub handles HTTP ' + status + ' with a redacted ' + expected + ' result', async (t) => {
    const { adapter, calls } = await server(t, (_, res) => {
      res.statusCode = status
      if (status === 403) res.setHeader('x-ratelimit-remaining', '0')
      if (status === 302) res.setHeader('Location', '/new-location')
      return { message: token }
    })
    await assert.rejects(
      adapter().fetchIssuesByStates(['open']),
      (e) => e.category === expected && !String(e).includes(token),
    )
    assert.equal(calls.length, 1)
  })
}
test('GitHub Projects paginates status columns and excludes drafts, archived items, pull requests and unrelated repositories', async (t) => {
  const { adapter, calls } = await server(t, ({ variables }) =>
    variables.after === null
      ? page(
          [
            item(1),
            item(2, { isArchived: true }),
            item(3, {}, { __typename: 'PullRequest' }),
            item(4, {}, { __typename: 'DraftIssue' }),
            item(5, {}, { repository: { nameWithOwner: 'elsewhere/project' } }),
            item(6, { content: null }),
            item(7, { status: null }),
          ],
          'cursor',
        )
      : page([item(8, { status: { name: 'Doing' } }), item(9, {}, { state: 'CLOSED' })]),
  )
  const tracker = adapter(
    { project_id: 'PVT_1', status_field: 'Delivery', assignee: 'DANI' },
    'github_project',
  )
  const rows = await tracker.fetchIssuesByStates(['Todo', 'Doing', 'Closed'])
  assert.deepEqual(
    rows.map((i) => [i.id, i.state, i.dispatchable]),
    [
      ['PVTI_1', 'Todo', true],
      ['PVTI_8', 'Doing', true],
      ['PVTI_9', 'closed', false],
    ],
  )
  assert.equal(rows[0].identifier, 'GH-1')
  assert.equal(rows[0].native_ref.node_id, 'I_1')
  assert.equal(rows[0].native_ref.project_item_id, 'PVTI_1')
  assert.deepEqual(
    calls.map((c) => c.variables.after),
    [null, 'cursor'],
  )
  assert.ok(
    calls.every(
      (c) =>
        c.method === 'POST' &&
        c.path === '/graphql' &&
        c.variables.field === 'Delivery' &&
        c.variables.project === 'PVT_1',
    ),
  )
})
test('multi-repository boards use distinct workspace keys and refresh in scoped batches of 50', async (t) => {
  const { adapter, calls } = await server(t, ({ variables }) => ({
    data: {
      nodes: variables.ids.map((id) => {
        const n = Number(id.split('_')[1])
        if (n === 3) return null
        if (n === 4) return item(n, { project: { id: 'other' } })
        if (n === 5) return item(n, { isArchived: true })
        if (n === 2) return item(n, {}, { number: 1, repository: { nameWithOwner: 'org/second' } })
        return item(n)
      }),
    },
  }))
  const tracker = adapter({ project_id: 'PVT_1', repo: undefined }, 'github_project')
  const result = await tracker.fetchIssuesByIds(Array.from({ length: 51 }, (_, i) => 'PVTI_' + (i + 1)))
  assert.deepEqual(
    calls.map((c) => c.variables.ids.length),
    [50, 1],
  )
  assert.equal(result.length, 48)
  assert.equal(result[0].identifier, repo + '#1')
  assert.equal(result[1].identifier, 'org/second#1')
})
test('partial GraphQL snapshots, wrong IDs and stuck paginators fail closed', async (t) => {
  let payload
  const { adapter } = await server(t, (_, res) => {
    if (payload === 'rest') {
      res.setHeader('Link', '</issues?page=1>; rel="next"')
      return [issue(1)]
    }
    return payload
  })
  const tracker = adapter({ project_id: 'PVT_1' }, 'github_project')
  payload = { ...page([item(1)]), errors: [{ message: 'partial' }] }
  await assert.rejects(tracker.fetchIssuesByStates(['Todo']), { category: 'tracker_response' })
  payload = { errors: [{ type: 'RATE_LIMITED' }] }
  await assert.rejects(tracker.fetchIssuesByStates(['Todo']), { category: 'tracker_rate_limited' })
  payload = { data: { nodes: [item(2)] } }
  await assert.rejects(tracker.fetchIssuesByIds(['PVTI_1']), { category: 'tracker_response' })
  payload = page([], 'same')
  await assert.rejects(tracker.fetchIssuesByStates(['Todo']), { category: 'tracker_pagination' })
  payload = 'rest'
  await assert.rejects(adapter().fetchIssuesByStates(['open']), { category: 'tracker_pagination' })
})
test('optional review routing only sends actionable work from one current, non-draft pull request', async (t) => {
  let pulls = []
  const { adapter, calls } = await server(t, ({ method }) => (method === 'GET' ? issue(1) : review(pulls)))
  const tracker = adapter({ watch_pull_requests: true })
  for (const [list, dispatchable] of [
    [[], true],
    [[pull('PENDING')], false],
    [[pull(null)], false],
    [[pull('SUCCESS', { reviewDecision: 'APPROVED' })], false],
    [[pull('SUCCESS', { reviewDecision: 'CHANGES_REQUESTED' })], true],
    [[pull('FAILURE')], true],
    [[pull('ERROR')], true],
    [[pull('FAILURE', { isDraft: true })], false],
    [[pull('FAILURE'), pull('PENDING')], false],
    [[pull('FAILURE', { repository: { nameWithOwner: 'org/elsewhere' } })], false],
  ]) {
    pulls = list
    const [row] = await tracker.fetchIssuesByIds(['1'])
    assert.equal(row.dispatchable, dispatchable)
    if (list.length && dispatchable) {
      assert.equal(row.branch_name, 'feature')
      assert.equal(row.native_ref.pull_request.sha, 'current')
    }
  }
  pulls = [pull('FAILURE', { headRefOid: 'new' })]
  await assert.rejects(tracker.fetchIssuesByIds(['1']), { category: 'tracker_response' })
  assert.ok(
    calls
      .filter((c) => c.query)
      .every((c) => c.variables.ids[0] === 'I_1' && c.query.startsWith('query SymphonyPulls')),
  )
})
test('a GitHub change request runs through the real scheduler, stdio and dashboard then stops for review', async (t) => {
  let checks = 'PENDING'
  let closed = false
  const { options } = await server(t, ({ method, params }) => {
    if (method === 'POST') return review([pull(checks)])
    const task = issue(1, { state: closed ? 'closed' : 'open' })
    return params.state ? (params.state === task.state ? [task] : []) : task
  })
  const { dir, path } = await fixture(t, {
    tracker: { ...options({ watch_pull_requests: true }), required_labels: ['ready'] },
    codex: { command: 'node "' + resolve('test/stdio-fixture.mjs') + '" slow-turn', read_timeout_ms: 15000 },
    hooks: {
      before_run: 'test -z "$TASK_KEY$GH_TOKEN$GITHUB_TOKEN$GITHUB_ENTERPRISE_TOKEN$GH_ENTERPRISE_TOKEN"',
    },
  })
  const keys = ['TASK_KEY', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_ENTERPRISE_TOKEN']
  const old = keys.map((k) => process.env[k])
  for (const key of keys) process.env[key] = token
  const runtime = await Orchestrator.create(path, { log: quiet })
  const web = await serveStatus(runtime, 0)
  t.after(async () => {
    for (const [i, key] of keys.entries())
      if (old[i] === undefined) delete process.env[key]
      else process.env[key] = old[i]
    await runtime.stop()
    await web.close()
  })
  await runtime.start()
  assert.equal(runtime.snapshot().counts.running, 0)
  assert.equal(runtime.snapshot().counts.reviewing, 1)
  assert.equal(runtime.snapshot().reviewing[0].review.summary, 'Checks pending')
  assert.equal(runtime.detail('GH-1').status, 'reviewing')
  checks = 'FAILURE'
  await runtime.tick()
  await until(() => runtime.snapshot().running[0]?.turn_count === 1)
  const snapshot = await (await fetch(web.url + '/api/v1/GH-1')).json()
  assert.equal(snapshot.status, 'running')
  assert.equal(snapshot.review.pull_request.checks, 'FAILURE')
  assert.equal(runtime.snapshot().counts.reviewing, 0)
  assert.equal(snapshot.issue_url, issue(1).html_url)
  assert.doesNotMatch(JSON.stringify(snapshot), /private-fixture-value/)
  const folder = join(dir, 'jobs/GH-1')
  assert.match(await readFile(join(folder, 'messages.ndjson'), 'utf8'), /Task GH-1/)
  checks = 'SUCCESS'
  await runtime.tick()
  await until(() => !runtime.snapshot().counts.running)
  await access(folder)
  assert.equal(runtime.snapshot().counts.reviewing, 1)
  assert.equal(runtime.detail('GH-1').review.summary, 'Awaiting review')
  checks = 'FAILURE'
  await runtime.tick()
  await until(() => runtime.snapshot().running[0]?.turn_count === 1)
  closed = true
  await runtime.tick()
  await until(() => !runtime.snapshot().counts.running)
  await assert.rejects(access(folder), { code: 'ENOENT' })
})

test('closing a task directly from review cleans its workspace after a confirmed terminal refresh', async (t) => {
  let state = 'open'
  let offline = false
  const { options } = await server(t, ({ method, params }, res) => {
    if (method === 'POST') return review([pull('SUCCESS')])
    if (params.state) return params.state === state ? [issue(1, { state })] : []
    if (offline) {
      res.statusCode = 500
      return {}
    }
    return issue(1, { state })
  })
  const { dir, path } = await fixture(t, { tracker: options({ watch_pull_requests: true }) })
  const folder = join(dir, 'jobs/GH-1')
  await mkdir(folder, { recursive: true })
  const runtime = await Orchestrator.create(path, { env: { TASK_KEY: token }, log: quiet })
  t.after(() => runtime.stop())
  await runtime.tick()
  assert.equal(runtime.snapshot().counts.reviewing, 1)
  state = 'closed'
  offline = true
  await runtime.tick()
  await access(folder)
  assert.equal(runtime.snapshot().counts.reviewing, 1)
  offline = false
  await runtime.tick()
  assert.equal(runtime.snapshot().counts.reviewing, 0)
  await assert.rejects(access(folder), { code: 'ENOENT' })
})
