import type { Issue, Log, Tracker } from './core.js'
import { Session, type SessionEvent } from './session.js'
import { renderPrompt, type Workflow } from './workflow.js'
import { Workspace } from './workspace.js'

export interface RunContext {
  workflow: Workflow
  tracker: Tracker
  issue: Issue
  attempt: number | null
  signal: AbortSignal
  log: Log
  onEvent: (event: SessionEvent) => void
  refresh: () => Promise<Issue | undefined>
}

export async function runAttempt(context: RunContext) {
  const { workflow, tracker, issue, attempt, signal, log, onEvent, refresh } = context
  const workspace = new Workspace(issue, workflow, tracker, log)
  await workspace.prepare(signal)
  let session: Session | undefined
  try {
    await workspace.hook('before_run', signal)
    const prompt = renderPrompt(workflow.prompt, issue, attempt)
    session = await Session.open(workspace, workflow, tracker, signal, onEvent)
    let current: Issue | undefined = issue
    for (let index = 0; index < workflow.maxTurns && current; index++) {
      signal.throwIfAborted()
      await session.turn(
        current,
        index === 0
          ? prompt
          : 'Continue working on ' +
              current.identifier +
              ' from the existing thread and workspace. Follow the original instructions and finish the remaining work.',
      )
      current = await refresh()
    }
  } finally {
    try {
      await session?.close()
    } finally {
      await workspace.hook('after_run')
    }
  }
}
