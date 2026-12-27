import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  SymphonyError,
  object,
  nonblank,
  normalize,
  matches,
  reason,
  safeLog,
  type Issue,
  type Log,
  type Fields,
  type Tracker,
  type ToolResult,
  type ToolSpec,
} from './core.js'
import { expand, localPath, reference, type Workflow } from './workflow.js'

function responseError(): never {
  throw new SymphonyError('tracker_response', 'Tracker returned incomplete or invalid data')
}
function configError(key: string): never {
  throw new SymphonyError('invalid_tracker_config', 'Check tracker.provider.' + key)
}
const optional = (s: unknown) => (typeof s === 'string' ? s : null)
const nodes = (s: unknown): unknown[] => (object(s) && Array.isArray(s.nodes) ? s.nodes : [])
const nameOf = (s: unknown) => (object(s) ? optional(s.name) : null)

function instant(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\d[Tt]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)$/.test(value)
  )
    return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || Number(value.slice(11, 13)) > 23) return null
  const day = value.slice(0, 10)
  return new Date(day).toISOString().slice(0, 10) === day ? date.toISOString() : null
}

export function normalizeIssue(raw: unknown): Issue | null {
  if (
    !object(raw) ||
    !nonblank(raw.id) ||
    !nonblank(raw.identifier) ||
    !nonblank(raw.title) ||
    !nonblank(raw.state) ||
    typeof raw.dispatchable !== 'boolean'
  )
    return null
  const labels = Array.isArray(raw.labels) ? raw.labels.filter(nonblank).map(normalize) : []
  const blockers = Array.isArray(raw.blocked_by) ? raw.blocked_by.filter(object) : []
  return {
    id: raw.id,
    identifier: raw.identifier,
    title: raw.title,
    state: raw.state,
    dispatchable: raw.dispatchable,
    description: optional(raw.description),
    branch_name: optional(raw.branch_name),
    url: optional(raw.url),
    assignee_id: optional(raw.assignee_id),
    priority: typeof raw.priority === 'number' && Number.isInteger(raw.priority) ? raw.priority : null,
    native_ref: object(raw.native_ref) ? raw.native_ref : null,
    labels: [...new Set(labels)],
    blocked_by: blockers.map((b) => ({
      id: optional(b.id),
      identifier: optional(b.identifier),
      state: optional(b.state),
    })),
    created_at: instant(raw.created_at),
    updated_at: instant(raw.updated_at),
  }
}

function unique(issues: (Issue | null)[], strict: boolean, log: Log): Issue[] {
  const found = new Map<string, Issue>()
  const identifiers = new Map<string, string>()
  for (const issue of issues) {
    if (!issue) {
      if (strict) responseError()
      log('warn', 'malformed_record_omitted')
      continue
    }
    const previous = identifiers.get(issue.identifier)
    if (previous !== undefined && previous !== issue.id) responseError()
    identifiers.set(issue.identifier, issue.id)
    found.set(issue.id, issue)
  }
  return [...found.values()]
}

class FileTracker implements Tracker {
  get scope() {
    return 'file:' + this.path
  }
  readonly secretEnvironmentNames = []
  constructor(
    readonly path: string,
    private readonly log: Log,
  ) {}
  private async read(signal?: AbortSignal): Promise<unknown[]> {
    let data
    try {
      data = await readFile(this.path, { encoding: 'utf8', signal })
    } catch {
      throw new SymphonyError('tracker_request', 'Cannot read the configured task file')
    }
    try {
      const tasks: unknown = JSON.parse(data)
      if (Array.isArray(tasks)) return tasks
    } catch {
      /* Report a single stable error for invalid JSON and root types. */
    }
    return responseError()
  }
  async fetchIssuesByStates(states: string[], signal?: AbortSignal) {
    if (!states.length) return []
    return unique((await this.read(signal)).map(normalizeIssue), false, this.log).filter((i) =>
      matches(states, i.state),
    )
  }
  async fetchIssuesByIds(ids: string[], signal?: AbortSignal) {
    if (!ids.length) return []
    const scope = new Set(ids)
    const records = (await this.read(signal)).filter((r) => !object(r) || !nonblank(r.id) || scope.has(r.id))
    return unique(records.map(normalizeIssue), true, this.log)
  }
}

const fields =
  'id identifier title description priority state { name } branchName url assignee { id } labels(first: 50) { nodes { name } } inverseRelations(first: 50) { nodes { type issue { id identifier state { name } } } pageInfo { hasNextPage } } createdAt updatedAt'
const byState =
  'query SymphonyLinearPoll($projectSlug: String!, $stateNames: [String!]!, $first: Int!, $after: String) { issues(filter: {project: {slugId: {eq: $projectSlug}}, state: {name: {in: $stateNames}}}, first: $first, after: $after) { nodes { ' +
  fields +
  ' } pageInfo { hasNextPage endCursor } } }'
const byId =
  'query SymphonyLinearIssuesById($projectSlug: String!, $ids: [ID!]!, $first: Int!) { issues(filter: {project: {slugId: {eq: $projectSlug}}, id: {in: $ids}}, first: $first) { nodes { ' +
  fields +
  ' } } }'

function fromLinear(raw: unknown, terminal: string[], assignee?: string): Issue | null {
  if (!object(raw)) return null
  const relations = raw.inverseRelations
  const blocked_by = nodes(relations)
    .filter(object)
    .filter((r) => nonblank(r.type) && normalize(r.type) === 'blocks')
    .map((r) => {
      const b = object(r.issue) ? r.issue : {}
      return { id: b.id, identifier: b.identifier, state: nameOf(b.state) }
    })
  const state = nameOf(raw.state)
  const assigned = object(raw.assignee) ? raw.assignee.id : null
  const partial = object(relations) && object(relations.pageInfo) && relations.pageInfo.hasNextPage === true
  const blocked =
    state &&
    normalize(state) === 'todo' &&
    (partial || blocked_by.some((b) => !b.state || !matches(terminal, b.state)))
  return normalizeIssue({
    ...raw,
    state,
    native_ref: null,
    blocked_by,
    assignee_id: assigned,
    branch_name: raw.branchName,
    labels: nodes(raw.labels).map(nameOf),
    created_at: raw.createdAt,
    updated_at: raw.updatedAt,
    dispatchable: (!assignee || assigned === assignee) && !blocked,
  })
}

const graphqlTool: ToolSpec = {
  type: 'function',
  name: 'linear_graphql',
  description:
    'Execute a Linear GraphQL request using the configured account. Queries and mutations are supported.',
  inputSchema: {
    type: 'object',
    required: ['query'],
    additionalProperties: false,
    properties: { query: { type: 'string' }, variables: { type: 'object' } },
  },
}

class LinearTracker implements Tracker {
  get scope() {
    return JSON.stringify(['linear', this.#endpoint, this.#project])
  }
  readonly secretEnvironmentNames: string[]
  readonly tools: ToolSpec[]
  readonly #key: string
  readonly #endpoint: string
  readonly #project: string
  readonly #assignee?: string
  constructor(
    private readonly settings: Workflow['tracker'],
    env: NodeJS.ProcessEnv,
    private readonly log: Log,
  ) {
    const provider = settings.provider
    const key = provider.api_key === undefined ? env.LINEAR_API_KEY : expand(provider.api_key, env)
    if (!nonblank(key)) throw new SymphonyError('missing_tracker_secret', 'Provide a Linear API key')
    this.#key = key.trim()
    const customName = reference(provider.api_key)
    this.secretEnvironmentNames = [
      ...new Set([
        'LINEAR_API_KEY',
        'LINEAR_TOKEN',
        'LINEAR_ACCESS_TOKEN',
        ...(customName ? [customName] : []),
      ]),
    ]
    const slug = expand(provider.project_slug, env)
    if (!nonblank(slug)) configError('project_slug')
    this.#project = slug.trim()
    const endpoint =
      provider.endpoint === undefined ? 'https://api.linear.app/graphql' : expand(provider.endpoint, env)
    if (!nonblank(endpoint) || !URL.canParse(endpoint)) configError('endpoint')
    const url = new URL(endpoint)
    if (
      url.username ||
      url.password ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
    )
      configError('endpoint')
    this.#endpoint = url.href
    const assignee = provider.assignee === undefined ? env.LINEAR_ASSIGNEE : expand(provider.assignee, env)
    if (provider.assignee !== undefined && !nonblank(assignee)) configError('assignee')
    if (nonblank(assignee)) this.#assignee = assignee.trim()
    if (provider.enable_graphql_tool !== undefined && typeof provider.enable_graphql_tool !== 'boolean')
      configError('enable_graphql_tool')
    this.tools = provider.enable_graphql_tool ? [graphqlTool] : []
  }
  async #request(query: string, variables: Fields, signal?: AbortSignal): Promise<Fields> {
    const timeout = AbortSignal.timeout(30_000)
    let response
    try {
      response = await fetch(this.#endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: this.#key },
        body: JSON.stringify({ query, variables }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
    } catch {
      throw new SymphonyError('tracker_request', 'Linear request failed')
    }
    if ([401, 403, 429].includes(response.status)) {
      await response.body?.cancel()
      if (response.status === 429)
        throw new SymphonyError('tracker_rate_limited', 'Linear rate limit reached')
      throw new SymphonyError('tracker_auth', 'Linear rejected the credential')
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (
      object(payload) &&
      Array.isArray(payload.errors) &&
      payload.errors.some((e) => object(e) && object(e.extensions) && e.extensions.code === 'RATELIMITED')
    ) {
      throw new SymphonyError('tracker_rate_limited', 'Linear rate limit reached')
    }
    if (!response.ok) throw new SymphonyError('tracker_status', 'Linear returned HTTP ' + response.status)
    if (
      !object(payload) ||
      (payload.errors !== undefined && (!Array.isArray(payload.errors) || payload.errors.length)) ||
      !object(payload.data)
    )
      responseError()
    return payload.data
  }
  async #assigneeId(signal?: AbortSignal) {
    if (this.#assignee !== 'me') return this.#assignee
    const { viewer } = await this.#request('query SymphonyLinearViewer { viewer { id } }', {}, signal)
    if (!object(viewer) || !nonblank(viewer.id)) responseError()
    return viewer.id
  }
  async fetchIssuesByStates(states: string[], signal?: AbortSignal) {
    if (!states.length) return []
    const assignee = await this.#assigneeId(signal)
    const results: (Issue | null)[] = []
    const seen = new Set<string>()
    let after: string | null = null
    for (;;) {
      const { issues } = await this.#request(
        byState,
        { projectSlug: this.#project, stateNames: [...new Set(states)], first: 50, after },
        signal,
      )
      if (!object(issues) || !Array.isArray(issues.nodes)) responseError()
      for (const row of issues.nodes) results.push(fromLinear(row, this.settings.terminalStates, assignee))
      const page = issues.pageInfo
      if (!object(page) || typeof page.hasNextPage !== 'boolean') responseError()
      if (!page.hasNextPage) break
      if (!nonblank(page.endCursor) || seen.has(page.endCursor))
        throw new SymphonyError('tracker_pagination', 'Missing or repeated Linear cursor')
      after = page.endCursor
      seen.add(after)
    }
    return unique(results, false, this.log).filter((issue) => matches(states, issue.state))
  }
  async fetchIssuesByIds(ids: string[], signal?: AbortSignal) {
    if (!ids.length) return []
    const assignee = await this.#assigneeId(signal)
    const results: (Issue | null)[] = []
    const distinct = [...new Set(ids)]
    for (let i = 0; i < distinct.length; i += 50) {
      const batch = distinct.slice(i, i + 50)
      const { issues } = await this.#request(
        byId,
        { ids: batch, projectSlug: this.#project, first: batch.length },
        signal,
      )
      if (!object(issues) || !Array.isArray(issues.nodes)) responseError()
      for (const row of issues.nodes) {
        const issue = fromLinear(row, this.settings.terminalStates, assignee)
        if (!issue || !batch.includes(issue.id)) responseError()
        results.push(issue)
      }
    }
    return unique(results, true, this.log)
  }
  async executeTool(name: string, args: unknown, _issue: Issue, signal: AbortSignal): Promise<ToolResult> {
    const input = typeof args === 'string' ? { query: args } : args
    if (
      !this.tools.some((t) => t.name === name) ||
      !object(input) ||
      !nonblank(input.query) ||
      (input.variables !== undefined && !object(input.variables))
    ) {
      return { success: false, output: { error: 'Unsupported tool or invalid arguments' } }
    }
    try {
      const data = await this.#request(input.query, input.variables ?? {}, signal)
      return { success: true, output: { data } }
    } catch (e) {
      return { success: false, output: { error: reason(e) } }
    }
  }
}

export function createTracker(
  workflow: Workflow,
  env: NodeJS.ProcessEnv = process.env,
  logger?: Log,
): Tracker {
  const log = safeLog(logger)
  if (workflow.tracker.kind === 'linear') return new LinearTracker(workflow.tracker, env, log)
  const path = localPath(workflow.tracker.provider.path, dirname(workflow.path), env, 'tracker.provider.path')
  return new FileTracker(path, log)
}
