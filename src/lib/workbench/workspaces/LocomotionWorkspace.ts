import { type AnimationClip } from 'three'
import { AnimationBaker } from '../../animation-bake/AnimationBaker.ts'
import { ContactAnalyzer } from '../../asset-analysis/ContactAnalyzer.ts'
import { AutomationWorkerClient, WorkerExecutionError } from '../../automation/AutomationWorkerClient.ts'
import { type WorkerContactAnalysisOutput } from '../../automation/WorkerKernels.ts'
import { CommandHistory, snapshot_command } from '../../history/CommandHistory.ts'
import { GAIT_PRESETS, LocomotionSystem, type QuadrupedGaitPreset } from '../../locomotion/LocomotionSystem.ts'
import { PoseAdapter } from '../../motion-runtime/PoseBuffer.ts'
import { create_default_test_obstacles } from '../../playtest/PlaytestRunner.ts'
import { type ContactTrack } from '../../project/ProjectSchema.ts'
import { render_proposal_review } from '../ProposalReview.ts'
import { type RigEditorContext, type WorkbenchSession } from '../WorkbenchSession.ts'
import { bind_control, escape_html, patch_workspace, render_shared_timeline, type WorkspaceController } from './WorkspaceController.ts'

interface ContactReview {
  source: AnimationClip
  output: WorkerContactAnalysisOutput
  selected: Set<string>
}

/** Locomotion tab: contact detection, foot IK, baking and gait calibration. */
export class LocomotionWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null
  private readonly reviews = new WeakMap<RigEditorContext, Map<string, ContactReview>>()
  private readonly histories = new WeakMap<RigEditorContext, CommandHistory>()

  constructor (session: WorkbenchSession) {
    this.session = session
  }

  public history (): CommandHistory {
    const editor = this.session.editor
    let history = this.histories.get(editor)
    if (history === undefined) {
      history = new CommandHistory()
      this.histories.set(editor, history)
    }
    return history
  }

  private get_review (clipId: string): ContactReview | undefined {
    const review = this.reviews.get(this.session.editor)?.get(clipId)
    return review?.source === this.session.available_clips().get(clipId) ? review : undefined
  }

  public render (body: HTMLElement): void {
    this.body = body
    const timelineHtml = render_shared_timeline(this.session)
    const clipId = this.session.get_editor_clip_id() ?? 'active_clip'
    const tracks = this.session.project.contactTracks.filter((t) => t.clipId === clipId)
    const duration = this.session.available_clips().get(clipId)?.duration ?? 0
    const review = this.get_review(clipId)
    const hasBake = this.session.editor.lastBakedClip !== null
    const workerBusy = this.session.activeWorkerAbort !== null
    const gaitOptions = (Object.keys(GAIT_PRESETS) as QuadrupedGaitPreset[]).map((g) =>
      `<option value="${g}" ${g === this.session.editor.selectedGaitPreset ? 'selected' : ''}>${g}</option>`
    ).join('')

    patch_workspace(body, `
      ${timelineHtml}
      <div class="m2m-wb-card" data-wb-section="1">
        <strong>Foot placement</strong>
        <div>Active Clip: <code>${escape_html(clipId)}</code> | Tracks: <strong>${tracks.length}</strong></div>
        <div class="m2m-wb-row">
          <label><input type="checkbox" id="wb-toggle-grounding" ${this.session.runtime.enableGrounding ? 'checked' : ''} /> Grounding + Leg IK</label>
          <label><input type="checkbox" id="wb-toggle-dynamics" ${this.session.runtime.enableSecondaryMotion ? 'checked' : ''} /> Tail Dynamics</label>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-detect-contacts" ${workerBusy ? 'disabled' : ''}>Find Foot Plants</button>
          <button type="button" class="m2m-wb-btn" id="wb-cancel-worker" ${workerBusy ? '' : 'disabled'}>Cancel Job</button>
          ${this.session.editor.pendingWorkerFallback === 'contacts' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-contacts">Retry in this tab</button>' : ''}
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-bake-clip">Bake Grounded Clip</button>
          <button type="button" class="m2m-wb-btn" id="wb-download-baked-glb" ${hasBake ? '' : 'disabled'}>Download Baked GLB</button>
          <button type="button" class="m2m-wb-btn" id="wb-download-baked-fbx" ${hasBake ? '' : 'disabled'}>Download Baked FBX</button>
        </div>
      </div>
      ${tracks.some((track) => track.intervals.length > 0) ? `
        <details class="m2m-wb-card mx-pro-only" data-wb-section="contact-intervals">
          <summary>Edit planted-foot intervals</summary>
          ${tracks.map((track) => track.intervals.map((interval, index) => `
            <div data-wb-section="${escape_html(`${track.trackId}:${interval.intervalId}`)}">
              <strong>${escape_html(track.limbId)} · ${interval.startTime.toFixed(2)}–${interval.endTime.toFixed(2)} s</strong>
              <label>Start <input type="range" data-contact-track="${escape_html(track.trackId)}"
                data-contact-interval="${index}" data-contact-edge="startTime" step="0.001"
                min="${track.intervals[index - 1]?.endTime ?? 0}" max="${Math.max(interval.startTime, interval.endTime - 0.001)}" value="${interval.startTime}" /></label>
              <label>End <input type="range" data-contact-track="${escape_html(track.trackId)}"
                data-contact-interval="${index}" data-contact-edge="endTime" step="0.001"
                min="${Math.min(interval.endTime, interval.startTime + 0.001)}" max="${track.intervals[index + 1]?.startTime ?? duration}" value="${interval.endTime}" /></label>
            </div>`).join('')).join('')}
        </details>` : ''}
      ${review === undefined ? '' : render_proposal_review(
        'wb-foot-review',
        `Review the proposed planted-foot intervals. Estimated sliding before grounding: ${review.output.beforeSlipMeters.toFixed(3)} m.`,
        review.output.tracks.map((track) => {
          const limb = this.session.project.rigProfiles[0]?.supportLimbs.find((entry) => entry.limbId === track.limbId)
          return {
            id: track.limbId,
            label: `${limb?.label ?? track.limbId}: ${track.intervals.map((interval) =>
              `${interval.startTime.toFixed(2)}–${interval.endTime.toFixed(2)} s`).join(', ') || 'No plants found'}`,
            needsReview: track.intervals.some((interval) => interval.uncertain)
          }
        }), review.selected)}
      <div class="m2m-wb-card" data-wb-section="2">
        <strong>Walking and running</strong>
        <div class="m2m-wb-row">
          <label>Gait <select id="wb-gait-preset" class="m2m-wb-btn">${gaitOptions}</select></label>
          <label>Target Speed (m/s) <input id="wb-cal-speed" type="number" min="0.2" max="12" step="0.1" value="${this.session.editor.calibrationTargetSpeedMps}" style="width:54px" /></label>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-calibrate-loco">Auto-Calibrate Movement</button>
          <button type="button" class="m2m-wb-btn" id="wb-apply-gait">Apply Gait Sequence</button>
        </div>
        ${this.session.editor.lastCalibration !== null ? `<div><small>${escape_html(this.session.editor.lastCalibration.summary)}</small></div>` : ''}
      </div>
    `)
    this.bind_contacts_actions()
  }

  private bind_contacts_actions (): void {
    for (const range of this.body?.querySelectorAll<HTMLInputElement>('[data-contact-edge]') ?? []) {
      bind_control(range, 'change', () => {
        const track = this.session.project.contactTracks.find((track) => track.trackId === range.dataset.contactTrack)
        const index = Number(range.dataset.contactInterval)
        const interval = track?.intervals[index]
        if (track === undefined || interval === undefined || !Number.isFinite(range.valueAsNumber)) return
        const edge = range.dataset.contactEdge === 'startTime' ? 'startTime' : 'endTime'
        if (interval[edge] === range.valueAsNumber) return
        const edited = { ...interval, [edge]: range.valueAsNumber, source: 'manual' as const, confidence: 1, locked: true, uncertain: false }
        const replacement = {
          ...track,
          intervals: track.intervals.map((entry, i) => i === index ? edited : entry),
          manualOverrides: [
            ...track.manualOverrides,
            { overrideId: crypto.randomUUID(), limbId: track.limbId, startTime: interval.startTime, endTime: interval.endTime, state: 'airborne' as const },
            { overrideId: crypto.randomUUID(), limbId: track.limbId, startTime: edited.startTime, endTime: edited.endTime, state: 'planted' as const }
          ]
        }
        const restore = (state: ContactTrack): void => {
          this.session.project.contactTracks = this.session.project.contactTracks.map((entry) =>
            entry.trackId === track.trackId ? state : entry)
          this.reviews.get(this.session.editor)?.delete(track.clipId)
          this.session.render()
        }
        restore(replacement)
        this.history().push(snapshot_command('Edit planted-foot interval', track, replacement, restore))
        this.session.log('Updated the planted-foot interval. Bake again to update the animation.')
      })
    }
    bind_control(this.body?.querySelector<HTMLInputElement>('#wb-toggle-grounding'), 'change', (e) => {
      this.session.runtime.enableGrounding = (e.target as HTMLInputElement).checked
    })
    bind_control(this.body?.querySelector<HTMLInputElement>('#wb-toggle-dynamics'), 'change', (e) => {
      this.session.runtime.enableSecondaryMotion = (e.target as HTMLInputElement).checked
    })

    bind_control(this.body?.querySelector('#wb-cancel-worker'), 'click', () => {
      this.session.cancel_job()
    })

    const runContactJob = (allowMainThreadFallback: boolean): void => {
      const meshes = this.session.editor.meshes
      const clipId = this.session.get_editor_clip_id()
      const clip = clipId !== null ? this.session.available_clips().get(clipId) : undefined
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.session.log('Find Foot Plants needs a mapped rig and an animation.', 'warning',
          meshes.length === 0 ? 'open-character' : profile === undefined ? 'review-rig' : 'select-animation')
        return
      }
      const skel = this.session.editor.skeleton
      const restPose = PoseAdapter.capture_rest_pose(skel, this.session.editor.registry)
      const workerInput = ContactAnalyzer.build_worker_input({
        clip,
        clipId: clipId!,
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose,
        profile,
        existingTracks: this.session.project.contactTracks
      })

      const ac = this.session.begin_job('Finding foot plants')
      if (ac === null) return
      this.session.editor.pendingWorkerFallback = null

      void AutomationWorkerClient.analyze_contacts(workerInput, { signal: ac.signal, allowMainThreadFallback })
        .then((out) => {
          if (!this.session.finish_job(ac)) return
          this.session.editor.pendingWorkerFallback = null
          const reviews = this.reviews.get(this.session.editor) ?? new Map<string, ContactReview>()
          this.reviews.set(this.session.editor, reviews)
          reviews.set(out.clipId, {
            source: clip,
            output: out,
            selected: new Set(out.tracks.filter((track) => track.intervals.length > 0 &&
              !track.intervals.some((interval) => interval.uncertain)).map((track) => track.limbId))
          })
          this.session.log(`Found ${out.tracks.reduce((sum, track) => sum + track.intervals.length, 0)} planted-foot intervals. Review the proposal before applying.`,
            out.warnings.length > 0 ? 'warning' : 'completed')
        })
        .catch((err) => {
          if (!this.session.finish_job(ac)) return
          if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
            this.session.editor.pendingWorkerFallback = 'contacts'
            this.session.log(`Background task failed (${err.message}). Choose Retry in this tab to try again.`, 'error', 'retry-contacts')
            return
          }
          this.session.log(err instanceof Error ? err.message : String(err), 'error')
        })
    }

    bind_control(this.body?.querySelector('#wb-detect-contacts'), 'click', () => {
      runContactJob(false)
    })
    bind_control(this.body?.querySelector('#wb-fallback-contacts'), 'click', () => {
      runContactJob(true)
    })

    const clipId = this.session.get_editor_clip_id()
    const review = clipId === null ? undefined : this.get_review(clipId)
    if (review !== undefined && clipId !== null) this.bind_review(clipId, review)

    bind_control(this.body?.querySelector('#wb-bake-clip'), 'click', () => {
      const meshes = this.session.editor.meshes
      const clipId = this.session.get_editor_clip_id()
      const clip = clipId !== null ? this.session.available_clips().get(clipId) : undefined
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.session.log('Cannot bake without active mesh, clip, and rig profile.')
        return
      }
      const result = this.bake_contacts(clip, clipId!, this.session.project.contactTracks.filter((t) => t.clipId === clipId))
      this.session.remember_bake(result.bakedClip)
      this.session.project.bakes.push(result.record)
      this.session.log(`Baked "${result.bakedClip.name}" (${result.bakedClip.tracks.length} tracks, endpointErr=${result.record.endpointErrorMax}m). Ready to download as GLB or FBX.`)
    })

    bind_control(this.body?.querySelector('#wb-download-baked-glb'), 'click', () => {
      if (this.session.editor.lastBakedClip === null || this.session.host.export_baked_clip === undefined) return
      void this.session.run_validated_export('glb-standard', { clip: this.session.editor.lastBakedClip })
    })

    bind_control(this.body?.querySelector('#wb-download-baked-fbx'), 'click', () => {
      if (this.session.editor.lastBakedClip === null || this.session.host.export_baked_clip === undefined) return
      void this.session.run_validated_export('fbx-standard', { clip: this.session.editor.lastBakedClip })
    })

    bind_control(this.body?.querySelector<HTMLSelectElement>('#wb-gait-preset'), 'change', (e) => {
      this.session.editor.selectedGaitPreset = (e.target as HTMLSelectElement).value as QuadrupedGaitPreset
    })

    bind_control(this.body?.querySelector('#wb-calibrate-loco'), 'click', () => {
      const meshes = this.session.editor.meshes
      const clipId = this.session.get_editor_clip_id()
      const clip = clipId !== null ? this.session.available_clips().get(clipId) : undefined
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.session.log('Need an active mesh, clip, and mapped rig profile to calibrate movement.')
        return
      }
      const speedVal = Number(this.body?.querySelector<HTMLInputElement>('#wb-cal-speed')?.value ?? this.session.editor.calibrationTargetSpeedMps) || 1.6
      this.session.editor.calibrationTargetSpeedMps = speedVal
      const skel = this.session.editor.skeleton
      const cal = LocomotionSystem.calibrate_movement({
        clip,
        clipId: clipId!,
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        profile,
        targetTravelSpeedMps: speedVal
      })
      this.session.editor.lastCalibration = cal
      for (const tr of cal.calibratedTracks) {
        const idx = this.session.project.contactTracks.findIndex((t) => t.clipId === tr.clipId && t.limbId === tr.limbId)
        if (idx >= 0) this.session.project.contactTracks[idx] = tr
        else this.session.project.contactTracks.push(tr)
      }
      this.session.log(cal.summary)
    })

    bind_control(this.body?.querySelector('#wb-apply-gait'), 'click', () => {
      const profile = this.session.project.rigProfiles[0]
      const clipId = this.session.get_editor_clip_id() ?? 'active_clip'
      const dur = this.session.available_clips().get(clipId)?.duration ?? 1.0
      if (profile === undefined) return
      const intervals = LocomotionSystem.generate_gait_contact_intervals(profile, this.session.editor.selectedGaitPreset, dur)
      for (const [limbId, ivs] of Object.entries(intervals)) {
        const track: ContactTrack = {
          trackId: `ct_${clipId}_${limbId}`,
          clipId,
          limbId,
          timeDomain: 'source-seconds',
          interpretation: 'in-place',
          intervals: ivs.map((iv, idx) => ({
            intervalId: `iv_gait_${limbId}_${idx}`,
            startTime: iv.startTime,
            endTime: iv.endTime,
            confidence: 0.95,
            source: 'auto',
            locked: false
          })),
          manualOverrides: [],
          detectionSettings: {
            entryHeightMeters: 0.08,
            releaseHeightMeters: 0.14,
            entrySpeedMps: 0.6,
            releaseSpeedMps: 0.8,
            minDurationSeconds: 0.08,
            mergeGapSeconds: 0.06,
            groundReferenceY: 0,
            expectedTravelSpeedMps: GAIT_PRESETS[this.session.editor.selectedGaitPreset].referenceSpeedMps,
            expectedTravelDirection: [0, 0, 1]
          },
          sourceHash: 'gait_preset',
          stale: false
        }
        const idx = this.session.project.contactTracks.findIndex((t) => t.clipId === clipId && t.limbId === limbId)
        if (idx >= 0) this.session.project.contactTracks[idx] = track
        else this.session.project.contactTracks.push(track)
      }
      this.session.log(`Applied "${this.session.editor.selectedGaitPreset}" gait phase sequence across ${profile.supportLimbs.length} limb(s).`)
    })
  }

  private bake_contacts (clip: AnimationClip, clipId: string, tracks: ContactTrack[]) {
    const { skeleton, registry } = this.session.editor
    return AnimationBaker.bake_clip({
      clip, clipId, skeleton, registry,
      restPose: PoseAdapter.capture_rest_pose(skeleton, registry),
      rigProfile: this.session.project.rigProfiles[0],
      contactTracks: new Map(tracks.map((track) => [track.limbId, track])),
      secondaryProfile: this.session.project.secondaryMotionProfiles[0],
      obstacles: create_default_test_obstacles(),
      loop: true,
      inPlaceOutput: true,
      enableGrounding: this.session.runtime.enableGrounding,
      enableSecondaryMotion: this.session.runtime.enableSecondaryMotion
    })
  }

  private bind_review (clipId: string, review: ContactReview): void {
    const selectedTracks = (): ContactTrack[] => review.output.tracks.filter((track) => review.selected.has(track.limbId))
    const appliesTo = (track: ContactTrack): boolean => track.clipId === clipId && review.selected.has(track.limbId)
    for (const checkbox of this.body?.querySelectorAll<HTMLInputElement>('[data-proposal-item]') ?? []) {
      bind_control(checkbox, 'change', () => {
        const id = checkbox.dataset.proposalItem!
        if (checkbox.checked) review.selected.add(id)
        else review.selected.delete(id)
        this.session.render()
      })
    }
    bind_control(this.body?.querySelector('#wb-foot-review-original'), 'click', () => {
      this.session.preview_result(review.source)
    })
    bind_control(this.body?.querySelector('#wb-foot-review-preview'), 'click', () => {
      if (this.session.project.rigProfiles[0] === undefined) return
      this.session.stop_preview()
      const tracks = this.session.project.contactTracks.filter((track) => track.clipId === clipId && !appliesTo(track))
      const { bakedClip } = this.bake_contacts(review.source, clipId, [...tracks, ...selectedTracks()])
      this.session.preview_result(bakedClip)
    })
    bind_control(this.body?.querySelector('#wb-foot-review-apply'), 'click', () => {
      const selected = selectedTracks()
      if (selected.length === 0) return
      const before = this.session.project.contactTracks.filter(appliesTo)
      const restore = (tracks: ContactTrack[]): void => {
        this.session.project.contactTracks = [...this.session.project.contactTracks.filter((track) => !appliesTo(track)), ...tracks]
      }
      this.session.stop_preview()
      restore(selected)
      this.history().push(snapshot_command('Apply foot plants', before, selected, (tracks) => {
        restore(tracks)
        this.session.render()
      }))
      this.reviews.get(this.session.editor)?.delete(clipId)
      this.session.log(`Applied foot plants to ${selected.length} limb(s). Bake Grounded Clip to save the corrected motion.`)
      this.body?.querySelector<HTMLElement>('#wb-bake-clip')?.focus()
    })
    bind_control(this.body?.querySelector('#wb-foot-review-discard'), 'click', () => {
      this.session.stop_preview()
      this.reviews.get(this.session.editor)?.delete(clipId)
      this.session.render()
      this.body?.querySelector<HTMLElement>('#wb-detect-contacts')?.focus()
    })
  }
}
