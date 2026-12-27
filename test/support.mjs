import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { normalizeIssue, resolveWorkflow } from '../dist/index.js'

export const quiet = () => {}
export const issue = (id = '1', extra = {}) =>
  normalizeIssue({
    id,
    identifier: 'DEMO-' + id,
    title: 'Work ' + id,
    state: 'Todo',
    dispatchable: true,
    ...extra,
  })
export const config = (extra = {}) => ({
  tracker: { kind: 'file', provider: { path: 'tasks.json' } },
  workspace: { root: 'jobs' },
  ...extra,
})
export const workflow = (dir, extra = {}) =>
  resolveWorkflow(
    { config: config(extra), prompt_template: 'Task {{ issue.identifier }}' },
    join(dir, 'WORKFLOW.md'),
  )
export const source = (extra = {}, body = 'Task {{ issue.identifier }}') =>
  '---\n' + JSON.stringify(config(extra)) + '\n---\n' + body
export async function fixture(t, extra = {}, tasks = []) {
  const dir = await mkdtemp(join(tmpdir(), 'symphony-test-'))
  const path = join(dir, 'WORKFLOW.md')
  const board = (items) => writeFile(join(dir, 'tasks.json'), JSON.stringify(items))
  const edit = (changes, body) => writeFile(path, source(changes, body))
  await edit(extra)
  await board(tasks)
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, path, board, edit }
}
export async function until(check, timeout = 10000) {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) throw Error('Condition timed out: ' + check)
    await wait(15)
  }
}
