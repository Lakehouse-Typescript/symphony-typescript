import { SymphonyError, object, nonblank, normalize, type Issue, type Log } from './core.js'

export function responseError(): never {
  throw new SymphonyError('tracker_response', 'Tracker returned incomplete or invalid data')
}
export function configError(key: string): never {
  throw new SymphonyError('invalid_tracker_config', 'Check tracker.provider.' + key)
}
const optional = (s: unknown) => (typeof s === 'string' ? s : null)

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

export function unique(issues: (Issue | null)[], strict: boolean, log: Log): Issue[] {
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
