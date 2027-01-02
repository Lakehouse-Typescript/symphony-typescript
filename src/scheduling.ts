import { issueFields, matches, type Issue } from './core.js'
import type { Tokens } from './session.js'
import { Journal } from './recovery.js'
import type { Workflow } from './workflow.js'

export function eligible(issue: Issue, config: Workflow['tracker']) {
  return Boolean(
    issue.id.trim() &&
    issue.identifier.trim() &&
    issue.title.trim() &&
    issue.state.trim() &&
    issue.dispatchable === true &&
    matches(config.activeStates, issue.state) &&
    !matches(config.terminalStates, issue.state) &&
    config.requiredLabels.every((label) => label && matches(issue.labels, label)),
  )
}

export function compareIssues(a: Issue, b: Issue): number {
  const rank = (p: number | null) => (p && Number.isInteger(p) && p >= 1 && p <= 4 ? p : 5)
  const created = (i: Issue) => (i.created_at ? Date.parse(i.created_at) : Infinity)
  return (
    rank(a.priority) - rank(b.priority) ||
    created(a) - created(b) ||
    (a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0)
  )
}

export interface Message {
  at: string
  event: string
  message: string
}

export interface Blocked {
  issue: Issue
  original: Issue
  root: string
  attempt: number | null
  at: number
}

export interface Track {
  journal: Journal
  issue: Issue
  original: Issue
  root: string
  attempt: number | null
  started: string
  startedMs: number
  lastMs: number
  blockedAt?: number
  events: Message[]
  tokens: Tokens
  turns: number
  sessionId: string | null
  pid: number | undefined
  abort: AbortController
  stop?: 'shutdown' | 'terminal' | 'inactive' | 'stalled'
  done: Promise<void>
}

export interface Retry {
  issue: Issue
  original: Issue
  root: string
  attempt: number
  error: string | null
  due: number
  timer: NodeJS.Timeout
}

export function runningRow(run: Track) {
  const last = run.events.at(-1)
  return {
    ...issueFields(run.issue),
    issue_url: run.issue.url,
    title: run.issue.title,
    state: run.issue.state,
    session_id: run.sessionId,
    turn_count: run.turns,
    started_at: run.started,
    last_event: last?.event ?? null,
    last_event_at: last?.at ?? null,
    last_message: last?.message ?? '',
    tokens: { ...run.tokens },
    pid: run.pid ?? null,
  }
}

export function blockedRow(entry: Blocked) {
  return {
    ...issueFields(entry.issue),
    title: entry.issue.title,
    issue_url: entry.issue.url,
    state: entry.issue.state,
    attempt: entry.attempt,
    blocked_at: new Date(entry.at).toISOString(),
    reason: 'Operator input required',
  }
}

export function retryRow(entry: Retry) {
  return {
    ...issueFields(entry.issue),
    title: entry.issue.title,
    issue_url: entry.issue.url,
    attempt: entry.attempt,
    due_at: new Date(Date.now() + Math.max(0, entry.due - performance.now())).toISOString(),
    error: entry.error,
  }
}
