#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { reason, safeLog, SymphonyError } from './core.js'
import { Orchestrator } from './scheduler.js'
import { serveStatus } from './http.js'
import { integer } from './workflow.js'

const help = [
  'Usage: symphony [WORKFLOW.md] [--port PORT] [--check]',
  '',
  '  --check       Validate workflow and tracker configuration, then exit',
  '  --port PORT   Serve the local dashboard on 127.0.0.1 (0 selects a free port)',
  '  -h, --help    Show this help',
  '',
  'The default workflow is ./WORKFLOW.md. Stop with Ctrl+C.',
].join('\n')

const log = safeLog()
async function main() {
  let args
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        port: { type: 'string' },
        check: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    })
  } catch {
    throw new SymphonyError('invalid_arguments', help)
  }
  const { positionals, values } = args
  if (values.help) {
    console.log(help)
    return
  }
  if (positionals.length > 1) throw new SymphonyError('invalid_arguments', help)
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
