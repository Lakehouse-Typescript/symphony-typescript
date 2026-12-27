import { createInterface } from 'node:readline'
import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { basename } from 'node:path'

const thread = basename(process.cwd())
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
let turns = 0
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  if (method === 'initialized') continue
  if (method === 'thread/start') send({ id, result: { thread: { id: thread } } })
  else if (method === 'turn/start') {
    const turnId = String(++turns)
    const identity = { threadId: thread, turnId }
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    await writeFile('PROMPTS.md', params.input[0].text + '\n', { flag: 'a' })
    await delay(Number(process.env.SYMPHONY_DEMO_DELAY))
    const total = { inputTokens: turns * 125, outputTokens: turns * 63, totalTokens: turns * 188 }
    send({ method: 'thread/tokenUsage/updated', params: { ...identity, tokenUsage: { total } } })
    if (turns === 2)
      await writeFile('RESULT.md', '# ' + thread + '\n\nCompleted a two-turn local rehearsal.\n')
    send({
      method: 'turn/completed',
      params: { threadId: thread, turn: { id: turnId, status: 'completed' } },
    })
  } else send({ id, result: {} })
}
