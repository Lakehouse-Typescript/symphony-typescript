import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import assert from 'node:assert/strict'

const cwd = mkdtempSync(join(tmpdir(), 'symphony-package-'))
const run = (bin, args, dir = cwd) => execFileSync(bin, args, { cwd: dir, encoding: 'utf8', timeout: 60000 })
try {
  run('npm', ['run', 'build'], process.cwd())
  const [{ filename }] = JSON.parse(
    run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', cwd], process.cwd()),
  )
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'module', private: true }))
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', join(cwd, filename)])
  const bin = join(cwd, 'node_modules/.bin/symphony')
  assert.match(run(bin, ['--help']), /Usage/)
  writeFileSync(join(cwd, 'WORKFLOW.md'), '---\ntracker: {kind: file, provider: {path: tasks.json}}\n---\n')
  writeFileSync(join(cwd, 'tasks.json'), '[]')
  run(bin, ['--check'])
  writeFileSync(
    join(cwd, 'consumer.ts'),
    [
      "import {Orchestrator,serveStatus,workspaceKey,type OrchestratorOptions} from 'symphony-typescript'",
      'const options:OrchestratorOptions={log:()=>{}}',
      'const runtime=await Orchestrator.create(undefined,options)',
      'const http=await serveStatus(runtime,0)',
      'try {',
      '  await runtime.start()',
      '  if(workspaceKey("ABC-9")!=="ABC-9")throw Error("workspace key")',
      '  if(!(await (await fetch(http.url)).text()).includes("Run overview"))throw Error("dashboard missing")',
      '} finally {await runtime.stop();await http.close()}',
    ].join('\n'),
  )
  run(resolve('node_modules/.bin/tsc'), [
    '--module',
    'nodenext',
    '--target',
    'es2023',
    '--strict',
    '--types',
    'node',
    '--typeRoots',
    resolve('node_modules/@types'),
    'consumer.ts',
  ])
  run(process.execPath, ['consumer.js'])
  const output = run(process.execPath, ['node_modules/symphony-typescript/examples/demo.mjs', '--once'])
  assert.match(output, /Verified three workspaces/)
  console.log('Verified clean installation, CLI, TypeScript imports, status server and offline demo.')
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
