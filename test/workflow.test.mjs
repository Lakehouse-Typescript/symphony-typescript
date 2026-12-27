import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createTracker, loadWorkflow, parseWorkflow, renderPrompt, resolveWorkflow } from '../dist/index.js'
import { config, fixture, issue, workflow } from './support.mjs'

test('workflow accepts a body, YAML, CRLF, and a blank header', () => {
  assert.deepEqual(parseWorkflow('  run\n--- \n'), { config: {}, prompt_template: 'run\n---' })
  assert.deepEqual(parseWorkflow('\ufeff---\r\nfoo: true\r\n---\r\n Body \r\n'), {
    config: { foo: true },
    prompt_template: 'Body',
  })
  assert.deepEqual(parseWorkflow('---\n---'), { config: {}, prompt_template: '' })
})
test('file, YAML and map errors remain distinguishable', async () => {
  await assert.rejects(loadWorkflow('/nonexistent/symphony-test.md'), { category: 'missing_workflow_file' })
  for (const bad of ['---\nfoo: yes', '---\nbad: [\n---', '---\na: 1\na: 2\n---'])
    assert.throws(() => parseWorkflow(bad), { category: 'workflow_parse_error' })
  for (const bad of ['null', '- a', 'abc'])
    assert.throws(() => parseWorkflow('---\n' + bad + '\n---'), {
      category: 'workflow_front_matter_not_a_map',
    })
})
test('workflow-relative paths, typed defaults, provider-owned keys, and shell-preserving expansion', async (t) => {
  const { dir, path } = await fixture(t)
  const loaded = await loadWorkflow(path)
  assert.equal(loaded.root, join(dir, 'jobs'))
  const command = 'runner "$API" app-server'
  const definition = {
    config: {
      tracker: { kind: 'linear', provider: { extra: { a: 1 } }, project_slug: 'x' },
      workspace: { root: '$ROOT' },
      codex: { command },
      agent: { max_concurrent_agents_by_state: { ' In PROGRESS ': '3', Todo: 0, Bad: 'one', Other: 1.2 } },
    },
    prompt_template: 'body',
  }
  const w = resolveWorkflow(definition, path, { ROOT: '~/runs', HOME: dir })
  assert.equal(w.root, join(dir, 'runs'))
  assert.equal(w.runner.command, command)
  assert.equal(w.tracker.provider.project_slug, 'x')
  assert.deepEqual(w.tracker.provider.extra, { a: 1 })
  assert.deepEqual([...w.byState], [['in progress', 3]])
  const defaults = resolveWorkflow({ config: { tracker: { kind: 'linear' } }, prompt_template: '' })
  assert.equal(defaults.root, join(tmpdir(), 'symphony_workspaces'))
  assert.deepEqual(
    [defaults.pollMs, defaults.concurrency, defaults.maxTurns, defaults.maxRetryMs, defaults.hooks.timeoutMs],
    [30000, 10, 20, 300000, 60000],
  )
  assert.equal(defaults.runner.command, 'codex app-server')
  assert.deepEqual(
    [defaults.runner.readMs, defaults.runner.turnMs, defaults.runner.stallMs],
    [5000, 3600000, 300000],
  )
  assert.equal(defaults.port, undefined)
})
test('configuration validation catches bad bounds and references', () => {
  const bad = [
    { workspace: { root: '/' } },
    { workspace: { root: '$MISSING_ROOT' } },
    { workspace: { root: 'https://host' } },
    { polling: { interval_ms: 0 } },
    { codex: { command: '  ' } },
    { codex: { read_timeout_ms: -1 } },
    { codex: { turn_sandbox_policy: 'bad' } },
    { hooks: { timeout_ms: 0 } },
    { hooks: { after_create: 3 } },
    { agent: { max_turns: '2.5' } },
    { agent: { max_concurrent_agents: -1 } },
    { server: { port: 65536 } },
    { tracker: { kind: 'file', required_labels: 1 } },
  ]
  for (const raw of bad) assert.throws(() => workflow('/tmp', raw), { category: 'invalid_config' })
  for (const tracker of [{}, { kind: 'unsupported' }])
    assert.throws(() => workflow('/tmp', { tracker }), { category: 'unsupported_tracker_kind' })
  assert.equal(workflow('/tmp', { codex: { stall_timeout_ms: -1 } }).runner.stallMs, -1)
  const linear = (provider) =>
    resolveWorkflow({ config: config({ tracker: { kind: 'linear', provider } }), prompt_template: '' })
  assert.throws(
    () =>
      createTracker(linear({ api_key: '$MY_TEST_KEY', project_slug: 'p' }), {
        MY_TEST_KEY: '',
        LINEAR_API_KEY: 'fallback',
      }),
    { category: 'missing_tracker_secret' },
  )
  for (const provider of [
    {},
    { project_slug: 'p', endpoint: 'http://remote.test' },
    { project_slug: 'p', endpoint: 'invalid' },
    { project_slug: 'p', assignee: 1 },
  ]) {
    assert.throws(() => createTracker(linear(provider), { LINEAR_API_KEY: 'mock' }), {
      category: 'invalid_tracker_config',
    })
  }
})
test('strict Liquid preserves nested values, first attempts, retries, and a fallback prompt', () => {
  const item = issue('123', {
    labels: ['red', 'blue'],
    blocked_by: [{ identifier: 'DEMO-1' }],
    native_ref: { ticket: 'ABC' },
  })
  const template =
    '{{issue.native_ref.ticket}} {% for label in issue.labels %}{{label|upcase}} {% endfor %}{{issue.blocked_by[0].identifier}}{% if attempt %}/{{attempt}}{% endif %}'
  assert.equal(renderPrompt(template, item), 'ABC RED BLUE DEMO-1')
  assert.equal(renderPrompt(template, item, 2), 'ABC RED BLUE DEMO-1/2')
  assert.match(renderPrompt('', item), /DEMO-123/)
  for (const bad of [
    '{{ issue.missing }}',
    '{{ missing }}',
    '{{ issue.title | unknown }}',
    '{% include "package.json" %}',
  ])
    assert.throws(() => renderPrompt(bad, item), { category: 'template_render_error' })
  assert.throws(() => renderPrompt('{% if issue %}', item), { category: 'template_parse_error' })
})
