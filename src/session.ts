import {
  SymphonyError,
  nonblank,
  object,
  now,
  reason,
  type Fields,
  type Issue,
  type Tracker,
  type ToolResult,
} from './core.js'
import { Transport, bounded } from './transport.js'
import { startProcess } from './process.js'
import type { Workflow } from './workflow.js'
import type { Workspace } from './workspace.js'

export type Tokens = { input_tokens: number; output_tokens: number; total_tokens: number }
export const emptyTokens = (): Tokens => ({ input_tokens: 0, output_tokens: 0, total_tokens: 0 })
export interface SessionEvent {
  event: string
  timestamp: string
  pid: number | undefined
  message: string
  session_id?: string
  usage?: Partial<Tokens>
  rate_limits?: Fields
}

function fields(value: unknown) {
  return object(value) ? value : {}
}

export function telemetry(method: string, params: Fields) {
  const msg = fields(params.msg)
  const info = fields(msg.info ?? params.info)
  const raw =
    method === 'thread/tokenUsage/updated' ? fields(params.tokenUsage ?? params.token_usage).total : undefined
  const cumulative = fields(
    raw ?? info.total_token_usage ?? params.total_token_usage ?? msg.total_token_usage,
  )
  const usage: Partial<Tokens> = {}
  for (const key of ['input', 'output', 'total'] as const) {
    const value = cumulative[key + 'Tokens'] ?? cumulative[key + '_tokens']
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      usage[(key + '_tokens') as keyof Tokens] = value
  }
  const limits = params.rateLimits ?? params.rate_limits ?? msg.rate_limits
  return { usage, rate_limits: object(limits) ? limits : undefined }
}

function identity(data: unknown, name: string) {
  if (!object(data) || !nonblank(data.id))
    throw new SymphonyError('response_error', 'Missing ' + name + ' ID')
  return data.id
}
function turnPolicy(config: Workflow['runner'], cwd: string) {
  if (config.policy) return config.policy
  if (config.sandbox === 'workspace-write')
    return {
      type: 'workspaceWrite',
      writableRoots: [cwd],
      networkAccess: false,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: true,
    }
  if (config.sandbox === 'read-only') return { type: 'readOnly', networkAccess: false }
  return undefined
}

export class Session {
  private seq = 0
  private thread = ''
  private session?: string
  private readonly io: Transport
  private readonly pid?: number
  private readonly pending: Fields[] = []
  private constructor(
    private readonly config: Workflow['runner'],
    private readonly tracker: Tracker,
    private readonly cwd: string,
    signal: AbortSignal,
    private readonly onEvent: (event: SessionEvent) => void,
  ) {
    const child = startProcess(config.command, cwd, tracker)
    this.pid = child.pid
    this.io = new Transport(child, signal)
  }
  static async open(
    workspace: Workspace,
    workflow: Workflow,
    tracker: Tracker,
    signal: AbortSignal,
    onEvent: (event: SessionEvent) => void,
  ) {
    await workspace.validate()
    signal.throwIfAborted()
    const client = new Session(workflow.runner, tracker, workspace.path, signal, onEvent)
    try {
      await client.initialize(workspace.issue)
      return client
    } catch (e) {
      client.emit('startup_failed', reason(e))
      await client.close()
      throw e
    }
  }

  private emit(event: string, message = '', extra: Partial<SessionEvent> = {}) {
    this.onEvent({ event, timestamp: now(), session_id: this.session, pid: this.pid, message, ...extra })
  }

  private async initialize(issue: Issue) {
    await this.request(
      'initialize',
      {
        clientInfo: { name: 'symphony_typescript', title: 'Symphony', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      },
      issue,
    )
    this.io.send({ method: 'initialized', params: {} })
    const result = await this.request(
      'thread/start',
      {
        cwd: this.cwd,
        approvalPolicy: this.config.approval,
        sandbox: this.config.sandbox,
        dynamicTools: this.tracker.tools ?? [],
      },
      issue,
    )
    this.thread = identity(result.thread, 'thread')
    // Naming is optional. Older servers may reject it without affecting the session.
    this.io.send({
      id: 'title',
      method: 'thread/name/set',
      params: { threadId: this.thread, name: issue.identifier + ': ' + issue.title },
    })
  }

  private async request(method: string, params: Fields, issue: Issue) {
    const id = ++this.seq
    this.io.send({ method, params, id })
    const deadline = performance.now() + this.config.readMs
    for (;;) {
      const frame = await this.io.read(deadline - performance.now(), 'response_timeout')
      if (!frame) {
        this.emit('malformed')
        continue
      }
      if (typeof frame.method === 'string') {
        if (method === 'turn/start' && frame.method.startsWith('turn/') && frame.id === undefined) {
          if (this.pending.length >= 256)
            throw new SymphonyError('response_error', 'Too many early notifications')
          this.pending.push(frame)
        } else await this.message(frame, issue, undefined, deadline - performance.now())
        continue
      }
      if (frame.id !== id) continue
      if (frame.error || !object(frame.result))
        throw new SymphonyError('response_error', method + ' request failed')
      return frame.result
    }
  }

  private async tool(frame: Fields, issue: Issue, ms: number) {
    const { tool, arguments: args } = fields(frame.params)
    let result: ToolResult = { success: false, output: { error: 'Unsupported tool' } }
    if (nonblank(tool) && this.tracker.tools?.some((t) => t.name === tool) && this.tracker.executeTool) {
      result = await bounded(
        () => this.tracker.executeTool!(tool, args, issue, this.io.signal),
        this.io.signal,
        ms,
        'turn_timeout',
      )
      this.emit(result.success ? 'tool_completed' : 'tool_failed')
    } else this.emit('unsupported_tool_call')
    this.io.send({
      id: frame.id,
      result: {
        success: result.success,
        contentItems: [{ type: 'inputText', text: JSON.stringify(result.output) }],
      },
    })
  }

  private async message(
    frame: Fields,
    issue: Issue,
    turnId: string | undefined,
    ms: number,
  ): Promise<boolean> {
    const method = frame.method
    const params = fields(frame.params)
    if (!nonblank(method)) return false
    const turn = fields(params.turn)
    const eventId = turn.id ?? params.turnId
    if (
      (this.thread && params.threadId && params.threadId !== this.thread) ||
      (turnId && eventId && eventId !== turnId)
    ) {
      if (frame.id !== undefined)
        this.io.send({ id: frame.id, error: { code: -32602, message: 'Wrong session' } })
      return false
    }
    if (
      [
        'item/tool/requestUserInput',
        'mcpServer/elicitation/request',
        'turn/input_required',
        'turn/needs_input',
        'turn/approval_required',
      ].includes(method)
    ) {
      const questions = Array.isArray(params.questions)
        ? params.questions.filter(object).map((q) => q.question)
        : []
      const question = [params.message, ...questions].filter(nonblank).join(' ').slice(0, 1000)
      this.emit('input_requested', question)
      throw new SymphonyError('turn_input_required', 'This turn requires operator input')
    }
    if (frame.id !== undefined) {
      if (method === 'item/tool/call') await this.tool(frame, issue, ms)
      else if (
        method.endsWith('/requestApproval') ||
        method === 'applyPatchApproval' ||
        method === 'execCommandApproval'
      ) {
        const result =
          method === 'item/permissions/requestApproval'
            ? { permissions: {}, scope: 'turn' }
            : { decision: method.endsWith('/requestApproval') ? 'decline' : 'abort' }
        this.io.send({ id: frame.id, result })
        this.emit('approval_declined')
      } else {
        this.io.send({ id: frame.id, error: { code: -32601, message: 'Unsupported request' } })
        this.emit('unsupported_request')
      }
      return false
    }
    if (
      method === 'turn/failed' ||
      (method === 'error' && params.willRetry === false) ||
      (method === 'turn/completed' && (turn.status === 'failed' || turn.error))
    ) {
      throw new SymphonyError('turn_failed', 'App server reported a failed turn')
    }
    if (
      method === 'turn/cancelled' ||
      method === 'turn/interrupted' ||
      (method === 'turn/completed' && ['interrupted', 'cancelled', 'canceled'].includes(String(turn.status)))
    ) {
      throw new SymphonyError('turn_cancelled', 'App server interrupted the turn')
    }
    if (method === 'turn/completed' && turnId) {
      if (turn.status !== undefined && turn.status !== 'completed')
        throw new SymphonyError('response_error', 'Unexpected final turn status')
      this.emit('turn_completed', '', telemetry(method, params))
      return true
    }
    this.emit('notification', method.slice(0, 120), telemetry(method, params))
    return false
  }

  async turn(issue: Issue, prompt: string) {
    try {
      const result = await this.request(
        'turn/start',
        {
          threadId: this.thread,
          cwd: this.cwd,
          approvalPolicy: this.config.approval,
          sandboxPolicy: turnPolicy(this.config, this.cwd),
          input: [{ type: 'text', text: prompt, text_elements: [] }],
        },
        issue,
      )
      const turnId = identity(result.turn, 'turn')
      this.session = this.thread + '-' + turnId
      this.emit('session_started')
      for (;;) {
        const frame = this.pending.shift() ?? (await this.io.read(this.config.turnMs, 'turn_timeout'))
        if (!frame) {
          this.emit('malformed')
          continue
        }
        if (await this.message(frame, issue, turnId, this.config.turnMs)) return
      }
    } catch (e) {
      this.emit(e instanceof SymphonyError ? e.category : 'turn_ended_with_error', reason(e))
      throw e
    }
  }
  close() {
    return this.io.close()
  }
}
