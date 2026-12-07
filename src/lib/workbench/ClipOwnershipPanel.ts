import { type WorkbenchSession } from './WorkbenchSession.ts'

/**
 * Card above the workspaces that lists host-library clips without an owning character and lets the
 * user assign each one. Exports stay blocked while any clip is unassigned.
 */
export class ClipOwnershipPanel {
  private readonly session: WorkbenchSession

  constructor (session: WorkbenchSession) {
    this.session = session
  }

  public render (card: HTMLElement): void {
    const unassigned = this.session.get_unassigned_clips()
    const pending = unassigned.filter((clip) => clip.reason !== 'owner-unloaded')
    card.hidden = unassigned.length === 0
    card.replaceChildren()
    if (unassigned.length === 0) return
    const busy = this.session.activeWorkerAbort !== null || this.session.exportInProgress
    const labelFor = (rigId: string): string => this.session.editors.get(rigId)?.label ?? rigId
    const assign = (clipId: string, rigId: string): void => {
      this.session.clipOwnership.bind(clipId, rigId, 'manual')
      if (rigId === this.session.editor.registry.get_rig_id()) this.session.refresh_clip_metadata()
      this.session.render()
    }

    const heading = document.createElement('strong')
    heading.textContent = 'Assign animation clips'
    const help = document.createElement('p')
    help.textContent = pending.length > 0
      ? 'These clips could belong to more than one loaded character, or to none. Choose an owner for each one. ' +
        'Exports stay blocked until every clip has one.'
      : 'These clips belong to a character that is not loaded, so they are left out. Reassign one only if it should move.'
    card.append(heading, help)

    for (const clip of unassigned) {
      const row = document.createElement('div')
      row.className = 'm2m-wb-row'
      const label = document.createElement('label')
      const reason = clip.reason === 'owner-unloaded'
        ? `owned by ${clip.ownerRigId ?? 'a character'}, which isn't loaded`
        : clip.reason === 'ambiguous'
          ? `matches ${clip.candidateRigIds.map(labelFor).join(', ')}`
          : 'matches no loaded character'
      label.textContent = `${clip.name} (${reason}) `
      const select = document.createElement('select')
      select.dataset.clipId = clip.clipId
      for (const [rigId, editor] of this.session.editors) select.append(new Option(editor.label, rigId))
      select.value = clip.candidateRigIds.includes(this.session.editor.registry.get_rig_id()) || clip.candidateRigIds.length === 0
        ? this.session.editor.registry.get_rig_id()
        : clip.candidateRigIds[0]
      label.append(select)
      const apply = document.createElement('button')
      apply.type = 'button'
      apply.className = 'm2m-wb-btn'
      apply.textContent = 'Assign'
      apply.disabled = busy
      apply.addEventListener('click', () => assign(clip.clipId, select.value))
      row.append(label, apply)
      card.append(row)
    }

    if (pending.length > 1) {
      const all = document.createElement('button')
      all.type = 'button'
      all.className = 'm2m-wb-btn'
      all.id = 'wb-assign-all-clips'
      all.textContent = `Assign all ${pending.length} to ${this.session.editor.label}`
      all.disabled = busy
      all.addEventListener('click', () => {
        const rigId = this.session.editor.registry.get_rig_id()
        for (const clip of pending) this.session.clipOwnership.bind(clip.clipId, rigId, 'manual')
        this.session.refresh_clip_metadata()
        this.session.render()
      })
      card.append(all)
    }
  }
}
