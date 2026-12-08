import { type AnimationClip } from 'three'
import { simplify_animation_curves } from '../../animation-editor/AnimationCurveSimplifier.ts'
import { NonDestructiveAnimationStack } from '../../animation-editor/NonDestructiveAnimationStack.ts'
import { AnimationRepairAssistant, type AnimationQualityReport, type AnimationRepairResult } from '../../asset-analysis/AnimationRepairAssistant.ts'
import { PoseAdapter } from '../../motion-runtime/PoseBuffer.ts'
import { CommandHistory } from '../../history/CommandHistory.ts'
import { render_proposal_review } from '../ProposalReview.ts'
import { type RigEditorContext, type WorkbenchSession } from '../WorkbenchSession.ts'
import { AnimationPoseAuthoring } from './AnimationPoseAuthoring.ts'
import { bind_control, escape_html, patch_workspace, render_shared_timeline, type WorkspaceController } from './WorkspaceController.ts'

interface RepairReview {
  source: AnimationClip
  report: AnimationQualityReport
  selected: Set<string>
}

type CurveReview = ReturnType<typeof simplify_animation_curves> & { source: AnimationClip }

/** Anim Editor tab: non-destructive layers, repair assistant and motion matching. */
export class AnimationEditorWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null
  private readonly reviews = new WeakMap<RigEditorContext, Map<string, RepairReview>>()
  private readonly histories = new WeakMap<NonDestructiveAnimationStack, CommandHistory>()
  private readonly curves = new WeakMap<RigEditorContext, CurveReview>()
  private readonly poseAuthoring: AnimationPoseAuthoring

  constructor (session: WorkbenchSession) {
    this.session = session
    this.poseAuthoring = new AnimationPoseAuthoring(session)
  }

  public history (): CommandHistory | null {
    const stack = this.session.editor.animationStacks.get(this.session.get_editor_clip_id() ?? 'active_clip')
    if (stack === undefined) return null
    let history = this.histories.get(stack)
    if (history === undefined) {
      history = new CommandHistory()
      this.histories.set(stack, history)
    }
    return history
  }

  private record_layer_edit (stack: NonDestructiveAnimationStack, label: string): void {
    const apply = (action: 'undo' | 'redo'): void => {
      if (!stack[action]()) return
      this.session.sync_animation_stacks_to_project()
      this.session.log(action === 'undo' ? 'Undid animation layer edit.' : 'Redid animation layer edit.')
    }
    this.history()?.push({ label, undo: () => apply('undo'), redo: () => apply('redo') })
    this.session.sync_animation_stacks_to_project()
  }

  private get_review (clipId: string): RepairReview | undefined {
    const review = this.reviews.get(this.session.editor)?.get(clipId)
    return review?.source === this.session.available_clips().get(clipId) ? review : undefined
  }

  public render (body: HTMLElement): void {
    this.body = body
    const timelineHtml = render_shared_timeline(this.session)
    const clipId = this.session.get_editor_clip_id() ?? 'active_clip'
    let stack = this.session.editor.animationStacks.get(clipId)
    if (stack === undefined) {
      stack = new NonDestructiveAnimationStack(clipId)
      this.session.editor.animationStacks.set(clipId, stack)
    }
    const layers = stack.get_layers()
    const layerRows = layers.map((l) => `
      <div class="m2m-wb-list-item">
        <label><input type="checkbox" data-layer-toggle="${escape_html(l.layerId)}" ${l.enabled ? 'checked' : ''} /> ${escape_html(l.label)} <small>(${l.kind}, mask=${l.boneMask.mode})</small></label>
        <span>${Math.round(l.weight * 100)}%</span>
      </div>
    `).join('')
    const review = this.get_review(clipId)
    const proposal = this.curves.get(this.session.editor)
    const curveReview = proposal?.source === this.session.available_clips().get(clipId) ? proposal : undefined
    const issueRows = (review?.report.issues ?? []).filter((issue) => !issue.autoFixSafe).map((iss) => `
      <div class="m2m-wb-list-item">
        <span>${escape_html(iss.description)}</span>
        <span class="m2m-wb-badge ${iss.severity === 'critical' ? 'err' : 'warn'}">Needs review</span>
      </div>
    `).join('')

    patch_workspace(body, `
      ${timelineHtml}
      <div class="m2m-wb-card" data-wb-section="1">
        <strong>Animation layers</strong>
        <div class="m2m-wb-list">${layerRows}</div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-add-upper-layer">+ Upper-Body Layer</button>
          <button type="button" class="m2m-wb-btn" id="wb-add-add-layer">+ Additive Layer</button>
          <button type="button" class="m2m-wb-btn" id="wb-stack-undo" ${this.history()?.can_undo() === true ? '' : 'disabled'}>Undo</button>
          <button type="button" class="m2m-wb-btn primary" id="wb-bake-stack">Bake Stack</button>
        </div>
      </div>
      <div class="m2m-wb-card" data-wb-section="2">
        <strong>Animation repair</strong>
        <div>${review === undefined ? 'Check the animation for sliding, penetration, sudden jumps and rough loops.' : `${review.report.issues.length} issues found.`}</div>
        ${issueRows ? `<div class="m2m-wb-list">${issueRows}</div>` : ''}
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-repair-analyze">Check Animation Quality</button>
          <button type="button" class="m2m-wb-btn mx-pro-only" id="wb-mm-build">Index Motion Clips</button>
          <button type="button" class="m2m-wb-btn mx-pro-only" id="wb-mm-query" ${this.session.editor.motionMatching.get_database().frames.length > 0 ? '' : 'disabled title="Index Motion Clips first"'}>Find Best Turn</button>
        </div>
      </div>
      ${review === undefined ? '' : render_proposal_review(
        'wb-repair',
        `Estimated foot sliding: ${review.report.metrics.footSlipMeters.toFixed(3)} m. Applied fixes create a new animation.`,
        review.report.issues.filter((issue) => issue.autoFixSafe).map((issue) => ({ id: issue.issueId, label: issue.description })),
        review.selected)}
      <details class="m2m-wb-card mx-pro-only" data-wb-section="curves">
        <summary>Simplify animation keys</summary>
        <p>Set the allowed deviation at the original key times. Apply to create a new animation with fewer keys.</p>
        <div class="m2m-wb-row">
          <label>Position error (m) <input id="wb-curve-pos" type="number" min="0.0001" step="0.0001" value="0.002" /></label>
          <label>Rotation error (°) <input id="wb-curve-rot" type="number" min="0.01" max="45" step="0.01" value="0.5" /></label>
          <button type="button" class="m2m-wb-btn" id="wb-curve-analyze">Suggest Fewer Keys</button>
        </div>
        ${curveReview === undefined ? '' : `
          <p>${curveReview.originalKeys} → ${curveReview.simplifiedKeys} keys across ${curveReview.changedTracks} changed tracks.</p>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-curve-original">Play Original</button>
            <button type="button" class="m2m-wb-btn" id="wb-curve-preview">Play Simplified</button>
            <button type="button" class="m2m-wb-btn primary" id="wb-curve-apply" ${curveReview.changedTracks === 0 ? 'disabled' : ''}>Apply</button>
            <button type="button" class="m2m-wb-btn" id="wb-curve-discard">Discard</button>
          </div>`}
      </details>
      ${this.poseAuthoring.markup(this.session.available_clips().get(clipId)?.duration ?? 0)}
    `)
    this.bind_editor_actions()
  }

  private bind_editor_actions (): void {
    const clipId = this.session.get_editor_clip_id() ?? 'active_clip'
    let stack = this.session.editor.animationStacks.get(clipId)
    if (stack === undefined) {
      stack = new NonDestructiveAnimationStack(clipId)
      this.session.editor.animationStacks.set(clipId, stack)
    }

    this.body?.querySelectorAll<HTMLInputElement>('[data-layer-toggle]').forEach((cb) => {
      bind_control(cb, 'change', () => {
        const layerId = cb.dataset.layerToggle
        if (layerId !== undefined) {
          stack!.set_layer_enabled(layerId, cb.checked)
          this.record_layer_edit(stack!, 'Toggle layer')
          this.session.log(`Layer "${layerId}" ${cb.checked ? 'enabled' : 'muted'}.`)
        }
      })
    })

    bind_control(this.body?.querySelector('#wb-add-upper-layer'), 'click', () => {
      const meshes = this.session.editor.meshes
      const maskIds = meshes.length > 0
        ? NonDestructiveAnimationStack.build_region_mask_ids(this.session.editor.skeleton, this.session.editor.registry, 'upper-body')
        : []
      const clips = Array.from(this.session.available_clips().keys())
      stack!.add_layer({
        label: 'Upper-Body Override',
        kind: 'override',
        sourceClipId: clips[1] ?? clips[0] ?? null,
        boneMask: { mode: maskIds.length > 0 ? 'include' : 'all', boneIds: maskIds }
      })
      this.record_layer_edit(stack!, 'Add upper-body layer')
      this.session.log(`Added upper-body override layer (${maskIds.length} masked bone(s)).`)
    })

    bind_control(this.body?.querySelector('#wb-add-add-layer'), 'click', () => {
      stack!.add_layer({
        label: 'Additive Polish',
        kind: 'additive',
        blendMode: 'additive',
        weight: 0.5
      })
      this.record_layer_edit(stack!, 'Add additive layer')
      this.session.log('Added non-destructive additive layer.')
    })

    bind_control(this.body?.querySelector('#wb-stack-undo'), 'click', () => {
      this.history()?.undo()
    })

    bind_control(this.body?.querySelector('#wb-bake-stack'), 'click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) return
      const skel = this.session.editor.skeleton
      const baked = stack!.bake_to_clip({
        outputName: `${clipId}_stack_baked`,
        fps: 30,
        clips: this.session.available_clips(),
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        skeleton: skel,
        registry: this.session.editor.registry
      })
      this.session.remember_bake(baked)
      this.session.sync_animation_stacks_to_project()
      this.session.log(`Baked non-destructive stack -> "${baked.name}" (${baked.tracks.length} tracks); all ${this.session.project.animationStacks?.length ?? 1} stack(s) preserved.`)
    })

    bind_control(this.body?.querySelector('#wb-repair-analyze'), 'click', () => {
      const meshes = this.session.editor.meshes
      const clip = this.session.available_clips().get(clipId)
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.session.log('Choose an animation on a mapped character to check its quality.', 'warning',
          meshes.length === 0 ? 'open-character' : profile === undefined ? 'review-rig' : 'select-animation')
        return
      }
      const skel = this.session.editor.skeleton
      const report = AnimationRepairAssistant.analyze_animation({
        clip,
        clipId,
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        profile
      })
      const reviews = this.reviews.get(this.session.editor) ?? new Map<string, RepairReview>()
      this.reviews.set(this.session.editor, reviews)
      reviews.set(clipId, { source: clip, report, selected: new Set(report.issues.filter((issue) => issue.autoFixSafe).map((issue) => issue.issueId)) })
      this.session.log(report.issues.length === 0 ? 'No animation problems found.' : `Found ${report.issues.length} animation issue(s). Review the suggested changes.`)
    })

    const review = this.get_review(clipId)
    if (review !== undefined) this.bind_repair_review(clipId, review)
    this.bind_curve_review(clipId)
    if (this.body !== null) {
      const editStack = stack
      this.poseAuthoring.bind(this.body, editStack, (label) => {
        this.record_layer_edit(editStack, 'Pose limb')
        this.session.log(`Added “${label}”. Bake Stack to preview the animation with the new keys.`)
      })
    }

    bind_control(this.body?.querySelector('#wb-mm-build'), 'click', () => {
      const meshes = this.session.editor.meshes
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || profile === undefined) return
      const skel = this.session.editor.skeleton
      const db = this.session.editor.motionMatching.build_database({
        clips: this.session.available_clips(),
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        profile,
        sampleRateHz: 15
      })
      this.session.log(`Motion Matching DB built: ${db.frames.length} frames across ${db.clipIds.length} clip(s).`)
    })

    bind_control(this.body?.querySelector('#wb-mm-query'), 'click', () => {
      const sel = this.session.editor.motionMatching.query_best_match({
        desiredVelocity: [1.5, 0, 1.5],
        desiredTrajectory: [
          { dtSeconds: 0.2, localPosXZ: [0.3, 0.3], localYawRad: 0.35 },
          { dtSeconds: 0.4, localPosXZ: [0.7, 0.5], localYawRad: 0.7 },
          { dtSeconds: 0.6, localPosXZ: [1.2, 0.6], localYawRad: 0.9 }
        ]
      })
      this.session.log(`Best Match: "${sel.selected.frame.clipId}" @ ${sel.selected.frame.timeSeconds.toFixed(2)}s (cost=${sel.selected.totalCost}, traj=${sel.selected.trajectoryCost}).`)
    })
  }

  private bind_repair_review (clipId: string, review: RepairReview): void {
    const run = (): AnimationRepairResult | undefined => {
      const profile = this.session.project.rigProfiles[0]
      if (profile === undefined || review.selected.size === 0) return undefined
      this.session.stop_preview()
      const { skeleton, registry } = this.session.editor
      return AnimationRepairAssistant.apply_fixes({
        clip: review.source, clipId, report: review.report, selectedIssueIds: [...review.selected],
        skeleton, registry, restPose: PoseAdapter.capture_rest_pose(skeleton, registry), profile
      })
    }
    for (const checkbox of this.body?.querySelectorAll<HTMLInputElement>('[data-proposal-item]') ?? []) {
      bind_control(checkbox, 'change', () => {
        const id = checkbox.dataset.proposalItem!
        if (checkbox.checked) review.selected.add(id)
        else review.selected.delete(id)
        this.session.render()
      })
    }
    bind_control(this.body?.querySelector('#wb-repair-original'), 'click', () => {
      this.session.preview_result(review.source)
    })
    bind_control(this.body?.querySelector('#wb-repair-preview'), 'click', () => {
      const result = run()
      if (result === undefined || result.appliedIssueIds.length === 0) {
        this.session.log('This selection has no automatic repair. Review the issue details.', 'warning')
        return
      }
      this.session.preview_result(result.repairedClip)
      this.session.log(`Estimated foot sliding: ${result.beforeReport.metrics.footSlipMeters.toFixed(3)} m before, ${result.afterReport.metrics.footSlipMeters.toFixed(3)} m after.`)
    })
    bind_control(this.body?.querySelector('#wb-repair-apply'), 'click', () => {
      const result = run()
      if (result === undefined || result.appliedIssueIds.length === 0) {
        this.session.log('This selection has no automatic repair. Review the issue details.', 'warning')
        return
      }
      const editor = this.session.editor
      this.save_clip_copy(result.repairedClip, 'Apply animation repair')
      this.reviews.get(editor)?.delete(clipId)
      this.session.log(`Applied ${result.appliedIssueIds.length} fix(es) to “${result.repairedClip.name}”. Choose the repaired copy from the animation picker.`)
      this.body?.querySelector<HTMLElement>('#wb-repair-analyze')?.focus()
    })
    bind_control(this.body?.querySelector('#wb-repair-discard'), 'click', () => {
      this.session.stop_preview()
      this.reviews.get(this.session.editor)?.delete(clipId)
      this.session.render()
      this.body?.querySelector<HTMLElement>('#wb-repair-analyze')?.focus()
    })
  }

  private bind_curve_review (clipId: string): void {
    const editor = this.session.editor
    const source = this.session.available_clips().get(clipId)
    const proposal = this.curves.get(editor)
    bind_control(this.body?.querySelector('#wb-curve-analyze'), 'click', () => {
      if (source === undefined) {
        this.session.log('Select an animation before simplifying keys.', 'warning', 'select-animation')
        return
      }
      const position = this.body?.querySelector<HTMLInputElement>('#wb-curve-pos')
      const rotation = this.body?.querySelector<HTMLInputElement>('#wb-curve-rot')
      if (position?.validity.valid !== true || rotation?.validity.valid !== true ||
        !Number.isFinite(position.valueAsNumber) || !Number.isFinite(rotation.valueAsNumber)) {
        this.session.log('Enter valid position and rotation tolerances.', 'warning')
        return
      }
      this.curves.set(editor, {
        source, ...simplify_animation_curves(source, { positionMeters: position.valueAsNumber, rotationDegrees: rotation.valueAsNumber })
      })
      this.session.render()
    })
    if (proposal === undefined || proposal.source !== source) return
    bind_control(this.body?.querySelector('#wb-curve-original'), 'click', () => this.session.preview_result(proposal.source))
    bind_control(this.body?.querySelector('#wb-curve-preview'), 'click', () => this.session.preview_result(proposal.clip))
    const settle = (): void => {
      this.session.stop_preview()
      this.curves.delete(editor)
    }
    bind_control(this.body?.querySelector('#wb-curve-apply'), 'click', () => {
      settle()
      this.save_clip_copy(proposal.clip, 'Simplify animation keys')
      this.session.log(`Saved “${proposal.clip.name}” with ${proposal.simplifiedKeys} keys.`)
      this.body?.querySelector<HTMLElement>('#wb-curve-analyze')?.focus()
    })
    bind_control(this.body?.querySelector('#wb-curve-discard'), 'click', () => {
      settle()
      this.session.render()
      this.body?.querySelector<HTMLElement>('#wb-curve-analyze')?.focus()
    })
  }

  private save_clip_copy (clip: AnimationClip, label: string): void {
    const editor = this.session.editor
    const previousBake = editor.lastBakedClip
    this.session.remember_bake(clip)
    this.history()?.push({
      label,
      undo: () => {
        this.session.stop_preview()
        editor.generatedClips.delete(`bake_${clip.uuid}`)
        if (editor.lastBakedClip === clip) editor.lastBakedClip = previousBake
        this.session.log(`Removed “${clip.name}”.`)
      },
      redo: () => {
        this.session.remember_bake(clip)
        this.session.log(`Restored “${clip.name}”.`)
      }
    })
  }
}
