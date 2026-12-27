---
tracker:
  kind: file
  provider:
    path: tasks.json
workspace:
  root: .workspaces
polling:
  interval_ms: 5000
agent:
  max_concurrent_agents: 2
  max_turns: 3
server:
  port: 0
---

Work on {{ issue.identifier }} in this workspace.

{{ issue.title }}

{{ issue.description }}

{% if attempt %}This is attempt {{ attempt }}. Review the existing work first.{% endif %}
Keep the changes local. Record the result and verification steps in RESULT.md for review.
