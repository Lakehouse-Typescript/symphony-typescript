import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { Liquid } from 'liquidjs'
import { parse as yaml } from 'yaml'
import { SymphonyError, nonblank, normalize, object, type Fields, type Issue } from './core.js'

export interface WorkflowDefinition {
  config: Fields
  prompt_template: string
}

export function parseWorkflow(text: string): WorkflowDefinition {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines[0]?.trimEnd() !== '---') return { config: {}, prompt_template: text.trim() }
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---')
  if (end === -1) throw new SymphonyError('workflow_parse_error', 'Close the YAML header with ---')
  let config: unknown
  const header = lines.slice(1, end).join('\n')
  try {
    config = header.trim() ? yaml(header, { maxAliasCount: 50, logLevel: 'error' }) : {}
  } catch {
    throw new SymphonyError('workflow_parse_error', 'Check the YAML header syntax')
  }
  if (!object(config))
    throw new SymphonyError('workflow_front_matter_not_a_map', 'Use a YAML mapping in the header')
  return {
    config,
    prompt_template: lines
      .slice(end + 1)
      .join('\n')
      .trim(),
  }
}

function invalid(key: string): never {
  throw new SymphonyError('invalid_config', 'Check the value of ' + key)
}
function section(raw: Fields, key: string): Fields {
  const value = raw[key]
  if (value === undefined) return {}
  return object(value) ? value : invalid(key)
}
function strings(value: unknown, fallback: string[], key: string): string[] {
  if (value === undefined) return fallback
  if (!Array.isArray(value) || !value.every((s) => typeof s === 'string')) invalid(key)
  return value.map((s) => s.trim())
}
export function integer(value: unknown, min: number, key: string, max = 2_147_483_647): number {
  const n = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max ? n : invalid(key)
}
function positive(section: Fields, key: string, fallback: number): number {
  return section[key] === undefined ? fallback : integer(section[key], 1, key)
}
export function reference(value: unknown) {
  return typeof value === 'string' ? /^\$([a-zA-Z_]\w*)$/.exec(value)?.[1] : undefined
}
export function expand(value: unknown, env: NodeJS.ProcessEnv): unknown {
  const ref = reference(value)
  return ref ? env[ref] : value
}
export function localPath(value: unknown, base: string, env: NodeJS.ProcessEnv, key: string): string {
  const path = expand(value, env)
  if (!nonblank(path) || path.includes('\0') || /^\w+:\/\//.test(path)) invalid(key)
  return resolve(
    base,
    path.replace(/^~(?=\/|$)/, () => env.HOME || homedir()),
  )
}
function script(hooks: Fields, key: string): string | null {
  const value = hooks[key]
  if (value == null) return null
  return typeof value === 'string' ? value : invalid('hooks.' + key)
}

export function resolveWorkflow(
  definition: WorkflowDefinition,
  file = 'WORKFLOW.md',
  env: NodeJS.ProcessEnv = process.env,
) {
  const raw = definition.config
  const path = resolve(file)
  const tracker = section(raw, 'tracker')
  const kind = tracker.kind
  if (kind !== 'linear' && kind !== 'file' && kind !== 'github' && kind !== 'github_project') {
    throw new SymphonyError(
      'unsupported_tracker_kind',
      'Choose tracker.kind file, linear, github or github_project',
    )
  }
  const provider = { ...section(tracker, 'provider') }
  if (kind === 'linear') {
    for (const key of ['project_slug', 'api_key', 'endpoint', 'assignee']) {
      if (!(key in provider) && key in tracker) provider[key] = tracker[key]
    }
  }
  const workspace = section(raw, 'workspace')
  const root = localPath(
    workspace.root === undefined ? join(tmpdir(), 'symphony_workspaces') : workspace.root,
    dirname(path),
    env,
    'workspace.root',
  )
  if (root === parse(root).root) invalid('workspace.root')
  const hooks = section(raw, 'hooks')
  const limits = section(raw, 'agent')
  const runner = section(raw, 'codex')
  const server = section(raw, 'server')
  const byState = new Map<string, number>()
  for (const [state, value] of Object.entries(section(limits, 'max_concurrent_agents_by_state'))) {
    const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
    if (state.trim() && typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
      byState.set(normalize(state), n)
  }
  const command = runner.command === undefined ? 'codex app-server' : runner.command
  if (!nonblank(command) || command.includes('\0')) invalid('codex.command')
  const approval = runner.approval_policy ?? 'never'
  const sandbox = runner.thread_sandbox ?? 'workspace-write'
  const policy = runner.turn_sandbox_policy ?? null
  if (!nonblank(approval) && !object(approval)) invalid('codex.approval_policy')
  if (!nonblank(sandbox)) invalid('codex.thread_sandbox')
  if (policy !== null && !object(policy)) invalid('codex.turn_sandbox_policy')
  return {
    path,
    prompt: definition.prompt_template,
    tracker: {
      kind,
      provider,
      activeStates: strings(
        tracker.active_states,
        kind === 'github' ? ['open'] : ['Todo', 'In Progress'],
        'tracker.active_states',
      ),
      terminalStates: strings(
        tracker.terminal_states,
        kind === 'github' ? ['closed'] : ['Closed', 'Cancelled', 'Canceled', 'Duplicate', 'Done'],
        'tracker.terminal_states',
      ),
      requiredLabels: strings(tracker.required_labels, [], 'tracker.required_labels').map(normalize),
    },
    root,
    hooks: {
      after_create: script(hooks, 'after_create'),
      before_run: script(hooks, 'before_run'),
      after_run: script(hooks, 'after_run'),
      before_remove: script(hooks, 'before_remove'),
      timeoutMs: positive(hooks, 'timeout_ms', 60_000),
    },
    pollMs: positive(section(raw, 'polling'), 'interval_ms', 30_000),
    concurrency: positive(limits, 'max_concurrent_agents', 10),
    maxTurns: positive(limits, 'max_turns', 20),
    maxRetryMs: positive(limits, 'max_retry_backoff_ms', 300_000),
    byState,
    runner: {
      command,
      approval,
      sandbox,
      policy,
      readMs: positive(runner, 'read_timeout_ms', 5000),
      turnMs: positive(runner, 'turn_timeout_ms', 3_600_000),
      stallMs:
        runner.stall_timeout_ms === undefined
          ? 300_000
          : integer(runner.stall_timeout_ms, Number.MIN_SAFE_INTEGER, 'codex.stall_timeout_ms'),
    },
    port: server.port === undefined ? undefined : integer(server.port, 0, 'server.port', 65535),
  }
}
export type Workflow = ReturnType<typeof resolveWorkflow>
export async function readWorkflow(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    throw new SymphonyError('missing_workflow_file', 'Cannot read workflow at ' + resolve(path))
  }
}
export async function loadWorkflow(
  path = 'WORKFLOW.md',
  env: NodeJS.ProcessEnv = process.env,
): Promise<Workflow> {
  return resolveWorkflow(parseWorkflow(await readWorkflow(path)), path, env)
}

const liquid = new Liquid({
  strictVariables: true,
  strictFilters: true,
  ownPropertyOnly: true,
  templates: {},
  parseLimit: 2_000_000,
  memoryLimit: 16_000_000,
  renderLimit: 2000,
})
export function renderPrompt(template: string, issue: Issue, attempt: number | null = null): string {
  const source =
    template.trim() || 'Work on {{ issue.identifier }}. {{ issue.title }}\n{{ issue.description }}'
  let parsed
  try {
    parsed = liquid.parse(source)
  } catch (error) {
    if (error instanceof Error && /undefined filter/i.test(error.message)) {
      throw new SymphonyError('template_render_error', 'Unknown Liquid filter')
    }
    throw new SymphonyError('template_parse_error', 'Check the Liquid template syntax')
  }
  try {
    return liquid.renderSync(parsed, { issue, attempt }) as string
  } catch {
    throw new SymphonyError('template_render_error', 'Check Liquid variables and filters')
  }
}
