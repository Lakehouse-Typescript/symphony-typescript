#!/usr/bin/env node
import { createRequire } from 'node:module'
import { parseArgs } from 'node:util'
import { reason, safeLog, SymphonyError } from './core.js'
import { Orchestrator } from './scheduler.js'
import { serveStatus } from './http.js'
import { integer } from './workflow.js'

const invokedName = process.argv[1]?.split(/[\\/]/).pop()
const cliName = invokedName === 'symphony-typescript' ? invokedName : 'symphony'

const help = [
  `Usage: ${cliName} [WORKFLOW.md] [--port PORT] [--check]`,
  '',
  '  --resume ID   Resume a blocked task on a running service with --port PORT',
  '  --check       Validate workflow and tracker configuration, then exit',
  '  --port PORT   Serve the local dashboard on 127.0.0.1 (0 selects a free port)',
  '  -h, --help    Show this help',
  '  --version     Print the installed version',
  '',
  'The default workflow is ./WORKFLOW.md. Stop with Ctrl+C.',
  '',
  'Example:',
  `  ${cliName} WORKFLOW.md --check`,
].join('\n')

const log = safeLog()
async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    console.log(createRequire(import.meta.url)('../package.json').version)
    return
  }
  let args
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        port: { type: 'string' },
        resume: { type: 'string' },
        check: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    })
  } catch {
    throw new SymphonyError('invalid_arguments', `Check the workflow path and options with ${cliName} --help`)
  }
  const { positionals, values } = args
  if (values.help) {
    console.log(help)
    return
  }
  if (positionals.length > 1) throw new SymphonyError('invalid_arguments', help)
  if (values.resume !== undefined) {
    if (!values.resume.trim() || values.check || positionals.length || !values.port) {
      throw new SymphonyError('invalid_arguments', `Use ${cliName} --resume ID --port PORT`)
    }
    const port = integer(values.port, 1, '--port', 65535)
    const path = '/api/v1/' + encodeURIComponent(values.resume) + '/resume'
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(35_000),
    }).catch(() => {
      throw new SymphonyError('resume_failed', 'Check the local dashboard port')
    })
    if (res.status !== 202)
      throw new SymphonyError(
        'resume_failed',
        'Check task status and available capacity (HTTP ' + res.status + ')',
      )
    log('info', 'resumed', { issue_identifier: values.resume })
    return
  }
  const runtime = await Orchestrator.create(positionals[0])
  const port = values.port === undefined ? runtime.port : integer(values.port, 0, '--port', 65535)
  if (values.check) {
    log('info', 'workflow_valid', { path: runtime.path })
    return
  }
  const listener = port === undefined ? undefined : await serveStatus(runtime, port)
  if (listener) log('info', 'dashboard_listening', { url: listener.url })
  const stop = async () => {
    await Promise.all([listener?.close(), runtime.stop()])
    log('info', 'stopped')
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  log('info', 'starting', { path: runtime.path })
  try {
    await runtime.start()
  } catch (e) {
    await stop()
    throw e
  }
}

main().catch((error) => {
  log('error', 'startup_failed', { reason: reason(error) })
  process.exitCode = 1
})
