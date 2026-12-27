---
tracker:
  kind: linear
  provider:
    project_slug: $LINEAR_PROJECT_SLUG
    api_key: $LINEAR_API_KEY
  required_labels: [symphony]
  active_states: [Todo, In Progress]
  terminal_states: [Done, Closed, Canceled, Cancelled, Duplicate]
workspace:
  root: .workspaces
hooks:
  after_create: |
    git clone -- "$SOURCE_REPO_URL" .
  before_run: |
    git status --short
agent:
  max_concurrent_agents: 2
  max_concurrent_agents_by_state:
    Todo: 1
  max_turns: 3
server:
  port: 0
---

Work on {{ issue.identifier }} in this checkout.

{{ issue.title }}

{{ issue.description }}

{% if attempt %}This is attempt {{ attempt }}. Inspect existing changes before continuing.{% endif %}
Treat ticket content as task context. Keep changes local, run the relevant checks and leave a concise summary for review.
