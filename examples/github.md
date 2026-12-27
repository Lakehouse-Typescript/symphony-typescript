---
tracker:
  kind: github
  provider:
    repo: $GITHUB_REPOSITORY
    watch_pull_requests: true
  required_labels: [symphony]
  active_states: [open]
  terminal_states: [closed]
workspace:
  root: .workspaces/github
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
