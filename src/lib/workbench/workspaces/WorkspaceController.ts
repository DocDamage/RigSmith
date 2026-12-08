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
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function bind_control (
  control: Element | null | undefined,
  event: 'click' | 'change',
  handler: (event: Event) => void
): void {
  if (control instanceof HTMLElement) control[`on${event}`] = handler
}

function node_key (node: Node): string | null {
  if (!(node instanceof Element)) return null
  return (node.id || node.getAttribute('data-wb-section') || node.getAttribute('data-track-id') ||
    node.getAttribute('data-layer-toggle') || (node instanceof HTMLOptionElement ? node.value : null)) ?? null
}

/** Keep live form controls mounted when work changes a nearby summary or action. */
function patch_children (parent: Node, template: Node): void {
  const remaining = Array.from(parent.childNodes)
  const matches = Array.from(template.childNodes, (next) => {
    const key = node_key(next)
    const index = remaining.findIndex((node) => node.nodeName === next.nodeName && node_key(node) === key)
    return { next, node: index < 0 ? undefined : remaining.splice(index, 1)[0] }
  })
  for (const node of remaining) parent.removeChild(node)
  let cursor = parent.firstChild
  for (const { next, node } of matches) {
    if (node === undefined) {
      parent.insertBefore(next.cloneNode(true), cursor)
      continue
    }
    if (node !== cursor) parent.insertBefore(node, cursor)
    cursor = node.nextSibling
    if (node.isEqualNode(next)) continue
    if (!(node instanceof Element) || !(next instanceof Element)) {
      node.nodeValue = next.nodeValue
      continue
    }
    const keep_attribute = (name: string): boolean =>
      (name === 'open' && node instanceof HTMLDetailsElement) ||
      (name === 'value' && node instanceof HTMLInputElement && node === document.activeElement)
    for (const { name } of Array.from(node.attributes)) {
      if (!next.hasAttribute(name) && !keep_attribute(name)) node.removeAttribute(name)
    }
    for (const { name, value } of next.attributes) {
      if (node.getAttribute(name) === value || keep_attribute(name)) continue
      node.setAttribute(name, value)
      if (name === 'value' && node instanceof HTMLInputElement && node.type !== 'file') node.value = value
    }
    patch_children(node, next)
    if (node instanceof HTMLSelectElement && next instanceof HTMLSelectElement &&
      node.value !== next.value && node !== document.activeElement && !Array.from(node.options).some((option) => option.value === node.value)) {
      node.value = next.value
    }
  }
}

export function patch_workspace (body: HTMLElement, markup: string): void {
  const template = document.createElement('template')
  template.innerHTML = markup
  patch_children(body, template.content)
}

/** The clip timeline shown at the top of every workspace. */
export function render_shared_timeline (session: WorkbenchSession): string {
  const clipId = session.get_editor_clip_id() ?? 'active_clip'
  const duration = Math.max(0.1, session.available_clips().get(clipId)?.duration ?? 1.0)
  const tracks = session.project.contactTracks.filter((t) => t.clipId === clipId)
  const actions = session.project.combatProfiles[0]?.actions ?? []

  const limbRows = tracks.map((t) => {
    const bars = t.intervals.map((iv) => {
      const left = Math.max(0, Math.min(100, (iv.startTime / duration) * 100))
      const width = Math.max(2, Math.min(100 - left, ((iv.endTime - iv.startTime) / duration) * 100))
      return `<span class="m2m-wb-interval ${iv.uncertain ? 'uncertain' : ''}" style="left:${left}%;width:${width}%"></span>`
    }).join('')
    return `<div class="m2m-wb-track ${session.selectedTrackId === t.trackId ? 'is-selected' : ''}" data-track-id="${escape_html(t.trackId)}"><span>Contact: ${escape_html(t.limbId)}</span>${bars}</div>`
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
