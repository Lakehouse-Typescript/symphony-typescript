# Symphony TypeScript - Schedule repository workflows from GitHub and Linear

Schedule repository work from GitHub Issues, GitHub Projects, Linear or a local JSON file. You choose how many tasks can run together. Each task keeps its own workspace across runs.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/symphony-typescript/blob/main/FEATURES.md) · [Workflows and integrations](GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

The [offline demo](examples/demo.mjs) runs three tasks in temporary directories using a [local worker](examples/demo-worker.mjs). Start from a trusted checkout on Linux with Bash and `flock` from util-linux.

```sh
npm ci
npm run demo -- --once
```

The last line reads `Verified three workspaces, six turns and three handoffs.`

Run `npm run demo`, then open the dashboard URL printed in the terminal. Two tasks can run at once, so the third starts when a slot opens. Each workspace gets its own `RESULT.md`.

Press Ctrl+C to close the dashboard and remove the demo directories.

## Prepare a workflow

Run `npm start -- --check` after building to validate [WORKFLOW.md](https://github.com/Lakehouse-Typescript/symphony-typescript/blob/main/WORKFLOW.md). The scheduler starts eligible tasks automatically and can use paid services. Review the [task lifecycle](GUIDE.md#run-your-own-tasks) before connecting your own queue.

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `symphony`.

From a trusted workflow directory, run `node dist/cli.js WORKFLOW.md --check` to validate the configuration before starting a worker. Use the path to your workflow file if it has another name.

[Resume a task](GUIDE.md#resume-a-task) · [GitHub](GUIDE.md#run-with-github) · [Linear](GUIDE.md#run-with-linear) · [Service specification](https://github.com/openai/symphony/blob/main/SPEC.md)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `symphony`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `symphony` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/symphony" --version
```
