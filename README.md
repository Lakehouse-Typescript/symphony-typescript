# Symphony TypeScript — Task scheduling for repository workflows

Run a repository workflow for each eligible task in GitHub Issues, GitHub Projects, Linear or a local JSON file. A shared queue controls concurrency, and each task gets a reusable workspace.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/symphony-typescript/blob/main/FEATURES.md) · [Workflows and integrations](GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

Use a trusted Linux checkout with Bash and `flock` from util-linux. The [offline demo](examples/demo.mjs) uses a [local worker](examples/demo-worker.mjs) and temporary directories.

```sh
npm ci
npm run demo -- --once
```

Look for three workspaces, six turns and three handoffs. To explore the same workflow in a browser, run `npm run demo` and open the loopback URL from the terminal. Watch three tasks share two slots and inspect each generated `RESULT.md`.

Press Ctrl+C to close the dashboard and remove the demo directories.

## Prepare a workflow

Run `npm start -- --check` after building to validate [WORKFLOW.md](https://github.com/Lakehouse-Typescript/symphony-typescript/blob/main/WORKFLOW.md). Review the [task lifecycle](GUIDE.md#run-your-own-tasks) before adding eligible work. The scheduler starts those tasks automatically and can use paid services.

[Resume a task](GUIDE.md#resume-a-task) · [GitHub](GUIDE.md#run-with-github) · [Linear](GUIDE.md#run-with-linear) · [Service specification](https://github.com/openai/symphony/blob/main/SPEC.md)
