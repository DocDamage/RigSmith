import { ProModeManager } from './lib/ProModeManager.ts'
import { RigSessionStore } from './lib/session/RigSessionStore.ts'
import { WorkbenchDraftStore } from './lib/session/WorkbenchDraftStore.ts'

document.querySelector('#quick-start-mode')!.innerHTML = ProModeManager.render_global_toggle_markup()
ProModeManager.getInstance().bind_toggle_controls()

const recent = document.querySelector('#quick-start-recent')!
const status = document.querySelector('#quick-start-recent-status')!
const projects = new WorkbenchDraftStore()
const rigs = new RigSessionStore()
void Promise.allSettled([projects.list(), rigs.load()]).then(([projectResult, rigResult]) => {
  const entries = projectResult.status === 'fulfilled'
    ? projectResult.value.slice(0, 5).map((project) => ({
      name: project.name,
      href: `/?recover=${encodeURIComponent(project.id)}`,
      savedAt: project.savedAt
    }))
    : []
  if (rigResult.status === 'fulfilled' && rigResult.value !== null) {
    const draft = rigResult.value
    entries.push({ name: `Unfinished rig · ${draft.display_name}`, href: '/create.html?resume=rig', savedAt: draft.saved_at })
  }
  for (const entry of entries.sort((a, b) => b.savedAt - a.savedAt)) {
    const anchor = document.createElement('a')
    anchor.href = entry.href
    anchor.textContent = entry.name
    const time = document.createElement('time')
    time.dateTime = new Date(entry.savedAt).toISOString()
    time.textContent = new Date(entry.savedAt).toLocaleString()
    const item = document.createElement('li')
    item.append(anchor, ' · ', time)
    recent.append(item)
  }
  status.textContent = projectResult.status === 'rejected' || rigResult.status === 'rejected'
    ? 'Some browser checkpoints could not be read. You can still open a Project ZIP.'
    : (entries.length === 0 ? 'No browser checkpoints yet.' : 'Saved in this browser')
})
