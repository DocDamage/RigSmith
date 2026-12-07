import { AnimationBaker } from '../../animation-bake/AnimationBaker.ts'
import { ContactAnalyzer } from '../../asset-analysis/ContactAnalyzer.ts'
import { AutomationWorkerClient, WorkerExecutionError } from '../../automation/AutomationWorkerClient.ts'
import { GAIT_PRESETS, LocomotionSystem, type QuadrupedGaitPreset } from '../../locomotion/LocomotionSystem.ts'
import { PoseAdapter } from '../../motion-runtime/PoseBuffer.ts'
import { create_default_test_obstacles } from '../../playtest/PlaytestRunner.ts'
import { type ContactTrack } from '../../project/ProjectSchema.ts'
import { type WorkbenchSession } from '../WorkbenchSession.ts'
import { escape_html, render_shared_timeline, type WorkspaceController } from './WorkspaceController.ts'

/** Locomotion tab: contact detection, foot IK, baking and gait calibration. */
export class LocomotionWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null

  constructor (session: WorkbenchSession) {
    this.session = session
  }

  public render (body: HTMLElement): void {
    this.body = body
    const timelineHtml = render_shared_timeline(this.session)
    const clipId = this.session.get_editor_clip_id() ?? 'active_clip'
    const tracks = this.session.project.contactTracks.filter((t) => t.clipId === clipId)
    const hasBake = this.session.editor.lastBakedClip !== null
    const workerBusy = this.session.activeWorkerAbort !== null
    const gaitOptions = (Object.keys(GAIT_PRESETS) as QuadrupedGaitPreset[]).map((g) =>
      `<option value="${g}" ${g === this.session.editor.selectedGaitPreset ? 'selected' : ''}>${g}</option>`
    ).join('')

    body.innerHTML = `
      ${timelineHtml}
      <div class="m2m-wb-card">
        <strong>Contacts, Grounding &amp; Bake (#3)</strong>
        <div>Active Clip: <code>${escape_html(clipId)}</code> | Tracks: <strong>${tracks.length}</strong></div>
        <div class="m2m-wb-row">
          <label><input type="checkbox" id="wb-toggle-grounding" ${this.session.runtime.enableGrounding ? 'checked' : ''} /> Grounding + Leg IK</label>
          <label><input type="checkbox" id="wb-toggle-dynamics" ${this.session.runtime.enableSecondaryMotion ? 'checked' : ''} /> Tail Dynamics</label>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-detect-contacts" ${workerBusy ? 'disabled' : ''}>Detect Contacts (Worker A2)</button>
          <button type="button" class="m2m-wb-btn" id="wb-cancel-worker" ${workerBusy ? '' : 'disabled'}>Cancel Job</button>
          ${this.session.editor.pendingWorkerFallback === 'contacts' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-contacts">Run on Main Thread (Fallback)</button>' : ''}
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-bake-clip">Bake Grounded Clip</button>
          <button type="button" class="m2m-wb-btn" id="wb-download-baked-glb" ${hasBake ? '' : 'disabled'}>Download Baked GLB</button>
          <button type="button" class="m2m-wb-btn" id="wb-download-baked-fbx" ${hasBake ? '' : 'disabled'}>Download Baked FBX</button>
        </div>
      </div>
      <div class="m2m-wb-card">
        <strong>Locomotion Calibration &amp; Gait Sequence (#3)</strong>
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
      <div class="m2m-wb-log">${escape_html(this.session.lastLog)}</div>
    `
    this.bind_contacts_actions()
  }

  private bind_contacts_actions (): void {
    this.body?.querySelector<HTMLInputElement>('#wb-toggle-grounding')?.addEventListener('change', (e) => {
      this.session.runtime.enableGrounding = (e.target as HTMLInputElement).checked
    })
    this.body?.querySelector<HTMLInputElement>('#wb-toggle-dynamics')?.addEventListener('change', (e) => {
      this.session.runtime.enableSecondaryMotion = (e.target as HTMLInputElement).checked
    })

    this.body?.querySelector('#wb-cancel-worker')?.addEventListener('click', () => {
      this.session.activeWorkerAbort?.abort()
      this.session.activeWorkerAbort = null
      this.session.log('Cancelled worker contact analysis job.')
    })

    const runContactJob = (allowMainThreadFallback: boolean): void => {
      const meshes = this.session.editor.meshes
      const clipId = this.session.get_editor_clip_id()
      const clip = clipId !== null ? this.session.get_editor_clips().get(clipId) : undefined
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.session.log('Need an active skinned mesh, clip, and mapped rig profile.')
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

      const ac = new AbortController()
      this.session.activeWorkerAbort = ac
      this.session.editor.pendingWorkerFallback = null
      this.session.render()

      void AutomationWorkerClient.analyze_contacts(workerInput, { signal: ac.signal, allowMainThreadFallback })
        .then((out) => {
          if (this.session.activeWorkerAbort !== ac) return
          this.session.activeWorkerAbort = null
          this.session.editor.pendingWorkerFallback = null
          for (const tr of out.tracks) {
            const idx = this.session.project.contactTracks.findIndex((t) => t.clipId === tr.clipId && t.limbId === tr.limbId)
            if (idx >= 0) this.session.project.contactTracks[idx] = tr
            else this.session.project.contactTracks.push(tr)
          }
          this.session.log(`Worker analyzed ${out.tracks.length} contact track(s) [${workerInput.interpretation}, speed=${workerInput.suggestedTravelSpeedMps} m/s, slip=${out.beforeSlipMeters}m -> ${out.afterSlipMeters}m].`)
        })
        .catch((err) => {
          if (this.session.activeWorkerAbort !== ac) return
          this.session.activeWorkerAbort = null
          if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
            this.session.editor.pendingWorkerFallback = 'contacts'
            this.session.log(`Worker failed (${err.message}). Click "Run on Main Thread (Fallback)" to execute explicitly.`)
            return
          }
          this.session.log(err instanceof Error ? err.message : String(err))
        })
    }

    this.body?.querySelector('#wb-detect-contacts')?.addEventListener('click', () => {
      runContactJob(false)
    })
    this.body?.querySelector('#wb-fallback-contacts')?.addEventListener('click', () => {
      runContactJob(true)
    })

    this.body?.querySelector('#wb-bake-clip')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      const clipId = this.session.get_editor_clip_id()
      const clip = clipId !== null ? this.session.get_editor_clips().get(clipId) : undefined
      const profile = this.session.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.session.log('Cannot bake without active mesh, clip, and rig profile.')
        return
      }
      const skel = this.session.editor.skeleton
      const contactMap = new Map(this.session.project.contactTracks.filter((t) => t.clipId === clipId).map((t) => [t.limbId, t]))
      const result = AnimationBaker.bake_clip({
        clip,
        clipId: clipId!,
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        rigProfile: profile,
        contactTracks: contactMap,
        secondaryProfile: this.session.project.secondaryMotionProfiles[0],
        obstacles: create_default_test_obstacles(),
        loop: true,
        inPlaceOutput: true,
        enableGrounding: this.session.runtime.enableGrounding,
        enableSecondaryMotion: this.session.runtime.enableSecondaryMotion
      })
      this.session.editor.lastBakedClip = result.bakedClip
      this.session.project.bakes.push(result.record)
      this.session.log(`Baked "${result.bakedClip.name}" (${result.bakedClip.tracks.length} tracks, endpointErr=${result.record.endpointErrorMax}m). Ready to download as GLB or FBX.`)
    })

    this.body?.querySelector('#wb-download-baked-glb')?.addEventListener('click', () => {
      if (this.session.editor.lastBakedClip === null || this.session.host.export_baked_clip === undefined) return
      void this.session.run_validated_export('glb-standard')
    })

    this.body?.querySelector('#wb-download-baked-fbx')?.addEventListener('click', () => {
      if (this.session.editor.lastBakedClip === null || this.session.host.export_baked_clip === undefined) return
      void this.session.run_validated_export('fbx-standard')
    })

    this.body?.querySelector<HTMLSelectElement>('#wb-gait-preset')?.addEventListener('change', (e) => {
      this.session.editor.selectedGaitPreset = (e.target as HTMLSelectElement).value as QuadrupedGaitPreset
    })

    this.body?.querySelector('#wb-calibrate-loco')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      const clipId = this.session.get_editor_clip_id()
      const clip = clipId !== null ? this.session.get_editor_clips().get(clipId) : undefined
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

    this.body?.querySelector('#wb-apply-gait')?.addEventListener('click', () => {
      const profile = this.session.project.rigProfiles[0]
      const clipId = this.session.get_editor_clip_id() ?? 'active_clip'
      const dur = this.session.get_editor_clips().get(clipId)?.duration ?? 1.0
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
}
