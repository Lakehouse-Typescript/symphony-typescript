export type Fields = Record<string, unknown>
export type Log = (level: 'info' | 'warn' | 'error', event: string, fields?: Fields) => void

export class SymphonyError extends Error {
  override name = 'SymphonyError'
  constructor(
    readonly category: string,
    message: string,
  ) {
    super(message)
  }
}

export function reason(error: unknown): string {
  if (error instanceof SymphonyError) return error.category + ': ' + error.message
  const code = error instanceof Error && 'code' in error ? String(error.code) : 'unexpected_error'
  return code
}

export function object(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}
export const normalize = (s: string) => s.trim().toLowerCase()
export const matches = (list: string[], value: string) => list.some((s) => normalize(s) === normalize(value))
export const now = () => new Date().toISOString()

export interface Blocker {
  id: string | null
  identifier: string | null
  state: string | null
}
export interface Review {
  summary: string
  pull_request: {
    number: number
    url: string
    sha: string
    branch: string
    review: string | null
    checks: string | null
    draft: boolean
  } | null
}
export interface Issue {
  review?: Review
  id: string
  identifier: string
  title: string
  state: string
  dispatchable: boolean
  native_ref: Fields | null
  description: string | null
  priority: number | null
  branch_name: string | null
  url: string | null
  assignee_id: string | null
  labels: string[]
  blocked_by: Blocker[]
  created_at: string | null
  updated_at: string | null
}

export function issueFields(issue: Issue) {
  return { issue_id: issue.id, issue_identifier: issue.identifier }
}

export const stderrLog: Log = (level, event, fields) => {
  const entries = Object.entries({ at: now(), level, event, ...fields })
  process.stderr.write(entries.map(([key, value]) => key + '=' + JSON.stringify(value)).join(' ') + '\n')
}

export function safeLog(sink: Log = stderrLog): Log {
  return (level, event, fields) => {
    try {
      sink(level, event, fields)
    } catch {
      try {
        stderrLog('warn', 'log_sink_failed', { original_event: event })
      } catch {
        /* No writable sink. */
      }
    }
  }
}

export interface ToolSpec {
  type: 'function'
  name: string
  description: string
  inputSchema: Fields
}
export interface ToolResult {
  success: boolean
  output: unknown
}

export interface Tracker {
  /** Dispatch IDs and retry claims are local to one tracker scope. */
  readonly scope?: string
  readonly secretEnvironmentNames: readonly string[]
  fetchIssuesByStates(states: string[], signal?: AbortSignal): Promise<Issue[]>
  fetchIssuesByIds(ids: string[], signal?: AbortSignal): Promise<Issue[]>
  readonly tools?: readonly ToolSpec[]
  executeTool?(name: string, args: unknown, issue: Issue, signal: AbortSignal): Promise<ToolResult>
}
