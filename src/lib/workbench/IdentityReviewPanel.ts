import {
  type BoneDependencies, type BoneDependencyGroup, collect_bone_references,
  count_bone_dependents, describe_bone_dependencies, find_dangling_bone_references, group_bone_dependencies,
  summarize_bone_dependencies
} from '../rigging/BoneReferenceIndex.ts'
import { type BoneIdentityReview } from '../rigging/RigIdentityRegistry.ts'
import { clip_track_targets } from './ClipOwnership.ts'
import { type WorkbenchSession } from './WorkbenchSession.ts'

/**
 * Bone-identity review for the active character. While joints await a decision it replaces every
 * workspace, shows what depends on each saved identity, and re-verifies every bone reference once
 * the last decision is applied.
 */
export class IdentityReviewPanel {
  private readonly session: WorkbenchSession

  constructor (session: WorkbenchSession) {
    this.session = session
  }

  /** Shows the review in place of the active workspace; false when nothing awaits review. */
  public render (body: HTMLElement): boolean {
    const reviews = this.session.editor.registry.get_pending_reviews()
    if (reviews.length === 0) return false
    const dependencies = this.describe_candidate_dependencies(reviews)
    const section = document.createElement('section')
    section.className = 'm2m-wb-card'
    section.id = 'wb-identity-review'
    const heading = document.createElement('strong')
    heading.textContent = 'Review bone identities'
    const help = document.createElement('p')
    help.textContent = 'Choose the saved identity for each joint or explicitly keep it as a new joint. ' +
      'Each saved identity lists the animations, skin bindings, attachments and colliders that depend on it, ' +
      'which tells mirrored or near-identical joints apart.'
    section.append(heading, help)
    reviews.forEach((review, reviewIndex) => {
      const row = document.createElement('div')
      row.className = 'm2m-wb-row'
      const label = document.createElement('label')
      label.textContent = [review.bone.parent?.name, review.bone.name].filter(Boolean).join(' / ') || 'Unnamed joint'
      if (review.duplicateId !== undefined) label.append(` (duplicate ID: ${review.duplicateId})`)
      const position = review.bone.position
      label.append(` · joint ${this.session.editor.skeleton.bones.indexOf(review.bone) + 1} · (${position.toArray().map((value) => value.toFixed(3)).join(', ')})`)
      const select = document.createElement('select')
      select.append(new Option('Choose an identity', ''), new Option('Keep as a new joint', 'new'))
      select.options[0].disabled = true
      for (const candidate of review.candidates) {
        const dependents = count_bone_dependents(dependencies.get(candidate.boneId))
        const suffix = dependents === 0 ? '' : ` · ${dependents} dependent${dependents === 1 ? '' : 's'}`
        select.append(new Option(`${candidate.name} · ${candidate.boneId} · ${Math.round(candidate.confidence * 100)}%${suffix}`, candidate.boneId))
      }
      const note = document.createElement('div')
      note.className = 'm2m-wb-identity-deps'
      note.id = `wb-identity-deps-${reviewIndex}`
      note.setAttribute('aria-live', 'polite')
      select.setAttribute('aria-describedby', note.id)
      const describe = (): void => this.render_identity_dependencies(note, review, select.value, dependencies)
      select.addEventListener('change', describe)
      describe()
      label.append(select)
      const apply = document.createElement('button')
      apply.type = 'button'
      apply.className = 'm2m-wb-btn'
      apply.textContent = 'Apply'
      const status = document.createElement('span')
      status.setAttribute('role', 'status')
      apply.addEventListener('click', () => {
        if (select.value === '') return
        if (!this.session.editor.registry.reconcile(review.bone, select.value === 'new' ? null : select.value)) {
          status.textContent = 'This identity is already assigned. Choose another.'
          return
        }
        this.session.sync_editor()
        if (this.session.editor.registry.get_pending_reviews().length === 0) {
          const report = this.verify_reconciled_references()
          this.session.log(report.message, report.dangling ? 'warning' : 'completed', report.dangling ? 'review-rig' : undefined)
        } else {
          this.session.render()
        }
        const next = body.querySelector('select') ?? document.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
        next?.focus()
      })
      row.append(label, apply, status)
      section.append(row, note)
    })
    body.replaceChildren(section)
    return true
  }

  /** What depends on every saved identity offered in the pending reviews, read from the saved rig data. */
  private describe_candidate_dependencies (reviews: readonly BoneIdentityReview[]): Map<string, BoneDependencies> {
    const clips = Array.from(this.session.get_editor_clips().values(), (clip) => ({
      name: clip.name,
      targets: new Set(clip_track_targets(clip).filter((target): target is string => target !== null))
    }))
    const candidateIds = new Set(reviews.flatMap((review) => review.candidates.map((candidate) => candidate.boneId)))
    return describe_bone_dependencies(this.session.project, this.session.editor.registry.get_rig_id(), Array.from(candidateIds), clips)
  }

  private render_identity_dependencies (
    note: HTMLElement,
    review: BoneIdentityReview,
    choice: string,
    dependencies: Map<string, BoneDependencies>
  ): void {
    const name = (boneId: string): string => {
      const candidate = review.candidates.find((entry) => entry.boneId === boneId)
      return `"${candidate?.name ?? boneId}" (${boneId})`
    }
    const groups = (boneId: string, lostOnly = false): BoneDependencyGroup[] =>
      group_bone_dependencies(dependencies.get(boneId) ?? { boneId, references: [], animations: [] })
        // Skin bindings are rebuilt from the live meshes, so they follow the joint to its new identity.
        .filter((group) => !lostOnly || group.category !== 'skin')
    const list = (boneId: string, lostOnly = false): HTMLUListElement => {
      const ul = document.createElement('ul')
      for (const group of groups(boneId, lostOnly)) {
        const li = document.createElement('li')
        li.textContent = `${group.label}: ${group.items.join(', ')}`
        ul.append(li)
      }
      return ul
    }
    const text = (content: string): HTMLParagraphElement => {
      const p = document.createElement('p')
      p.textContent = content
      return p
    }
    note.replaceChildren()
    if (choice === 'new') {
      const orphaned = review.candidates.filter((candidate) => groups(candidate.boneId, true).length > 0)
      note.append(text('Kept as a new joint, it gets a fresh identity that nothing in the project refers to yet.'))
      if (orphaned.length === 0) {
        note.append(text('No saved records depend on its candidate identities, so nothing stops resolving.'))
        return
      }
      note.dataset.consequence = 'orphans'
      note.append(text('Unless another joint takes these saved identities, what depends on them will no longer resolve:'))
      for (const candidate of orphaned) {
        note.append(text(name(candidate.boneId)), list(candidate.boneId, true))
      }
      return
    }
    delete note.dataset.consequence
    if (choice !== '') {
      if (count_bone_dependents(dependencies.get(choice)) === 0) {
        note.append(text(`Nothing in the project depends on ${name(choice)} yet.`))
      } else {
        note.append(text(`Linking to ${name(choice)} keeps:`), list(choice))
      }
      return
    }
    if (review.candidates.length === 0) {
      note.append(text('No saved identity matches this joint.'))
      return
    }
    const ul = document.createElement('ul')
    for (const candidate of review.candidates) {
      const li = document.createElement('li')
      const deps = dependencies.get(candidate.boneId)
      li.textContent = `${name(candidate.boneId)}: ${deps === undefined ? 'nothing depends on it' : summarize_bone_dependencies(deps)}`
      ul.append(li)
    }
    note.append(text('What depends on each saved identity:'), ul)
  }

  /**
   * Re-checks every persistent bone reference of the active rig against its reconciled identities,
   * so a saved identity left unclaimed by the review is reported instead of silently dangling.
   */
  private verify_reconciled_references (): { message: string, dangling: boolean } {
    const rigId = this.session.editor.registry.get_rig_id()
    const checked = collect_bone_references(this.session.project).filter((ref) => ref.rigId === rigId && ref.bookkeeping !== true)
    const dangling = find_dangling_bone_references(this.session.project, rigId)
    if (dangling.length === 0) {
      return {
        message: `Bone identities reconciled for ${this.session.editor.label || rigId}. Re-verified ${checked.length} bone reference(s): all resolve.`,
        dangling: false
      }
    }
    const message = `Bone identities reconciled for ${this.session.editor.label || rigId}, but ${dangling.length} bone reference(s) ` +
      `no longer resolve: ${dangling.slice(0, 4).map((ref) => `${ref.label} → ${ref.boneId}`).join('; ')}` +
      `${dangling.length > 4 ? '; …' : ''}. Review the affected joints in Rig & Creatures.`
    console.warn(message)
    return { message, dangling: true }
  }
}
