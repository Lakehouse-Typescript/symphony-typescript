import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const mode = process.argv[2]
let turns = 0
const send = (data) => process.stdout.write(JSON.stringify(data) + '\n')
const notify = (method, params = {}) => send({ method, params })
const finish = (status = 'completed') =>
  notify('turn/completed', { threadId: 'thread', turn: { id: String(turns), status } })
const request = (id, method, params = {}) =>
  send({ id, method, params: { ...params, threadId: 'thread', turnId: String(turns) } })
writeFileSync(
  'launch.json',
  JSON.stringify({
    cwd: process.cwd(),
    pid: process.pid,
    secret: Boolean(process.env.LINEAR_API_KEY || process.env.SYMPHONY_FIXTURE_KEY),
  }),
)
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync('messages.ndjson', line + '\n')
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') {
    if (mode === 'slow-read') continue
    if (mode === 'bad-response') {
      send({ id, error: { code: -32600, message: 'never log this diagnostic' } })
      continue
    }
    if (mode === 'exit') process.exit(7)
    if (mode === 'huge') {
      process.stdout.write('A'.repeat(10 * 1024 * 1024 + 1) + '\n')
      continue
    }
    process.stderr.write('{"id":1,"error":"diagnostic from stderr"}\n')
    process.stdout.write('malformed\n{"id":')
    await delay(2)
    process.stdout.write(String(id) + ',"result":{}}\r\n')
  } else if (method === 'thread/start') {
    send({ id, result: { thread: { id: 'thread' } } })
  } else if (method === 'thread/name/set') {
    send({ id, result: {} })
  } else if (method === 'turn/start') {
    turns++
    if (mode === 'early') finish()
    send({ id, result: { turn: { id: String(turns) } } })
    if (mode === 'slow-turn' || mode === 'early') continue
    if (mode === 'user-input') {
      request(44, 'item/tool/requestUserInput', {
        questions: [{ question: 'Which release should this change target?' }],
      })
      continue
    }
    if (mode === 'elicitation') {
      request(45, 'mcpServer/elicitation/request')
      continue
    }
    if (mode === 'failed' || mode === 'interrupted') {
      finish(mode)
      continue
    }
    if (mode === 'tools') {
      request(11, 'item/commandExecution/requestApproval')
      request(12, 'item/fileChange/requestApproval')
      request(13, 'item/permissions/requestApproval')
      request(14, 'item/tool/call', { tool: 'unsupported', arguments: {} })
      request(15, 'item/tool/call', { tool: 'test_query', arguments: { query: 'viewer' } })
      continue
    }
    if (mode === 'heartbeat')
      for (let n = 0; n < 5; n++) {
        await delay(45)
        notify('item/started')
      }
    notify('turn/completed', { threadId: 'thread', turn: { id: 'stale', status: 'failed' } })
    notify('turn/completed', { threadId: 'other', turn: { id: String(turns), status: 'failed' } })
    notify('thread/tokenUsage/updated', {
      threadId: 'thread',
      turnId: String(turns),
      tokenUsage: { total: { inputTokens: 50 * turns, outputTokens: 20 * turns, totalTokens: 70 * turns } },
    })
    notify('account/rateLimits/updated', { rateLimits: { remaining: 15 } })
    finish()
  } else if (id === 15) finish()
}
