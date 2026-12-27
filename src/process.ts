import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname } from 'node:path'
import { inheritedLock } from './lock.js'
import type { Tracker } from './core.js'

export function startProcess(command: string, cwd: string, tracker: Tracker) {
  const env = { ...process.env }
  const names = new Set([
    'LINEAR_API_KEY',
    'LINEAR_ACCESS_TOKEN',
    'LINEAR_TOKEN',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'GITHUB_PAT',
    'GH_ENTERPRISE_TOKEN',
    'GITHUB_ENTERPRISE_TOKEN',
    'GITLAB_TOKEN',
    'GITLAB_ACCESS_TOKEN',
    'GL_TOKEN',
    ...tracker.secretEnvironmentNames,
  ])
  for (const name of names) delete env[name]
  // Login profiles may export credentials again after the shell starts.
  const unset = [...names].filter((name) => /^[A-Za-z_]\w*$/.test(name)).join(' ')
  return spawn('bash', ['-lc', 'unset ' + unset + '\n' + command], {
    cwd,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe', ...inheritedLock(dirname(cwd))],
  }) as ChildProcessWithoutNullStreams
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

export async function stopProcess(child: ChildProcess) {
  const pid = child.pid
  child.stdin?.destroy()
  if (pid && signalGroup(pid, 'SIGTERM')) {
    for (let n = 0; n < 15 && signalGroup(pid, 0); n++) await delay(20)
    if (signalGroup(pid, 0)) signalGroup(pid, 'SIGKILL')
  }
  child.stdout?.destroy()
  child.stderr?.destroy()
}
