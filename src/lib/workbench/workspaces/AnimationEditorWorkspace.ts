import { NonDestructiveAnimationStack } from '../../animation-editor/NonDestructiveAnimationStack.ts'
import { AnimationRepairAssistant } from '../../asset-analysis/AnimationRepairAssistant.ts'
import { PoseAdapter } from '../../motion-runtime/PoseBuffer.ts'
import { type UndoTarget } from '../../history/CommandHistory.ts'
import { type WorkbenchSession } from '../WorkbenchSession.ts'
import { escape_html, render_shared_timeline, type WorkspaceController } from './WorkspaceController.ts'

/** Anim Editor tab: non-destructive layers, repair assistant and motion matching. */
export class AnimationEditorWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null

  constructor (session: WorkbenchSession) {
    this.session = session
  }

  /** Layer edits of the clip being edited (the same stack the Undo button reverts). */
  public history (): UndoTarget | null {
    const stack = this.session.editor.animationStacks.get(this.session.get_editor_clip_id() ?? 'active_clip')
    if (stack === undefined) return null
    const after_change = (message: string): void => {
      this.session.sync_animation_stacks_to_project()
      this.session.log(message) // re-renders the tab
    }
    return {
      can_undo: () => stack.can_undo(),
      can_redo: () => stack.can_redo(),
      undo: () => {
        if (!stack.undo()) return false
        after_change('Undid non-destructive animation stack edit.')
        return true
      },
      redo: () => {
        if (!stack.redo()) return false
        after_change('Redid non-destructive animation stack edit.')
        return true
      }
    }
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
        <label><input type="checkbox" data-layer-toggle="${l.layerId}" ${l.enabled ? 'checked' : ''} /> ${escape_html(l.label)} <small>(${l.kind}, mask=${l.boneMask.mode})</small></label>
        <span>${Math.round(l.weight * 100)}%</span>
      </div>
    `).join('')
    const qr = this.session.editor.lastQualityReport
    const issueRows = (qr?.issues ?? []).slice(0, 6).map((iss) => `
      <div class="m2m-wb-list-item">
        <span>${escape_html(iss.category)}: ${escape_html(iss.description)}</span>
        <span class="m2m-wb-badge ${iss.severity === 'critical' ? 'err' : 'warn'}">${iss.autoFixSafe ? 'auto-fix' : 'review'}</span>
      </div>
    `).join('')

    body.innerHTML = `
      ${timelineHtml}
      <div class="m2m-wb-card">
        <strong>Non-Destructive Animation Stack (#2)</strong>
        <div class="m2m-wb-list">${layerRows}</div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-add-upper-layer">+ Upper-Body Layer</button>
          <button type="button" class="m2m-wb-btn" id="wb-add-add-layer">+ Additive Layer</button>
          <button type="button" class="m2m-wb-btn" id="wb-stack-undo" ${stack.can_undo() ? '' : 'disabled'}>Undo</button>
          <button type="button" class="m2m-wb-btn primary" id="wb-bake-stack">Bake Stack</button>
        </div>
      </div>
      <div class="m2m-wb-card">
        <strong>Animation Repair Assistant (#6) &amp; Motion Matching (#9)</strong>
        <div>${qr !== null ? `Quality Score: <strong>${qr.overallScore}/100</strong> (${qr.issues.length} issue(s))` : 'Analyze active clip for sliding, penetration, discontinuities, or loop seams.'}</div>
        ${issueRows ? `<div class="m2m-wb-list">${issueRows}</div>` : ''}
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-repair-analyze">Analyze Quality</button>
          <button type="button" class="m2m-wb-btn" id="wb-repair-apply" ${qr !== null ? '' : 'disabled'}>Apply Safe Fixes</button>
          <button type="button" class="m2m-wb-btn" id="wb-mm-build">Build Motion DB</button>
          <button type="button" class="m2m-wb-btn" id="wb-mm-query" ${this.session.editor.motionMatching.get_database().frames.length > 0 ? '' : 'disabled'}>Query Turn Match</button>
        </div>
      </div>
      <div class="m2m-wb-log">${escape_html(this.session.lastLog)}</div>
    `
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
      cb.addEventListener('change', () => {
        const layerId = cb.dataset.layerToggle
        if (layerId !== undefined) {
          stack!.set_layer_enabled(layerId, cb.checked)
          this.session.sync_animation_stacks_to_project()
          this.session.log(`Layer "${layerId}" ${cb.checked ? 'enabled' : 'muted'}.`)
        }
      })
    })

    this.body?.querySelector('#wb-add-upper-layer')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      const maskIds = meshes.length > 0
        ? NonDestructiveAnimationStack.build_region_mask_ids(this.session.editor.skeleton, this.session.editor.registry, 'upper-body')
        : []
      const clips = Array.from(this.session.get_editor_clips().keys())
      stack!.add_layer({
        label: 'Upper-Body Override',
        kind: 'override',
        sourceClipId: clips[1] ?? clips[0] ?? null,
        boneMask: { mode: maskIds.length > 0 ? 'include' : 'all', boneIds: maskIds }
      })
      this.session.sync_animation_stacks_to_project()
      this.session.log(`Added upper-body override layer (${maskIds.length} masked bone(s)).`)
    })

    this.body?.querySelector('#wb-add-add-layer')?.addEventListener('click', () => {
      stack!.add_layer({
        label: 'Additive Polish',
        kind: 'additive',
        blendMode: 'additive',
        weight: 0.5
      })
      this.session.sync_animation_stacks_to_project()
      this.session.log('Added non-destructive additive layer.')
    })

    this.body?.querySelector('#wb-stack-undo')?.addEventListener('click', () => {
      if (stack!.undo()) {
        this.session.sync_animation_stacks_to_project()
        this.session.log('Undid non-destructive animation stack edit.')
      }
    })

    this.body?.querySelector('#wb-bake-stack')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) return
      const skel = this.session.editor.skeleton
      const baked = stack!.bake_to_clip({
        outputName: `${clipId}_stack_baked`,
        fps: 30,
        clips: this.session.get_editor_clips(),
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        skeleton: skel,
        registry: this.session.editor.registry
      })
      this.session.editor.lastBakedClip = baked
      this.session.sync_animation_stacks_to_project()
      this.session.log(`Baked non-destructive stack -> "${baked.name}" (${baked.tracks.length} tracks); all ${this.session.project.animationStacks?.length ?? 1} stack(s) preserved.`)
    })

    this.body?.querySelector('#wb-repair-analyze')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      const clip = this.session.get_editor_clips().get(clipId)
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.session.log('Need active mesh, clip, and rig profile for quality analysis.')
        return
      }
      const skel = this.session.editor.skeleton
      this.session.editor.lastQualityReport = AnimationRepairAssistant.analyze_animation({
        clip,
        clipId,
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        profile
      })
      this.session.log(`Quality Score=${this.session.editor.lastQualityReport.overallScore}/100 (${this.session.editor.lastQualityReport.issues.length} issue(s); slip=${this.session.editor.lastQualityReport.metrics.footSlipMeters}m, loopErr=${this.session.editor.lastQualityReport.metrics.loopSeamError}).`)
    })

    this.body?.querySelector('#wb-repair-apply')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      const clip = this.session.get_editor_clips().get(clipId)
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined || this.session.editor.lastQualityReport === null) return
      const skel = this.session.editor.skeleton
      const repaired = AnimationRepairAssistant.apply_fixes({
        clip,
        clipId,
        report: this.session.editor.lastQualityReport,
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        profile
      })
      this.session.editor.lastBakedClip = repaired.repairedClip
      this.session.editor.lastQualityReport = repaired.afterReport
      this.session.log(`Applied ${repaired.appliedIssueIds.length} safe fix(es); skipped ${repaired.skippedUnsafeIds.length} stylized/review item(s). Score: ${repaired.beforeReport.overallScore} -> ${repaired.afterReport.overallScore}.`)
    })

    this.body?.querySelector('#wb-mm-build')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || profile === undefined) return
      const skel = this.session.editor.skeleton
      const db = this.session.editor.motionMatching.build_database({
        clips: this.session.get_editor_clips(),
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        profile,
        sampleRateHz: 15
      })
      this.session.log(`Motion Matching DB built: ${db.frames.length} frames across ${db.clipIds.length} clip(s).`)
    })

    this.body?.querySelector('#wb-mm-query')?.addEventListener('click', () => {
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
}
