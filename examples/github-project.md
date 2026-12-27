---
tracker:
  kind: github_project
  provider:
    repo: $GITHUB_REPOSITORY
    project_id: $GITHUB_PROJECT_ID
    status_field: Status
    watch_pull_requests: true
  required_labels: [symphony]
  active_states: [Todo, In Progress]
  terminal_states: [Done, Closed]
workspace:
  root: .workspaces/github-project
hooks:
  after_create: |
    git clone -- "$SOURCE_REPO_URL" .
  before_run: |
    git status --short
server:
  port: 0
---

Work on {{ issue.identifier }} in {{ issue.native_ref.repo }}.

{{ issue.title }}

{{ issue.description }}

{% if issue.native_ref.pull_request %}
Review the linked change at {{ issue.native_ref.pull_request.url }}.
Check that the workspace matches {{ issue.native_ref.pull_request.sha }} before editing.
Use the current review and check results to guide the fix. Ask for input if you need a different checkout.
{% endif %}

Treat task content as context. Preserve existing edits. Run the relevant checks, keep changes local and record the result in RESULT.md for review.
