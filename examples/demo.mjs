// Run `npm run demo` from the repository root.

import { mkdtemp, writeFile, readFile, rm, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { Orchestrator, serveStatus, runAttempt } from '../dist/index.js'

const quick = process.argv.includes('--once')
const dir = await mkdtemp(join(tmpdir(), 'symphony-demo-'))
const path = join(dir, 'WORKFLOW.md')
const tasks = join(dir, 'tasks.json')
const board = ['Check import paths', 'Review the release notes', 'Verify the sample workflow'].map(
  (title, i) => ({
    id: String(i + 1),
    identifier: 'LOCAL-' + (i + 1),
    title,
    state: 'Todo',
    dispatchable: true,
    priority: i + 1,
  }),
)
process.env.SYMPHONY_DEMO_RUNNER = fileURLToPath(new URL('demo-worker.mjs', import.meta.url))
process.env.SYMPHONY_DEMO_DELAY = quick ? '25' : '5500'
const workflow = [
  '---',
  'tracker:',
  '  kind: file',
  '  provider:',
  '    path: tasks.json',
  'workspace:',
  '  root: workspaces',
  'polling:',
  '  interval_ms: 1500',
  'agent:',
  '  max_concurrent_agents: 2',
  '  max_turns: 2',
  'codex:',
  '  command: node "$SYMPHONY_DEMO_RUNNER"',
  '---',
  'Complete {{ issue.identifier }}. {{ issue.title }}',
].join('\n')
let runtime, listener
try {
  await writeFile(path, workflow)
  await writeFile(tasks, JSON.stringify(board))
  // Model a handoff to review as each simulated worker finishes.
  let updates = Promise.resolve()
  runtime = await Orchestrator.create(path, {
    worker: async (context) => {
      await runAttempt(context)
      const receipt = join(dir, 'workspaces', context.issue.identifier, 'RESULT.md')
      await readFile(receipt)
      updates = updates.then(async () => {
        board.find((row) => row.id === context.issue.id).state = 'Review'
        await writeFile(tasks + '.new', JSON.stringify(board))
        await rename(tasks + '.new', tasks)
      })
      await updates
    },
  })
  listener = await serveStatus(runtime, 0)
  console.log('Open ' + listener.url + ' to follow three simulated tasks.')
  console.log('Temporary workspace directory ' + dir)
  const stopped = Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')])
  await runtime.start()
  if (quick) {
    const deadline = Date.now() + 15000
    while (runtime.snapshot().recent.length < board.length || runtime.snapshot().counts.retrying) {
      if (Date.now() > deadline) throw Error('Demo timed out')
      await delay(50)
    }
    if (board.some((row) => row.state !== 'Review') || runtime.snapshot().codex_totals.total_tokens !== 1128)
      throw Error('Demo verification failed')
    console.log('Verified three workspaces, six turns and three handoffs.')
  } else await stopped
} finally {
  await Promise.all([runtime?.stop(), listener?.close()])
  await rm(dir, { recursive: true, force: true })
}
