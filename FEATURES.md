# Workflow and operations

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

[Configuration](#configuration) · [Tracker profiles](#tracker-profiles) · [Scheduling and recovery](#scheduling-and-recovery) · [Trust and workspaces](#trust-and-workspaces) · [Status and errors](#status-and-errors)

## Configuration

The CLI accepts `symphony [path] [--check] [--port PORT]`. The default path is `WORKFLOW.md` in the current directory. The file begins with a YAML mapping between two lines containing `---`, followed by a Markdown prompt. The [upstream field reference](https://github.com/openai/symphony/blob/main/SPEC.md#53-front-matter-schema) gives the canonical section names. Unknown fields remain available for extensions.

| Setting | Default and behavior |
| --- | --- |
| `tracker.kind` | Required. Choose `file`, `linear`, `github` or `github_project`. Each profile below owns its `tracker.provider` settings. |
| `tracker.active_states` | `open` for GitHub Issues, `Todo` and `In Progress` for the other profiles |
| `tracker.terminal_states` | `closed` for GitHub Issues. Other profiles use `Closed`, `Cancelled`, `Canceled`, `Duplicate`, `Done`. Terminal states take precedence. |
| `tracker.required_labels` | Empty list. Each configured label must match. A blank entry makes every task ineligible. |
| `polling.interval_ms` | 30,000 ms between cycles, with an immediate startup poll |
| `workspace.root` | The system temporary directory plus `symphony_workspaces`. Relative paths resolve alongside the workflow. Paths accept `~` and whole-value `$NAME` references. |
| `hooks.timeout_ms` | 60,000 ms per script |
| `max_concurrent_agents` | 10 running attempts across the service |
| `max_concurrent_agents_by_state` | Empty mapping. Positive integer values limit individual states. State keys use trimmed, lowercase comparisons. |
| `max_turns` | 20 turns per thread |
| `max_retry_backoff_ms` | 300,000 ms |
| `command` | The standard app-server command from the specification. Bash expands shell variables. |
| `approval_policy` | `never`. The client declines command and file approvals, grants an empty permission set, and ends a turn requiring user input or elicitation. |
| `thread_sandbox` | `workspace-write` |
| `turn_sandbox_policy` | The sandbox confines writes to the selected directory, blocks network access and keeps shared temporary directories outside the workspace. Explicit policies pass through to the server. A read-only thread defaults to a read-only turn. |
| `read_timeout_ms` | 5,000 ms per synchronous protocol request |
| `turn_timeout_ms` | 3,600,000 ms of stream silence, reset with each incoming frame |
| `stall_timeout_ms` | 300,000 ms of event inactivity, checked during reconciliation. Set to zero or below to disable this check. |
| `server.port` | The listener is opt-in. Port 0 selects a free port, positive ports select a fixed port, and the CLI takes precedence. Restart to change the listener. |

The scheduler watches the workflow and reads it again before polls and retries. A valid edit changes scheduling, tracker reads and future attempts. A session keeps its original settings, tools and credentials through teardown. A change of tracker scope or workspace root stops active attempts and loads the reservations for the new scope. The previous root stays locked through final hooks. Invalid edits produce a visible error and pause dispatch while reconciliation uses the latest valid configuration. Save a valid workflow to resume.

The prompt uses strict Liquid with `issue` and `attempt` in scope. The first attempt has a null value and subsequent attempts start at one. A blank body uses the task identifier, title and description. Template errors affect the current attempt. Every successful turn triggers a tracker refresh. A continuing thread receives concise guidance with its existing history.

## Tracker profiles

All adapters return unique dispatch IDs and complete task snapshots. State and label comparisons trim whitespace and ignore case. Labels are lowercase, deduplicated and nonblank. Integer priorities 1 through 4 sort first, then other values. Creation time sorts oldest first, followed by identifier. Optional timestamps become UTC ISO strings for valid RFC 3339 instants. The default for absent or malformed metadata is null or an empty list. A malformed candidate is logged and omitted. A malformed requested snapshot fails the entire refresh. An empty state or ID list returns an empty array immediately.

### Local JSON

Use `kind: file` with a required `provider.path`. The path supports the workflow's local path expansion rules. The adapter reads the complete JSON array on each lookup. Save updates by replacing the file atomically when writing from another process.

Each record supplies nonblank strings for `id`, `identifier`, `title` and `state`, plus a boolean `dispatchable`. Use a stable opaque ID, a distinct human identifier for each task, and an explicit routing decision. Optional fields are `description`, `priority`, `branch_name`, `url`, `assignee_id`, `labels`, `blocked_by`, `native_ref`, `created_at` and `updated_at`. A blocker holds an ID, identifier and state. Store only public task metadata in `native_ref` because templates can read it. The file adapter is read-only and credential-free.

### GitHub Issues and Projects

Use `kind: github` for [repository issues](https://docs.github.com/en/rest/issues/issues#list-repository-issues) or `kind: github_project` for [project items](https://docs.github.com/en/graphql/reference/projects). The host reads GitHub through REST and GraphQL. Each request has a 30-second timeout. Workflow and hook credentials are separate, so configure Git with its own access for private clones.

| Provider field | Value |
| --- | --- |
| `repo` | `owner/repo` or `$NAME`. Required for repository issues. Optional for Projects to restrict the board to one repository. |
| `project_id` | Required for Projects. Use the GraphQL node ID, such as `PVT_...`, or `$NAME`. |
| `status_field` | Single-select project field, defaults to `Status`. Set active and terminal states to its option names. Include `Closed` for closed issues. |
| `token` | Defaults to `GITHUB_TOKEN`, then `GH_TOKEN`. A custom `$NAME` takes precedence. |
| `api_url` | Defaults to `https://api.github.com`. Accepts an HTTPS API root, an enterprise `/api/v3` URL, or loopback HTTP for fixtures. |
| `assignee` | Optional login or `$NAME`. Any matching assignee qualifies. |
| `watch_pull_requests` | Boolean, defaults to false. The example workflows opt into review routing. |

Repository reads use pages of 100 and up to five simultaneous ID refreshes. Issue 42 uses the ID `42` and identifier `GH-42`. A 404 on a single issue releases the claim. Pull request records stay outside the issue queue.

Project reads use cursor pages and ID batches of 50. Each task uses the project item ID. A single-repository board uses `GH-42`, while a board spanning repositories uses identifiers like `owner/repo#42`. The adapter selects current issue items, reads up to 100 labels and assignees, and checks project membership on refresh. A closed issue takes precedence over its column. Archived items, drafts and pull requests stay outside the queue.

### Pull request review

With `watch_pull_requests: true`, Symphony reads [open pull requests linked to each eligible issue](https://docs.github.com/en/graphql/reference/issues) in batches of 25 issues. A task with one linked pull request in its repository can run when the review requests changes or the current head reports a failed check. Drafts, pending reviews, clean checks, multiple links and links to another repository wait in **Review**. Removing the link returns the task to ordinary scheduling. A confirmed terminal state triggers workspace cleanup.

The dashboard and JSON API expose the review decision, aggregate check state, branch, commit and link for a single matching pull request. Templates can use `issue.native_ref.repo`, `number`, `node_id`, `project_id`, `project_item_id` and `pull_request` under `issue.native_ref`. The example workflows ask the worker to verify the checkout before editing. The operator owns publishing, feedback and merging.

### Linear

Use `kind: linear`. The provider accepts these fields. The first four also work directly under `tracker` for older workflows. Nested values take precedence.

| Provider field | Value |
| --- | --- |
| `project_slug` | Required project slug ID or `$NAME` |
| `api_key` | Secret, defaults to `LINEAR_API_KEY`. Use a host-side `$NAME` reference. An empty reference is a missing secret. |
| `endpoint` | Defaults to `https://api.linear.app/graphql`. Supports `$NAME`, HTTPS, and loopback HTTP for fixtures. |
| `assignee` | Defaults to `LINEAR_ASSIGNEE` when set. Use an ID, `me` for the current viewer, or `$NAME`. Omit both values to accept all assignees. |
| `enable_graphql_tool` | Boolean, defaults to false. Set true to make authenticated queries and mutations available to the worker. |

Project and state filters use Linear's native names. Reads use 50 tasks per cursor page and up to 50 IDs per refresh. Each request has a 30-second timeout. The first 50 labels and inverse relations supply labels and blocker metadata. Todo tasks wait for terminal blockers and complete relation data. The assignee rule applies in every state. Linear's task ID becomes `id`, the ticket key becomes `identifier`, and `native_ref` is null. Active candidates include tasks whose routing flag is false so the scheduler can apply its own rules.

When enabled, `linear_graphql` accepts an object with a nonblank `query` string and optional `variables` object. The host sends the operation once using the session's original endpoint and credential. The token's full permissions apply, including writes across accessible projects. Use a narrowly scoped test account and idempotent mutations. The result contains a success flag and a JSON text item with `data` or a concise `error`. For a provider error or a method outside the tool’s API, use the failure result to decide whether the workflow should retry.

## Scheduling and recovery

A poll reconciles active runs, then orders eligible candidates and rechecks their IDs before launch. Each ID has a single running or queued claim. The scheduler reserves the directory through process shutdown and final hooks. A missing, inactive or unroutable task releases its claim and retains its files. A failed refresh keeps current work alive. A terminal task triggers cleanup during the startup sweep, active reconciliation or retry refresh.

A clean session exit queues a continuation check after one second. Failures use 10 seconds, 20 seconds, 40 seconds and so on up to the configured cap. Retry checks read the specific ID and reapply state, labels, dispatchability and capacity. The scheduler holds an exclusive Linux `flock` on `.symphony+lock` in the workspace root from the first poll through teardown. A running hook or app server inherits the lock so it can finish safely after a scheduler crash. Use a dedicated root on a local filesystem for each service. A second service using that root reports `workspace_busy` before cleanup or dispatch.

Each tracker scope has an owner-only `.symphony+<scope digest>.json` file. Atomic replacement records the task ID and identifier, attempt, status and timestamp. A restart restores retry deadlines and paused work. An interrupted run starts a fresh attempt after an ID refresh, using the existing workspace. Make external actions idempotent so a repeated attempt can pick up safely. Metrics, prompts and recent session events stay in memory.

A request for input or elicitation pauses the task and frees its slot after teardown. The dashboard shows the question during the current service lifetime. Add the answer to task context or the workspace, then choose **Resume task** or run `symphony --resume LOCAL-1 --port 4000`. Resuming checks eligibility and capacity and starts a fresh attempt with the configured permissions. Terminal tasks release their reservations and trigger cleanup.

## Trust and workspaces

Use a dedicated OS account, a private workspace root for each project and trusted workflow files. Shell commands and hooks run with host privileges. Treat incoming task text and repository contents as external input. The host strips common Linear, GitHub and GitLab authentication variables and custom credential variable names seen during this process from hooks and worker launches. Keep credentials in host-side secret references and keep the child environment minimal.

Workspace names retain ASCII letters, digits, periods, underscores and hyphens. Each replaced character becomes an underscore and triggers an 80-bit suffix derived from the original identifier. Paths must be canonical direct child directories. Files, dot traversal and symlinks fail validation. A fresh directory uses owner-only permissions.

| Hook | When it runs | Outcome |
| --- | --- | --- |
| `after_create` | First creation | A failure rolls back the new directory so setup can retry. |
| `before_run` | Each attempt | A failure ends the attempt and preserves existing work. |
| `after_run` | After an attempt, including timeout or cancellation | A failure produces a warning. |
| `before_remove` | Before removing an existing terminal directory | A failure produces a warning and cleanup proceeds. |

## Status and errors

Structured key-value logs go to stderr. They identify the task, session, outcome and concise error category. The optional loopback server exposes the dashboard at `/`, a snapshot at `GET /api/v1/state`, per-task events at `GET /api/v1/<encoded identifier>` and immediate polling through `POST /api/v1/refresh`. The snapshot includes `running`, `retrying`, `blocked` and `reviewing` arrays with matching counts. Use `POST /api/v1/<encoded identifier>/resume` to start a fresh attempt for a blocked task. Refresh and successful resumes return 202. For 404, check the task ID and confirm that the task is blocked if you are resuming it. An inactive task or busy slot returns 409. For 405, use the method listed for the endpoint. A failed eligibility check or scheduler outage returns 503. Treat access to the local machine as access to this unauthenticated status surface.

Aggregate token counters use changes in cumulative thread totals. Runtime adds elapsed time across simultaneous and finished attempts. The service keeps up to 24 events per task and the latest attempt for 100 finished tasks. The summary shows the 15 most recent tasks.

Public `SymphonyError` instances provide a stable `category` and a readable `message`.

| Category | Meaning |
| --- | --- |
| `missing_workflow_file`, `workflow_parse_error`, `workflow_front_matter_not_a_map` | Check the path, YAML syntax and header mapping. |
| `invalid_config`, `unsupported_tracker_kind`, `invalid_tracker_config` | Check the named field, local path, tracker choice, project, endpoint or assignee. |
| `missing_tracker_secret`, `tracker_auth` | Supply a valid host credential with project access. |
| `tracker_request`, `tracker_status`, `tracker_rate_limited` | File or transport failure, unexpected HTTP status, or provider rate limit. |
| `tracker_response`, `tracker_pagination` | Check the provider payload, required fields and cursor sequence. |
| `template_parse_error`, `template_render_error` | Check Liquid syntax, fields and filter names. |
| `workspace_busy`, `workspace_lock_failed` | Check for another service or a surviving process, then verify flock support. |
| `recovery_invalid`, `recovery_write_failed` | Check the recovery file, permissions and free disk space. Preserve a copy and restore a valid file before restarting. |
| `invalid_workspace_cwd`, `hook_failed`, `hook_timeout` | Check directory ownership, setup scripts and hook duration. |
| `response_timeout`, `turn_timeout`, `port_exit`, `response_error` | Inspect app-server startup, transport and policies. |
| `turn_failed`, `turn_cancelled`, `turn_input_required` | Review task context, execution permissions and handoff instructions. |
