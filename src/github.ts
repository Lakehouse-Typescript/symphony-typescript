import {
  matches,
  nonblank,
  normalize,
  object,
  SymphonyError,
  type Issue,
  type Log,
  type Tracker,
} from './core.js'
import { GitHubClient } from './github-client.js'
import { configError, normalizeIssue, responseError, unique } from './issue.js'
import { expand, type Workflow } from './workflow.js'

const itemFields = `
  id isArchived project { id }
  status: fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } }
  content {
    __typename
    ... on Issue {
      id number title body state url createdAt updatedAt repository { nameWithOwner }
      labels(first: 100) { nodes { name } }
      assignees(first: 100) { nodes { login } }
    }
  }`
const projectQuery = `query SymphonyProject($project: ID!, $field: String!, $after: String) {
  node(id: $project) { ... on ProjectV2 {
    id items(first: 50, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { ${itemFields} }
    }
  } }
}`
const itemsQuery = `query SymphonyItems($ids: [ID!]!, $field: String!) {
  nodes(ids: $ids) { ... on ProjectV2Item { ${itemFields} } }
}`
const pullsQuery = `query SymphonyPulls($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Issue {
    id number repository { nameWithOwner }
    closedByPullRequestsReferences(first: 2) { nodes {
      number url isDraft headRefName headRefOid reviewDecision repository { nameWithOwner }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
    } }
  } }
}`

function repository(value: unknown): value is string {
  return nonblank(value) && /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(value) && !/\/\.{1,2}$/.test(value)
}
function nodes(connection: unknown): unknown[] {
  if (!object(connection) || !Array.isArray(connection.nodes)) responseError()
  return connection.nodes
}
function configured(value: unknown, field: string, env: NodeJS.ProcessEnv) {
  if (value === undefined) return undefined
  const resolved = expand(value, env)
  if (!nonblank(resolved)) configError(field)
  return resolved.trim()
}

export class GitHubTracker implements Tracker {
  readonly #client: GitHubClient
  readonly #repo?: string
  readonly #project?: string
  readonly #field: string
  readonly #assignee?: string
  readonly #watch: boolean
  readonly #routing: Pick<Workflow['tracker'], 'activeStates' | 'terminalStates' | 'requiredLabels'>
  readonly scope: string
  readonly secretEnvironmentNames: readonly string[]

  constructor(
    settings: Workflow['tracker'],
    env: NodeJS.ProcessEnv,
    private readonly log: Log,
  ) {
    const { activeStates, terminalStates, requiredLabels } = settings
    this.#routing = { activeStates, terminalStates, requiredLabels }
    const p = settings.provider
    this.#repo = configured(p.repo, 'repo', env)?.toLowerCase()
    if (this.#repo !== undefined && !repository(this.#repo)) configError('repo')
    this.#project = configured(p.project_id, 'project_id', env)
    this.#field = configured(p.status_field, 'status_field', env) ?? 'Status'
    if (settings.kind === 'github_project') {
      if (!this.#project) configError('project_id')
    } else {
      if (!this.#repo) configError('repo')
      if (this.#project) configError('project_id')
      if (p.status_field !== undefined) configError('status_field')
    }
    this.#assignee = configured(p.assignee, 'assignee', env)?.toLowerCase()
    if (p.watch_pull_requests !== undefined && typeof p.watch_pull_requests !== 'boolean')
      configError('watch_pull_requests')
    this.#watch = p.watch_pull_requests === true
    this.#client = new GitHubClient(p, env)
    this.secretEnvironmentNames = this.#client.secretEnvironmentNames
    this.scope = JSON.stringify([settings.kind, this.#client.api, this.#repo, this.#project])
  }

  #fromIssue(
    raw: unknown,
    projectItem?: { id: string; repo: string; status: string },
  ): Issue | null | undefined {
    if (!object(raw)) return null
    if ('pull_request' in raw) return undefined
    const { number } = raw
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 || !nonblank(raw.state))
      return null
    const repo = projectItem?.repo ?? this.#repo!
    const node = projectItem ? raw.id : raw.node_id
    const state = normalize(raw.state)
    if (!['open', 'closed'].includes(state)) return null
    const labels = projectItem ? nodes(raw.labels) : raw.labels
    const assignees = projectItem ? nodes(raw.assignees) : raw.assignees
    const logins = Array.isArray(assignees)
      ? assignees
          .filter(object)
          .map((a) => a.login)
          .filter(nonblank)
      : []
    const assigned = this.#assignee ? logins.find((login) => normalize(login) === this.#assignee) : logins[0]
    return normalizeIssue({
      id: projectItem?.id ?? String(number),
      identifier: this.#repo ? 'GH-' + number : repo + '#' + number,
      state: state === 'closed' ? 'closed' : (projectItem?.status ?? state),
      title: raw.title,
      description: raw.body,
      url: projectItem ? raw.url : raw.html_url,
      assignee_id: assigned,
      dispatchable: state === 'open' && (!this.#assignee || Boolean(assigned)),
      labels: Array.isArray(labels) ? labels.map((label) => (object(label) ? label.name : label)) : [],
      created_at: projectItem ? raw.createdAt : raw.created_at,
      updated_at: projectItem ? raw.updatedAt : raw.updated_at,
      native_ref: {
        repo,
        number,
        node_id: nonblank(node) ? node : null,
        project_id: this.#project ?? null,
        project_item_id: projectItem?.id ?? null,
        pull_request: null,
      },
    })
  }

  #fromItem(raw: unknown): Issue | null | undefined {
    if (raw === null) return undefined
    if (
      !object(raw) ||
      !nonblank(raw.id) ||
      typeof raw.isArchived !== 'boolean' ||
      !object(raw.project) ||
      !nonblank(raw.project.id)
    )
      return null
    if (raw.project.id !== this.#project || raw.isArchived || raw.content === null) return undefined
    const item = raw.content
    if (!object(item) || !nonblank(item.__typename)) return null
    if (item.__typename !== 'Issue') return undefined
    if (!object(item.repository) || !repository(item.repository.nameWithOwner)) return null
    const repo = normalize(item.repository.nameWithOwner)
    if (this.#repo && repo !== this.#repo) return undefined
    if (raw.status === null && item.state !== 'CLOSED') return undefined
    const status = item.state === 'CLOSED' ? 'closed' : object(raw.status) ? raw.status.name : null
    if (!nonblank(status)) return null
    return this.#fromIssue(item, { id: raw.id, repo, status })
  }

  async #board(signal?: AbortSignal) {
    const found: (Issue | null)[] = []
    const seen = new Set<string>()
    let after: string | null = null
    for (;;) {
      const data = await this.#client.query(
        projectQuery,
        { project: this.#project, field: this.#field, after },
        signal,
      )
      if (!object(data.node) || data.node.id !== this.#project || !object(data.node.items)) responseError()
      const { items } = data.node
      for (const item of nodes(items)) {
        const issue = this.#fromItem(item)
        if (issue !== undefined) found.push(issue)
      }
      const page = items.pageInfo
      if (!object(page) || typeof page.hasNextPage !== 'boolean') responseError()
      if (!page.hasNextPage) return found
      if (!nonblank(page.endCursor) || seen.has(page.endCursor))
        throw new SymphonyError('tracker_pagination', 'Missing or repeated project cursor')
      after = page.endCursor
      seen.add(after)
    }
  }

  async fetchIssuesByStates(states: string[], signal?: AbortSignal) {
    if (!states.length) return []
    const found: (Issue | null)[] = this.#project ? await this.#board(signal) : []
    if (!this.#project) {
      const wanted = ['open', 'closed'].filter((s) => matches(states, s))
      if (!wanted.length) return []
      for await (const page of this.#client.issues(
        this.#repo!,
        wanted.length === 1 ? wanted[0]! : 'all',
        signal,
      )) {
        for (const row of page) {
          const issue = this.#fromIssue(row)
          if (issue !== undefined) found.push(issue)
        }
      }
    }
    return this.#withReviews(
      unique(found, false, this.log).filter((i) => matches(states, i.state)),
      signal,
    )
  }

  async fetchIssuesByIds(ids: string[], signal?: AbortSignal) {
    const found: (Issue | null)[] = []
    const distinct = [...new Set(ids)]
    const size = this.#project ? 50 : 5
    for (let start = 0; start < distinct.length; start += size) {
      const batch = distinct.slice(start, start + size)
      if (this.#project) {
        const data = await this.#client.query(itemsQuery, { ids: batch, field: this.#field }, signal)
        if (!Array.isArray(data.nodes) || data.nodes.length !== batch.length) responseError()
        for (const [index, item] of data.nodes.entries()) {
          if (item !== null && (!object(item) || item.id !== batch[index])) responseError()
          const issue = this.#fromItem(item)
          if (issue !== undefined) found.push(issue)
        }
      } else {
        const records = await Promise.all(
          batch.map((id) =>
            /^[1-9]\d*$/.test(id) ? this.#client.issue(this.#repo!, id, signal) : undefined,
          ),
        )
        for (const record of records) {
          if (record === undefined) continue
          const issue = this.#fromIssue(record)
          if (issue !== undefined) found.push(issue)
        }
      }
    }
    return this.#withReviews(unique(found, true, this.log), signal)
  }

  async #withReviews(rows: Issue[], signal?: AbortSignal) {
    if (!this.#watch) return rows
    const issues = rows.filter(
      (i) =>
        i.dispatchable &&
        matches(this.#routing.activeStates, i.state) &&
        !matches(this.#routing.terminalStates, i.state) &&
        this.#routing.requiredLabels.every((l) => matches(i.labels, l)),
    )
    for (let start = 0; start < issues.length; start += 25) {
      const batch = issues.slice(start, start + 25)
      const ids = batch.map((i) => i.native_ref?.node_id)
      if (!ids.every(nonblank)) responseError()
      const data = await this.#client.query(pullsQuery, { ids }, signal)
      if (!Array.isArray(data.nodes) || data.nodes.length !== ids.length) responseError()
      for (const [index, row] of data.nodes.entries()) {
        const issue = batch[index]!
        const ref = issue.native_ref!
        if (
          !object(row) ||
          row.id !== ids[index] ||
          row.number !== ref.number ||
          !object(row.repository) ||
          !nonblank(row.repository.nameWithOwner) ||
          normalize(row.repository.nameWithOwner) !== ref.repo
        )
          responseError()
        const pulls = nodes(row.closedByPullRequestsReferences)
        if (pulls.length === 0) continue
        issue.dispatchable = false
        if (pulls.length > 1) {
          issue.review = { summary: 'Multiple linked pull requests', pull_request: null }
          continue
        }
        const pull = pulls[0]
        if (
          !object(pull) ||
          !object(pull.repository) ||
          !nonblank(pull.repository.nameWithOwner) ||
          !nonblank(pull.headRefOid) ||
          !nonblank(pull.headRefName) ||
          typeof pull.isDraft !== 'boolean'
        )
          responseError()
        if (normalize(pull.repository.nameWithOwner) !== ref.repo) {
          issue.review = { summary: 'Cross-repository review', pull_request: null }
          continue
        }
        if (
          typeof pull.number !== 'number' ||
          !nonblank(pull.url) ||
          (pull.reviewDecision !== null && !nonblank(pull.reviewDecision))
        )
          responseError()
        const latest = nodes(pull.commits)[0]
        if (!object(latest) || !object(latest.commit) || latest.commit.oid !== pull.headRefOid)
          responseError()
        const rollup = latest.commit.statusCheckRollup
        if (rollup !== null && (!object(rollup) || !nonblank(rollup.state))) responseError()
        const checks = object(rollup) && nonblank(rollup.state) ? rollup.state : null
        const pr = {
          number: pull.number,
          url: pull.url,
          sha: pull.headRefOid,
          branch: pull.headRefName,
          review: pull.reviewDecision,
          checks,
          draft: pull.isDraft,
        }
        ref.pull_request = pr
        issue.branch_name = pr.branch
        const fixing = checks === 'FAILURE' || checks === 'ERROR'
        const changes = pr.review === 'CHANGES_REQUESTED'
        issue.dispatchable = !pr.draft && (changes || fixing)
        const summary = pr.draft
          ? 'Draft'
          : changes
            ? 'Changes requested'
            : fixing
              ? 'Checks failed'
              : checks === 'PENDING' || checks === 'EXPECTED'
                ? 'Checks pending'
                : pr.review === 'APPROVED'
                  ? 'Approved'
                  : 'Awaiting review'
        issue.review = { summary, pull_request: pr }
      }
    }
    return rows
  }
}
