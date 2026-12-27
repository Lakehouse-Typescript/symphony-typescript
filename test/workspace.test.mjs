import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readFile, symlink, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { Workspace, validateWorkspace, workspaceKey, workspacePath } from '../dist/index.js'
import { fixture, issue, quiet, workflow } from './support.mjs'

const tracker = { secretEnvironmentNames: [] }
test('sanitized keys retain safe characters and disambiguate identical replacements', () => {
  assert.equal(workspaceKey('ABC-1.2_a'), 'ABC-1.2_a')
  assert.match(workspaceKey('a/../b'), /^a_\.\._b-[0-9a-f]{16,}$/)
  assert.equal(workspaceKey('x/y'), workspaceKey('x/y'))
  assert.notEqual(workspaceKey('x/y'), workspaceKey('x:y'))
  for (const bad of [' ', '.', '..'])
    assert.throws(() => workspaceKey(bad), { category: 'invalid_workspace_cwd' })
  assert.throws(() => workspacePath('/', 'a'))
})
test('fresh setup, reuse and best-effort teardown all run inside one directory', async (t) => {
  const { dir } = await fixture(t)
  const log = []
  const w = new Workspace(
    issue(),
    workflow(dir, {
      hooks: {
        after_create: 'pwd > here; echo created >> events',
        before_run: 'echo begin >> events',
        after_run: 'echo after >> events; exit 2',
        before_remove: 'echo removed > ../../result; exit 1',
      },
    }),
    tracker,
    (...args) => log.push(args),
  )
  assert.equal((await w.prepare()).created_now, true)
  assert.equal((await w.prepare()).created_now, false)
  await w.hook('before_run')
  await w.hook('after_run')
  assert.equal((await readFile(join(w.path, 'here'), 'utf8')).trim(), w.path)
  assert.equal(await readFile(join(w.path, 'events'), 'utf8'), 'created\nbegin\nafter\n')
  await w.remove()
  await w.remove()
  assert.equal(await readFile(join(dir, 'result'), 'utf8'), 'removed\n')
  await assert.rejects(access(w.path))
  assert.equal(log.filter((row) => row[1] === 'hook_failed').length, 2)
})
test('creation failure rolls back a fresh run, before_run failure preserves reusable work', async (t) => {
  const { dir } = await fixture(t)
  const bad = new Workspace(
    issue(),
    workflow(dir, { hooks: { after_create: 'touch partial; exit 3' } }),
    tracker,
    quiet,
  )
  await assert.rejects(bad.prepare(), { category: 'hook_failed' })
  await assert.rejects(access(bad.path))
  const retry = new Workspace(issue(), workflow(dir, { hooks: { before_run: 'exit 1' } }), tracker, quiet)
  assert.equal((await retry.prepare()).created_now, true)
  await assert.rejects(retry.hook('before_run'), { category: 'hook_failed' })
  await access(retry.path)
})
test('a timeout stops hook descendants and distinguishes cleanup from preparation', async (t) => {
  const { dir } = await fixture(t)
  const w = new Workspace(
    issue(),
    workflow(dir, { hooks: { before_run: 'sleep 30 & wait', after_run: 'sleep 30', timeout_ms: 100 } }),
    tracker,
    quiet,
  )
  await w.prepare()
  const start = Date.now()
  await assert.rejects(w.hook('before_run'), { category: 'hook_timeout' })
  await w.hook('after_run')
  assert.ok(Date.now() - start < 3000)
})
test('workspace validation rejects files, linked workspaces, swapped paths and linked roots', async (t) => {
  const { dir } = await fixture(t)
  const w = new Workspace(issue(), workflow(dir), tracker, quiet)
  await mkdir(w.root)
  await writeFile(w.path, 'keep')
  await assert.rejects(w.prepare(), { category: 'invalid_workspace_cwd' })
  await assert.rejects(w.remove(), { category: 'invalid_workspace_cwd' })
  const keep = join(dir, 'keep')
  await rename(w.path, keep)
  await w.prepare()
  await assert.rejects(validateWorkspace(w.root, w.issue.identifier, dir), {
    category: 'invalid_workspace_cwd',
  })
  await rename(w.path, join(dir, 'away'))
  await symlink(dir, w.path)
  await assert.rejects(w.prepare(), { category: 'invalid_workspace_cwd' })
  await assert.rejects(w.remove(), { category: 'invalid_workspace_cwd' })
  const other = join(dir, 'linked')
  await symlink(dir, other)
  const linked = new Workspace(issue(), workflow(dir, { workspace: { root: other } }), tracker, quiet)
  await assert.rejects(linked.prepare(), { category: 'invalid_workspace_cwd' })
  assert.equal(await readFile(keep, 'utf8'), 'keep')
})
