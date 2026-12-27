import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { normalizeIssue, resolveWorkflow, runAttempt } from '../dist/index.js'

const home = await mkdtemp(join(tmpdir(), 'symphony-protocol-'))
let calls = 0
const server = createServer(async (req, res) => {
  req.resume()
  if (!req.url.startsWith('/v1/responses')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"data":[],"models":[]}')
    return
  }
  const id = 'resp_' + ++calls
  const item = {
    type: 'message',
    id: 'msg_' + calls,
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'Local fixture received.', annotations: [] }],
  }
  const events = [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: item.content[0].text,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 51, output_tokens: 9, total_tokens: 60 },
      },
    },
  ]
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(
    events
      .map((e, i) => 'event: ' + e.type + '\ndata: ' + JSON.stringify({ ...e, sequence_number: i }) + '\n\n')
      .join(''),
  )
})
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await writeFile(
    join(home, 'config.toml'),
    [
      'model = "local-fixture"',
      'model_provider = "simulation"',
      'check_for_update_on_startup = false',
      '[model_providers.simulation]',
      'name = "Local fixture"',
      'wire_api = "responses"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      'requires_openai_auth = false',
    ].join('\n'),
  )
  const command = 'env -i PATH="$PATH" HOME="' + home + '" CODEX_HOME="' + home + '" codex app-server'
  const workflow = resolveWorkflow(
    {
      config: {
        workspace: { root: 'workspaces' },
        tracker: { kind: 'file', provider: { path: 'unused.json' } },
        agent: { max_turns: 2 },
        codex: { command, read_timeout_ms: 15000, turn_timeout_ms: 15000 },
      },
      prompt_template: 'Confirm receipt of this local protocol fixture.',
    },
    join(home, 'WORKFLOW.md'),
  )
  const issue = normalizeIssue({
    id: 'demo',
    identifier: 'LOCAL-1',
    title: 'Local protocol check',
    state: 'Todo',
    dispatchable: true,
  })
  const events = []
  await runAttempt({
    workflow,
    issue,
    attempt: null,
    signal: AbortSignal.timeout(40000),
    log: () => {},
    tracker: {
      secretEnvironmentNames: [],
      tools: [
        {
          type: 'function',
          name: 'check_fixture',
          description: 'Fixture for declaration validation',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    },
    refresh: async () => issue,
    onEvent: (e) => events.push(e),
  })
  assert.equal(calls, 2)
  const start = events.filter((e) => e.event === 'session_started')
  assert.equal(start.length, 2)
  assert.equal(start[0].pid, start[1].pid)
  assert.notEqual(start[0].session_id, start[1].session_id)
  assert.equal(events.filter((e) => e.event === 'turn_completed').length, 2)
  console.log('Verified two turns with the installed app server and local response fixture.')
} finally {
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
