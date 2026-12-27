# Symphony TypeScript — Repository workflows and task scheduling

Run a repository workflow for each eligible task in GitHub Issues, GitHub Projects, Linear or a local JSON file. Each task gets a reusable directory, a session with its own thread, and a place in a shared queue. The command line and TypeScript library use the same scheduler.

Node.js 22.15+ · [Quick start](#quick-start) · [Run your own tasks](#run-your-own-tasks) · [Resume a task](#resume-a-task) · [Features](FEATURES.md) · [Examples](examples) · [Development](#development) · [License](#license)

This implementation follows the [Symphony service specification](https://github.com/openai/symphony/blob/main/SPEC.md). It targets trusted Linux environments with Bash, `flock` from util-linux and Node.js 22.15 or newer.

## Quick start

Run the [offline demo](examples/demo.mjs) from the source directory. It creates
a temporary workspace and uses the [demo worker](examples/demo-worker.mjs)
so you can follow the full task lifecycle locally.

```sh
npm ci
npm run demo -- --once
```

A successful run reports three workspaces, six turns and three handoffs.

For the interactive dashboard, run `npm run demo` and open the loopback address printed in the terminal. Watch three simulated tasks share two slots, open a task to see its turns, and check the generated `RESULT.md` in its workspace. The demo uses a temporary directory and a local protocol fixture. Ctrl+C stops the service and removes the demo directory.

## Run your own tasks

```sh
npm run build
npm start -- --check
npm start -- --port 4000
```

Visit [the local dashboard](http://127.0.0.1:4000). In the source checkout, `WORKFLOW.md` watches the initially empty `tasks.json` every five seconds. `--check` validates the configuration and exits.

The installed commands `symphony` and `symphony-typescript` read `WORKFLOW.md` from your working directory. Pass a path to select a different workflow, for example `symphony ./team/WORKFLOW.md --check`.

For real tasks, install and authenticate a compatible [stdio app server](https://github.com/openai/symphony/blob/main/SPEC.md#10-agent-runner-protocol-coding-agent-integration). Adding an eligible row starts work automatically and can consume paid usage. For example, save this array in the task file.

```json
[
  {
    "id": "sample-1",
    "identifier": "LOCAL-1",
    "title": "Write a quick start for the sample project",
    "description": "Include a short example and record the checks you ran.",
    "state": "Todo",
    "dispatchable": true,
    "priority": 2,
    "labels": ["docs"]
  }
]
```

Change the state to `Review` to stop work and keep the directory for inspection. While a task stays eligible, Symphony continues it across turns and sessions. The turn cap applies per session. A terminal state such as `Done` triggers directory removal during active reconciliation, a pending retry, or the startup sweep. Save work you want to keep before moving a task to a terminal state.

## Resume a task

When a run needs input, open **Blocked** on the dashboard and select the task. Add the requested details to the task or its workspace, then choose **Resume task**. The CLI can also contact the running service.

```sh
npm start -- --resume LOCAL-1 --port 4000
```

Each service owns one workspace root. Use a separate root for each concurrent service. A private recovery file preserves blocked tasks, retry deadlines and interrupted attempts across restarts. The scheduler refreshes the task before starting a new session in the existing directory.

## Run with GitHub

Choose the [repository workflow](examples/github.md) for open issues or the [project workflow](examples/github-project.md) for a board's **Status** column. Both examples select tasks labeled `symphony`. Use a dedicated workspace root for each repository.

1. Set `GITHUB_REPOSITORY` to `owner/repo` and `SOURCE_REPO_URL` to its clone URL. Configure Git's own read access for private clones.
2. Provide a read-only `GITHUB_TOKEN` through your shell's secret manager. Grant access to the selected issues, pull requests and check results. For a board, add project read access and set `GITHUB_PROJECT_ID` to the [project node ID](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects).
3. Validate the selected workflow and start the service. For a board, use `examples/github-project.md` in both commands.

```sh
npm start -- examples/github.md --check
npm start -- examples/github.md --port 4000
```

The **Review** queue shows linked pull requests, checks and the current commit. The scheduler picks up the task again when a check needs attention or a reviewer requests changes. GitHub access is read-only. You control pushes and merges. [Review routing](FEATURES.md#pull-request-review) covers draft changes, multiple links and check results.

## Run with Linear

Use [the Linear workflow](examples/WORKFLOW.md) with a dedicated test project and a repository you trust. Set `LINEAR_API_KEY` through your shell's secret manager. Set `LINEAR_PROJECT_SLUG` to the project's slug ID and `SOURCE_REPO_URL` to the clone URL. The workflow selects tasks with the `symphony` label and runs a fresh clone on first use.

```sh
npm start -- examples/WORKFLOW.md --check
npm run test:linear
npm start -- examples/WORKFLOW.md --port 4000
```

The smoke check reads active tasks and refreshes up to five by ID. The scheduler reads tracker state. Use the board to move work to review, or enable the optional GraphQL tool for a trusted workflow with its own handoff instructions. [Tracker profiles and operational settings](FEATURES.md) describe the permissions, defaults, and error categories.

## Use the library

From the built checkout, save this as `service.mts` alongside `WORKFLOW.md`.
Run `node --experimental-strip-types service.mts` and open the printed URL.
The example starts a scheduler, so use a dedicated workspace root and begin
with an empty task list. Press Ctrl+C to close the dashboard and scheduler.

```ts
import { Orchestrator, serveStatus } from 'symphony-typescript'

const service = await Orchestrator.create('./WORKFLOW.md')
const dashboard = await serveStatus(service, 0)
console.log(dashboard.url)

try {
  await service.start()
  console.log(service.snapshot().counts)
  await new Promise<void>((resolve) => process.once('SIGINT', resolve))
} finally {
  await Promise.all([service.stop(), dashboard.close()])
}
```

`Orchestrator.create` accepts optional `log`, `worker`, `env` and `trackerFactory` settings. The environment option supplies workflow and tracker references. Shell processes inherit the host environment with tracker credentials removed. Embedders can use `tick()` for a single cycle, `requestRefresh()` for a queued poll, `detail(identifier)` for recent events, and `resume(identifier)` for a blocked task. Call `stop()` to release timers, child processes and watchers.

## Handle errors

Import `SymphonyError` and `isSymphonyError` from `symphony-typescript` or
`symphony-typescript/errors`. Use `isSymphonyError(error, 'invalid_workflow')`
to narrow a caught value and its `category` in TypeScript. The guard checks
the error class and the exact category.

## Resource cleanup

Use `await using` with `Orchestrator` to call `stop()` on scope exit.

Keep the orchestrator in scope while polling. Scope exit stops the watcher and waits for
shutdown.

## Development

| Command | Checks |
| --- | --- |
| `npm test` | Workflow parsing, tracker reads, workspace locks, crash recovery, scheduling, stdio, CLI and HTTP contracts |
| `npm run typecheck` | Strict TypeScript definitions |
| `npm run format:check` | Source and test formatting |
| `npm run test:package` | Clean archive install, typed consumer, CLI, dashboard and offline demo |
| `npm run test:protocol` | Two turns through the installed app server with a temporary home and loopback response fixture |
| `npm run test:github` | Offline GitHub Issues, Projects and pull request checks using a loopback fixture |
| `npm run test:linear` | Optional, read-only check of the selected Linear project |

### Resume work after restart

The recovery suite restarts with an outstanding retry and checks that its
original deadline and attempt count survive. It also traces a paused task
through explicit resume.

```sh
npm run build
node --test test/recovery.test.mjs
```

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution.
