import { createTracker, loadWorkflow } from '../dist/index.js'
import { fileURLToPath } from 'node:url'

if (!process.env.LINEAR_PROJECT_SLUG || !process.env.LINEAR_API_KEY) {
  console.log('Skipped the live read. Set LINEAR_PROJECT_SLUG and LINEAR_API_KEY to select a test project.')
} else {
  const workflow = await loadWorkflow(fileURLToPath(new URL('../examples/WORKFLOW.md', import.meta.url)))
  const tracker = createTracker(workflow)
  const rows = await tracker.fetchIssuesByStates(workflow.tracker.activeStates)
  const ids = rows.slice(0, 5).map((i) => i.id)
  const refreshed = await tracker.fetchIssuesByIds(ids)
  console.log(
    'Linear read succeeded with ' + rows.length + ' active tasks and ' + refreshed.length + ' refreshed.',
  )
}
