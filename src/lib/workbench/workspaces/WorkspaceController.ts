import { type UndoTarget } from '../../history/CommandHistory.ts'
import { type WorkbenchSession } from '../WorkbenchSession.ts'

/**
 * One Workbench tab. Each controller renders its own markup into the panel body and wires its own
 * interactions; all of them read and edit the same {@link WorkbenchSession}.
 */
export interface WorkspaceController {
  render: (body: HTMLElement) => void
  /** The undo stack keyboard undo/redo should act on while this tab is showing, if any. */
  history?: () => UndoTarget | null
}

export function escape_html (text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** The clip timeline shown at the top of every workspace. */
export function render_shared_timeline (session: WorkbenchSession): string {
  const clipId = session.get_editor_clip_id() ?? 'active_clip'
  const duration = Math.max(0.1, session.get_editor_clips().get(clipId)?.duration ?? 1.0)
  const tracks = session.project.contactTracks.filter((t) => t.clipId === clipId)
  const actions = session.project.combatProfiles[0]?.actions ?? []

  const limbRows = tracks.map((t) => {
    const bars = t.intervals.map((iv) => {
      const left = Math.max(0, Math.min(100, (iv.startTime / duration) * 100))
      const width = Math.max(2, Math.min(100 - left, ((iv.endTime - iv.startTime) / duration) * 100))
      return `<span class="m2m-wb-interval ${iv.uncertain ? 'uncertain' : ''}" style="left:${left}%;width:${width}%"></span>`
    }).join('')
    return `<div class="m2m-wb-track ${session.selectedTrackId === t.trackId ? 'is-selected' : ''}" data-track-id="${t.trackId}"><span>Contact: ${t.limbId}</span>${bars}</div>`
  }).join('')

  const attackBars = actions.flatMap((a) => a.activeTraceWindows).map((w) => {
    const left = Math.max(0, Math.min(100, (w.startTime / duration) * 100))
    const width = Math.max(2, Math.min(100 - left, ((w.endTime - w.startTime) / duration) * 100))
    return `<span class="m2m-wb-interval attack" style="left:${left}%;width:${width}%"></span>`
  }).join('')

  return `
    <div class="m2m-wb-timeline">
      <div class="m2m-wb-track ${session.selectedTrackId === 'base' ? 'is-selected' : ''}" data-track-id="base">Base Clip (${duration.toFixed(2)}s)</div>
      ${limbRows}
      <div class="m2m-wb-track ${session.selectedTrackId === 'tail' ? 'is-selected' : ''}" data-track-id="tail">Secondary Motion (${session.editor.tailBuilder.get_chains().length} chain)</div>
      <div class="m2m-wb-track ${session.selectedTrackId === 'attack' ? 'is-selected' : ''}" data-track-id="attack"><span>Attack Windows</span>${attackBars}</div>
    </div>
  `
}
