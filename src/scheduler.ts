import { watchFile, unwatchFile } from 'node:fs'
import { resolve } from 'node:path'
import {
  SymphonyError,
  issueFields,
  matches,
  normalize,
  now,
  reason,
  safeLog,
  type Fields,
  type Issue,
  type Log,
  type Tracker,
} from './core.js'
import { emptyTokens, type SessionEvent, type Tokens } from './session.js'
import { lockRoot } from './lock.js'
import { Journal } from './recovery.js'
import { createTracker } from './tracker.js'
import { normalizeIssue } from './issue.js'
import { parseWorkflow, readWorkflow, resolveWorkflow, type Workflow } from './workflow.js'
import { Workspace, workspaceKey, workspacePath } from './workspace.js'
import { runAttempt, type RunContext } from './worker.js'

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

export const retryDelay = (attempt: number, cap: number) => Math.min(10_000 * 2 ** (attempt - 1), cap)

export interface OrchestratorOptions {
  env?: NodeJS.ProcessEnv
  log?: Log
  worker?: (context: RunContext) => Promise<void>
  trackerFactory?: (workflow: Workflow, env: NodeJS.ProcessEnv, log: Log) => Tracker
}
export type ResumeStatus = 'resumed' | 'not_blocked' | 'inactive' | 'busy' | 'unavailable'
interface Binding {
  workflow: Workflow
  tracker: Tracker
}
interface Message {
  at: string
  event: string
  message: string
}
interface Blocked {
  issue: Issue
  original: Issue
  root: string
  attempt: number | null
  at: number
}
interface Track {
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
interface Retry {
  issue: Issue
  original: Issue
  root: string
  attempt: number
  error: string | null
  due: number
  timer: NodeJS.Timeout
}

function runningRow(run: Track) {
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
function blockedRow(entry: Blocked) {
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
function retryRow(entry: Retry) {
  return {
    ...issueFields(entry.issue),
    title: entry.issue.title,
    issue_url: entry.issue.url,
    attempt: entry.attempt,
    due_at: new Date(Date.now() + Math.max(0, entry.due - performance.now())).toISOString(),
    error: entry.error,
  }
}

function binding(source: string, path: string, options: OrchestratorOptions, log: Log): Binding {
  const env = options.env ?? process.env
  const workflow = resolveWorkflow(parseWorkflow(source), path, env)
  return { workflow, tracker: (options.trackerFactory ?? createTracker)(workflow, env, log) }
}

export class Orchestrator {
  readonly #log: Log
  readonly #life = new AbortController()
  readonly #running = new Map<string, Track>()
  readonly #retries = new Map<string, Retry>()
  readonly #blocked = new Map<string, Blocked>()
  readonly #reviews = new Map<string, Issue>()
  readonly #locks = new Map<string, () => void>()
  #journal?: Journal
  #storageError: string | null = null
  readonly #history = new Map<
    string,
    {
      issue: Issue
      root: string
      original: Issue
      events: Message[]
      status: string
      error: string | null
      attempt: number | null
    }
  >()
  readonly #totals = emptyTokens()
  #elapsed = 0
  #limits: Fields | null = null
  #lastPoll: string | null = null
  #configError: string | null = null
  #trackerError: string | null = null
  #source: string
  #current: Binding
  #queue = Promise.resolve()
  #started = false
  #queued = false
  #timer?: NodeJS.Timeout
  readonly #secretNames = new Set<string>()
  #stopping?: Promise<void>
  private constructor(
    readonly path: string,
    source: string,
    private readonly options: OrchestratorOptions,
  ) {
    this.#log = safeLog(options.log)
    this.#source = source
    this.#current = this.#bind(source)
  }
  #bind(source: string): Binding {
    const { workflow, tracker } = binding(source, this.path, this.options, this.#log)
    // Keep custom credential names private after key rotation or a switch to a different tracker.
    const secrets = this.#secretNames
    for (const name of tracker.secretEnvironmentNames) secrets.add(name)
    return {
      workflow,
      tracker: {
        scope: tracker.scope,
        get secretEnvironmentNames() {
          return [...secrets]
        },
        fetchIssuesByStates: tracker.fetchIssuesByStates.bind(tracker),
        fetchIssuesByIds: tracker.fetchIssuesByIds.bind(tracker),
        tools: tracker.tools,
        executeTool: tracker.executeTool?.bind(tracker),
      },
    }
  }
  static async create(path = 'WORKFLOW.md', options: OrchestratorOptions = {}) {
    const file = resolve(path)
    return new Orchestrator(file, await readWorkflow(file), options)
  }
  get port() {
    return this.#current.workflow.port
  }
  get stopped() {
    return this.#life.signal.aborted
  }

  #releaseUnusedRoots() {
    for (const [root, release] of this.#locks) {
      if (root === this.#current.workflow.root || [...this.#running.values()].some((r) => r.root === root))
        continue
      release()
      this.#locks.delete(root)
    }
  }

  #activate(next: Binding) {
    const { workflow, tracker } = next
    const root = workflow.root
    const unlock = this.#locks.has(root) ? undefined : lockRoot(root)
    let journal: Journal
    try {
      journal = new Journal(root, JSON.stringify([workflow.tracker.kind, tracker.scope ?? this.path]))
    } catch (error) {
      unlock?.()
      throw error
    }
    if (unlock) this.#locks.set(root, unlock)
    if (this.#journal) {
      for (const run of this.#running.values()) {
        if (run.stop === 'stalled') run.stop = 'inactive'
        this.#cancel(run, 'inactive')
      }
      for (const entry of this.#retries.values()) clearTimeout(entry.timer)
      this.#retries.clear()
      this.#blocked.clear()
      this.#reviews.clear()
      this.#history.clear()
      this.#log('info', 'tracker_scope_changed')
    }
    this.#current = next
    this.#journal = journal
    this.#releaseUnusedRoots()
    for (const claim of journal.entries()) {
      const { id, identifier, status, attempt, at } = claim
      // A recovered ID is a reservation only. The tracker supplies the actual dispatch data.
      const issue = normalizeIssue({
        id,
        identifier,
        title: identifier,
        state: 'Pending refresh',
        dispatchable: false,
      })!
      const previous = { issue, original: issue, root }
      if (status === 'blocked') this.#blocked.set(id, { ...previous, attempt: attempt || null, at })
      else {
        const interrupted = status === 'running'
        const delay = interrupted ? 0 : Math.max(0, Math.min(2_147_483_647, at - Date.now()))
        this.#arm(
          previous,
          interrupted ? attempt + 1 : attempt,
          status === 'continuation' ? null : interrupted ? 'interrupted run' : 'recovered retry',
          delay,
        )
      }
      this.#log('info', 'claim_recovered', { ...issueFields(issue), status, attempt })
    }
  }

  #record(change: (journal: Journal) => void) {
    if (this.#storageError || !this.#journal) return false
    try {
      change(this.#journal)
      return true
    } catch (error) {
      this.#storageError = reason(error)
      this.#log('error', 'dispatch_paused', { reason: this.#storageError })
      return false
    }
  }

  // Polls and retry refreshes share one queue. Workers hold their claims through teardown.
  #enqueue(task: () => Promise<void>) {
    const next = this.#queue.then(async () => {
      if (!this.stopped) await task()
    })
    this.#queue = next.catch((error) => this.#log('error', 'scheduler_failed', { reason: reason(error) }))
    return this.#queue
  }
  async start() {
    if (this.#started || this.stopped)
      throw new SymphonyError('lifecycle_error', 'Create a new orchestrator to start again')
    if (!this.#journal) this.#activate(this.#current)
    this.#started = true
    watchFile(this.path, { interval: 250 }, this.#changed)
    await this.#enqueue(async () => {
      const { workflow, tracker } = this.#current
      try {
        const old = await tracker.fetchIssuesByStates(workflow.tracker.terminalStates, this.#life.signal)
        for (const issue of old) {
          if (this.stopped) return
          if (matches(workflow.tracker.terminalStates, issue.state)) await this.#clean(issue, workflow.root)
        }
      } catch (error) {
        this.#log('warn', 'startup_cleanup_failed', { reason: reason(error) })
      }
    })
    if (!this.stopped) await this.tick()
  }
  #changed = () => {
    this.requestRefresh()
  }

  requestRefresh() {
    const coalesced = this.#queued
    if (!coalesced && !this.stopped)
      void this.tick().catch((error) => {
        this.#trackerError = reason(error)
        this.#log('error', 'scheduler_failed', { reason: this.#trackerError })
      })
    return { queued: !this.stopped, coalesced, requested_at: now(), operations: ['poll', 'reconcile'] }
  }
  tick() {
    if (this.#queued || this.stopped) return this.#queue
    if (!this.#journal) {
      try {
        this.#activate(this.#current)
      } catch (error) {
        return Promise.reject(error)
      }
    }
    this.#queued = true
    clearTimeout(this.#timer)
    return this.#enqueue(async () => {
      this.#queued = false
      try {
        await this.#poll()
      } finally {
        if (this.#started && !this.stopped && !this.#queued)
          this.#timer = setTimeout(() => this.requestRefresh(), this.#current.workflow.pollMs)
      }
    })
  }
  async #reload() {
    try {
      const source = await readWorkflow(this.path)
      if (this.stopped) return false
      if (source !== this.#source || this.#configError) {
        const next = this.#bind(source)
        if (
          next.tracker.scope !== this.#current.tracker.scope ||
          next.workflow.tracker.kind !== this.#current.workflow.tracker.kind ||
          next.workflow.root !== this.#current.workflow.root
        )
          this.#activate(next)
        else this.#current = next
        this.#source = source
        this.#configError = null
        this.#log('info', 'workflow_reloaded', {
          interval_ms: next.workflow.pollMs,
          concurrency: next.workflow.concurrency,
        })
      }
      return true
    } catch (error) {
      this.#configError = reason(error)
      this.#log('error', 'workflow_reload_failed', { reason: this.#configError })
      return false
    }
  }
  async #poll() {
    const valid = await this.#reload()
    this.#trackerError = null
    await this.#reconcile()
    if (!valid || this.stopped) return
    const { workflow, tracker } = this.#current
    try {
      const candidates = await tracker.fetchIssuesByStates(workflow.tracker.activeStates, this.#life.signal)
      this.#lastPoll = now()
      await this.#updateReviews(candidates)
      const pending = candidates.filter((i) => this.#available(i)).sort(compareIssues)
      // A long paginated read can leave early candidates stale. Recheck just the next batch.
      while (pending.length && !this.stopped && this.#running.size < workflow.concurrency) {
        const batch = pending.splice(0, Math.min(50, workflow.concurrency - this.#running.size))
        const ids = batch.filter((i) => this.#available(i)).map((i) => i.id)
        if (!ids.length) continue
        const fresh = await tracker.fetchIssuesByIds(ids, this.#life.signal)
        for (const issue of fresh.sort(compareIssues)) {
          if (!ids.includes(issue.id)) continue
          if (issue.review && !issue.dispatchable) this.#reviews.set(issue.id, issue)
          if (this.#available(issue)) this.#launch(issue, null)
        }
      }
    } catch (error) {
      if (!this.stopped) {
        this.#trackerError = reason(error)
        this.#log('error', 'poll_failed', { reason: this.#trackerError })
      }
    }
  }
  async #updateReviews(candidates: Issue[]) {
    const { tracker, workflow } = this.#current
    const visible = new Set(candidates.map((i) => i.id))
    const removed = [...this.#reviews.keys()].filter((id) => !visible.has(id))
    // Disappearing from the open list can mean a merge, a move, or lost visibility.
    // Only a confirmed terminal state permits removal of the local work.
    if (removed.length) {
      const fresh = await tracker.fetchIssuesByIds(removed, this.#life.signal)
      for (const issue of fresh) {
        const previous = this.#reviews.get(issue.id)
        if (!previous || this.stopped || !matches(workflow.tracker.terminalStates, issue.state)) continue
        if (this.#blocked.has(issue.id) || this.#retries.has(issue.id)) continue
        const run = this.#running.get(issue.id)
        if (run && !run.stop) this.#cancel(run, 'terminal')
        else {
          if (run) await run.done
          if (!this.stopped && !candidates.some((i) => i.identifier === previous.identifier))
            await this.#clean(previous, workflow.root)
        }
      }
    }
    this.#reviews.clear()
    for (const issue of candidates)
      if (issue.review && !issue.dispatchable) this.#reviews.set(issue.id, issue)
  }

  #slots(issue: Issue) {
    const workflow = this.#current.workflow
    if (this.#running.size >= workflow.concurrency) return false
    // A new board can reuse the previous board's identifiers before its last hooks finish.
    let key: string
    try {
      key = workspaceKey(issue.identifier)
    } catch {
      return false
    }
    for (const run of this.#running.values()) {
      if (run.root === workflow.root && workspaceKey(run.original.identifier) === key) return false
    }
    const state = normalize(issue.state)
    const cap = workflow.byState.get(state)
    if (!cap) return true
    let count = 0
    for (const run of this.#running.values()) if (normalize(run.issue.state) === state) count++
    return count < cap
  }
  #available(issue: Issue) {
    return (
      !this.stopped &&
      !this.#storageError &&
      !this.#blocked.has(issue.id) &&
      !this.#running.has(issue.id) &&
      !this.#retries.has(issue.id) &&
      eligible(issue, this.#current.workflow.tracker) &&
      this.#slots(issue)
    )
  }
  async #clean(issue: Issue, root: string) {
    const { workflow, tracker } = this.#current
    try {
      await new Workspace(issue, { ...workflow, root }, tracker, this.#log).remove()
    } catch (error) {
      this.#log('warn', 'workspace_cleanup_failed', { ...issueFields(issue), reason: reason(error) })
    }
  }

  #cancel(run: Track, stop: NonNullable<Track['stop']>) {
    if (run.stop) return
    run.stop = stop
    run.abort.abort(new SymphonyError(stop, 'Run stopped by scheduler'))
    this.#log('info', 'stop_requested', {
      ...issueFields(run.issue),
      session_id: run.sessionId,
      reason: stop,
    })
  }
  async #reconcile() {
    const { tracker, workflow } = this.#current
    const active: Track[] = []
    for (const run of this.#running.values()) {
      const timeout = workflow.runner.stallMs
      if (timeout > 0 && performance.now() - run.lastMs > timeout) this.#cancel(run, 'stalled')
      if (!run.stop) active.push(run)
    }
    const blocked = [...this.#blocked.values()]
    if ((!active.length && !blocked.length) || this.stopped) return
    try {
      const issues = await tracker.fetchIssuesByIds(
        [...active, ...blocked].map((r) => r.issue.id),
        this.#life.signal,
      )
      const refreshed = new Map(issues.map((i) => [i.id, i]))
      for (const run of active) {
        if (this.#running.get(run.issue.id) !== run || run.stop) continue
        const issue = refreshed.get(run.issue.id)
        if (issue && matches(workflow.tracker.terminalStates, issue.state)) this.#cancel(run, 'terminal')
        else if (!issue || !eligible(issue, workflow.tracker) || issue.identifier !== run.original.identifier)
          this.#cancel(run, 'inactive')
        else run.issue = issue
      }
      for (const entry of blocked) {
        const issue = refreshed.get(entry.issue.id)
        if (this.stopped) return
        if (issue && !matches(workflow.tracker.terminalStates, issue.state)) {
          entry.issue = issue
          continue
        }
        if (issue) await this.#clean(entry.original, entry.root)
        this.#blocked.delete(entry.issue.id)
        this.#record((j) => j.release(entry.issue.id))
        this.#history.delete(entry.issue.id)
      }
    } catch (error) {
      this.#trackerError = reason(error)
      this.#log('warn', 'reconcile_failed', { reason: this.#trackerError })
    }
  }
  async resume(identifier: string): Promise<ResumeStatus> {
    const entry = [...this.#blocked.values()].find((e) => e.issue.identifier === identifier)
    if (!entry) return 'not_blocked'
    let result: ResumeStatus = 'unavailable'
    await this.#enqueue(async () => {
      if (this.#blocked.get(entry.issue.id) !== entry) {
        result = 'not_blocked'
        return
      }
      if (this.#storageError || !(await this.#reload()) || this.#blocked.get(entry.issue.id) !== entry) return
      const { workflow, tracker } = this.#current
      const id = entry.issue.id
      const fresh = await tracker.fetchIssuesByIds([id], this.#life.signal)
      if (this.stopped) return
      const issue = fresh.find((i) => i.id === id && i.identifier === identifier)
      if (!issue || !eligible(issue, workflow.tracker)) {
        result = 'inactive'
        return
      }
      if (this.#running.has(id) || !this.#slots(issue)) {
        result = 'busy'
        return
      }
      this.#blocked.delete(id)
      if (this.#launch(issue, (entry.attempt ?? 0) + 1)) result = 'resumed'
      else this.#blocked.set(id, entry)
    })
    return result
  }

  #launch(issue: Issue, attempt: number | null) {
    if (!this.#available(issue) || !this.#record((j) => j.save(issue, 'running', attempt ?? 0, Date.now())))
      return false
    const { workflow, tracker } = this.#current
    const start = performance.now()
    const run: Track = {
      journal: this.#journal!,
      issue,
      original: issue,
      attempt,
      root: workflow.root,
      started: now(),
      startedMs: start,
      lastMs: start,
      events: [],
      tokens: emptyTokens(),
      turns: 0,
      sessionId: null,
      pid: undefined,
      abort: new AbortController(),
      done: Promise.resolve(),
    }
    this.#reviews.delete(issue.id)
    this.#running.set(issue.id, run)
    this.#log('info', 'dispatched', { ...issueFields(issue), attempt })
    const signal = run.abort.signal
    const context: RunContext = {
      issue,
      attempt,
      workflow,
      tracker,
      log: this.#log,
      signal,
      onEvent: (event) => this.#observe(run, event),
      refresh: async () => {
        signal.throwIfAborted()
        const live = this.#current
        const issues = await live.tracker.fetchIssuesByIds([issue.id], signal)
        signal.throwIfAborted()
        const next = issues.find((i) => i.id === issue.id)
        if (!next || next.identifier !== issue.identifier || !eligible(next, this.#current.workflow.tracker))
          return undefined
        run.issue = next
        return next
      },
    }
    const worker = this.options.worker ?? runAttempt
    run.done = Promise.resolve()
      .then(() => worker(context))
      .then(
        () => this.#finish(run, null),
        (error) =>
          this.#finish(
            run,
            reason(error),
            error instanceof SymphonyError && error.category === 'turn_input_required',
          ),
      )
    return true
  }

  #observe(run: Track, update: SessionEvent) {
    if (run.stop || this.#running.get(run.issue.id) !== run) return
    run.lastMs = performance.now()
    if (update.event === 'input_requested' && run.journal === this.#journal) {
      // Persist before teardown. A slow final hook can outlive the scheduler.
      run.blockedAt = Date.now()
      this.#record((j) => j.save(run.issue, 'blocked', run.attempt ?? 0, run.blockedAt!))
    }
    run.pid = update.pid
    if (update.session_id) run.sessionId = update.session_id
    if (update.event === 'session_started') run.turns++
    run.events.push({ at: update.timestamp, event: update.event, message: update.message })
    if (run.events.length > 24) run.events.shift()
    if (update.rate_limits) this.#limits = update.rate_limits
    for (const key of Object.keys(run.tokens) as (keyof Tokens)[]) {
      const next = update.usage?.[key]
      if (next !== undefined && next > run.tokens[key]) {
        this.#totals[key] += next - run.tokens[key]
        run.tokens[key] = next
      }
    }
    if (update.event !== 'notification') {
      this.#log('info', update.event, { ...issueFields(run.issue), session_id: run.sessionId, pid: run.pid })
    }
  }

  async #finish(run: Track, error: string | null, needsInput = false) {
    const { issue, original, root, stop } = run
    if (this.#running.get(issue.id) !== run) return
    if (stop === 'terminal') await this.#clean(original, root)
    this.#elapsed += performance.now() - run.startedMs
    this.#running.delete(issue.id)
    this.#releaseUnusedRoots()
    if (run.journal !== this.#journal) return
    const failure = stop === 'stalled' ? 'stall timeout' : stop ? null : error
    const status = stop ?? (needsInput ? 'blocked' : failure ? 'failed' : 'completed')
    this.#history.delete(issue.id)
    this.#history.set(issue.id, {
      issue,
      original,
      root,
      events: run.events,
      status,
      error: failure,
      attempt: run.attempt,
    })
    if (this.#history.size > 100) this.#history.delete(this.#history.keys().next().value!)
    this.#log(failure ? 'warn' : 'info', 'worker_' + status, {
      ...issueFields(issue),
      session_id: run.sessionId,
      reason: failure,
    })
    if (this.stopped) return
    if (stop && stop !== 'stalled') {
      this.#record((j) => j.release(issue.id))
      return
    }
    if (status === 'blocked') {
      const at = run.blockedAt ?? Date.now()
      this.#blocked.set(issue.id, { issue, original, root, attempt: run.attempt, at })
      if (!run.blockedAt) this.#record((j) => j.save(issue, 'blocked', run.attempt ?? 0, at))
      return
    }
    this.#schedule(run, failure ? (run.attempt ?? 0) + 1 : 1, failure)
  }

  #schedule(previous: Pick<Retry, 'issue' | 'original' | 'root'>, attempt: number, error: string | null) {
    if (this.stopped) return
    const delay = error === null ? 1000 : retryDelay(attempt, this.#current.workflow.maxRetryMs)
    if (
      this.#record((j) =>
        j.save(previous.issue, error === null ? 'continuation' : 'retry', attempt, Date.now() + delay),
      )
    )
      this.#arm(previous, attempt, error, delay)
  }
  #arm(
    previous: Pick<Retry, 'issue' | 'original' | 'root'>,
    attempt: number,
    error: string | null,
    delay: number,
  ) {
    const { issue, original, root } = previous
    clearTimeout(this.#retries.get(issue.id)?.timer)
    const entry: Retry = {
      issue,
      original,
      root,
      attempt,
      error,
      due: performance.now() + delay,
      timer: setTimeout(() => void this.#enqueue(() => this.#retry(entry)), delay),
    }
    this.#retries.set(issue.id, entry)
    this.#log('info', 'retry_scheduled', { ...issueFields(issue), attempt, delay_ms: delay, reason: error })
  }
  async #retry(entry: Retry) {
    const { id } = entry.issue
    if (this.#storageError || this.#retries.get(id) !== entry) return
    if (!(await this.#reload())) {
      this.#schedule(entry, entry.attempt, 'workflow validation failed')
      return
    }
    if (this.#retries.get(id) !== entry) return
    const { workflow, tracker } = this.#current
    let issue: Issue | undefined
    try {
      const fresh = await tracker.fetchIssuesByIds([id], this.#life.signal)
      issue = fresh.find((i) => i.id === id)
    } catch (error) {
      this.#schedule(entry, entry.attempt + 1, 'retry refresh failed: ' + reason(error))
      return
    }
    if (this.stopped) return
    if (issue && matches(workflow.tracker.terminalStates, issue.state))
      await this.#clean(entry.original, entry.root)
    this.#retries.delete(id)
    if (!issue || !eligible(issue, workflow.tracker)) {
      this.#record((j) => j.release(id))
      this.#log('info', 'released', issueFields(entry.issue))
      return
    }
    if (this.#running.has(id) || !this.#slots(issue)) {
      this.#schedule({ ...entry, issue }, entry.attempt + 1, 'no available orchestrator slots')
      return
    }
    this.#launch(issue, entry.attempt)
  }

  snapshot() {
    const entries = [...this.#running.values()]
    const stamp = performance.now()
    const seconds = entries.reduce((ms, r) => ms + stamp - r.startedMs, this.#elapsed) / 1000
    const running = entries.map(runningRow)
    const retrying = [...this.#retries.values()].sort((a, b) => a.due - b.due).map(retryRow)
    const blocked = [...this.#blocked.values()].map(blockedRow)
    const reviewing = [...this.#reviews.values()]
      .filter((i) => !this.#running.has(i.id) && !this.#blocked.has(i.id) && !this.#retries.has(i.id))
      .map((i) => ({
        ...issueFields(i),
        title: i.title,
        issue_url: i.url,
        review: structuredClone(i.review),
      }))
    const recent = [...this.#history.values()].reverse().map((row) => ({
      ...issueFields(row.issue),
      title: row.issue.title,
      status: row.status,
      error: row.error,
      at: row.events.at(-1)?.at ?? null,
    }))
    return {
      generated_at: now(),
      counts: {
        running: running.length,
        retrying: retrying.length,
        blocked: blocked.length,
        reviewing: reviewing.length,
      },
      reviewing,
      blocked,
      running,
      retrying,
      recent: recent.slice(0, 15),
      codex_totals: { ...this.#totals, seconds_running: seconds },
      rate_limits: structuredClone(this.#limits),
      poll_interval_ms: this.#current.workflow.pollMs,
      concurrency: this.#current.workflow.concurrency,
      last_poll_at: this.#lastPoll,
      last_error: this.#storageError ?? this.#configError ?? this.#trackerError,
      tracker: this.#current.workflow.tracker.kind,
    }
  }

  detail(identifier: string) {
    const runs = [...this.#running.values()]
    const running = runs.find((r) => r.issue.identifier === identifier)
    const retry = [...this.#retries.values()].find((r) => r.issue.identifier === identifier)
    const past = [...this.#history.values()].reverse().find((r) => r.issue.identifier === identifier)
    const blocked = [...this.#blocked.values()].find((r) => r.issue.identifier === identifier)
    const waiting = [...this.#reviews.values()].find((i) => i.identifier === identifier)
    const review = waiting
      ? { issue: waiting, original: waiting, root: this.#current.workflow.root, attempt: null }
      : undefined
    const row = running ?? retry ?? blocked ?? review ?? past
    if (!row) return undefined
    let path: string | null = null
    try {
      path = workspacePath(row.root, row.original.identifier)
    } catch {
      /* A rejected identifier has no workspace. */
    }
    return {
      ...issueFields(row.issue),
      title: row.issue.title,
      issue_url: row.issue.url,
      status: running
        ? 'running'
        : retry
          ? 'retrying'
          : blocked
            ? 'blocked'
            : review
              ? 'reviewing'
              : past?.status,
      review: structuredClone(row.issue.review ?? null),
      blocked: blocked ? blockedRow(blocked) : null,
      workspace: { path },
      attempts: { current_retry_attempt: row.attempt },
      running: running ? runningRow(running) : null,
      retry: retry ? retryRow(retry) : null,
      recent_events: structuredClone(running?.events ?? past?.events ?? []),
      last_error: running || review ? null : (retry?.error ?? past?.error ?? null),
    }
  }

  /** Calls `stop()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.stop()
  }

  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping
    this.#life.abort()
    if (this.#started) unwatchFile(this.path, this.#changed)
    clearTimeout(this.#timer)
    for (const entry of this.#retries.values()) clearTimeout(entry.timer)
    this.#retries.clear()
    const running = [...this.#running.values()]
    for (const run of running) this.#cancel(run, 'shutdown')
    this.#stopping = Promise.all([this.#queue, ...running.map((r) => r.done)])
      .finally(() => {
        for (const release of this.#locks.values()) release()
        this.#locks.clear()
      })
      .then(() => {})
    return this.#stopping
  }
}
