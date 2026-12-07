import {
  type AnimationClip,
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Scene,
  type Skeleton,
  type SkinnedMesh,
  SphereGeometry,
  Vector3
} from 'three'
import { AnimationBaker } from '../animation-bake/AnimationBaker.ts'
import { ColliderFitter } from '../asset-analysis/ColliderFitter.ts'
import { ContactAnalyzer } from '../asset-analysis/ContactAnalyzer.ts'
import { AssetValidator } from '../asset-validation/AssetValidator.ts'
import { GltfOptimizer } from '../asset-validation/GltfOptimizer.ts'
import { AutomationEngine, type AutomationProposal, create_default_automation_recipe } from '../automation/AutomationEngine.ts'
import { EquipmentManager } from '../combat/EquipmentManager.ts'
import { MotionRuntime } from '../motion-runtime/MotionRuntime.ts'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { PlaytestRunner, create_default_test_obstacles } from '../playtest/PlaytestRunner.ts'
import { PortablePlayerPackager } from '../project/PortablePlayerPackager.ts'
import { ProjectArchive } from '../project/ProjectArchive.ts'
import {
  type ActionDefinition,
  type AutomationRecipe,
  type CombatProfile,
  type MotionProject,
  type ReplayInputFrame,
  type RigCapabilityProfile,
  type TargetBehaviorType,
  type TestScenario,
  create_default_motion_project
} from '../project/ProjectSchema.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { TailBuilder } from '../rigging/TailBuilder.ts'
import { WorldCollisionBackend } from '../world/WorldCollisionBackend.ts'

export interface WorkbenchHostAdapter {
  get_scene: () => Scene
  get_active_skinned_meshes: () => SkinnedMesh[]
  get_active_clips: () => Map<string, AnimationClip>
  get_current_clip_id: () => string | null
  get_skeleton_type: () => string
}

type WorkbenchTab = 'rig' | 'contacts' | 'combat' | 'test' | 'auto'

/**
 * Contextual Motion & Combat Workbench UI controller.
 * Shares one MotionRuntime across timeline inspection, grounding/dynamics preview,
 * interactive Test Mode playtest/replay, deterministic baking, automation A1-A4,
 * `.m2m.zip` persistence, and portable web player export.
 */
export class MotionCombatWorkbench {
  private readonly host: WorkbenchHostAdapter
  private project: MotionProject = create_default_motion_project('Mesh2Motion Project')
  private registry = new RigIdentityRegistry()
  private readonly tailBuilder = new TailBuilder()
  private readonly equipment = new EquipmentManager()
  private readonly world = new WorldCollisionBackend(create_default_test_obstacles())
  private readonly runtime = new MotionRuntime(this.world)
  private readonly playtest = new PlaytestRunner(this.runtime)
  private readonly automation = new AutomationEngine()
  private activeRecipe: AutomationRecipe = create_default_automation_recipe()
  private lastProposal: AutomationProposal | null = null

  private activeTab: WorkbenchTab = 'rig'
  private selectedTrackId: string = 'base'
  private testModeActive: boolean = false
  private showDiagnostics3D: boolean = true
  private readonly debugOverlayGroup = new Group()

  private rootEl: HTMLElement | null = null
  private panelEl: HTMLElement | null = null
  private toggleBtn: HTMLButtonElement | null = null
  private bodyEl: HTMLElement | null = null
  private lastLog: string = 'Ready. Load a rigged character to inspect or test.'

  constructor (host: WorkbenchHostAdapter) {
    this.host = host
    this.debugOverlayGroup.name = 'M2M Workbench Diagnostics'
  }

  public mount (): void {
    if (typeof document === 'undefined' || this.rootEl !== null) {
      return
    }
    const dock = document.createElement('div')
    dock.id = 'm2m-workbench-dock'
    dock.innerHTML = `
      <div id="m2m-workbench-panel" hidden role="region" aria-label="Motion and Combat Workbench">
        <div class="m2m-wb-header">
          <strong>Motion &amp; Combat Workbench</strong>
          <button type="button" class="m2m-wb-btn" id="m2m-wb-close">Close</button>
        </div>
        <div class="m2m-wb-tabs" role="tablist">
          <button type="button" class="m2m-wb-tab is-active" data-wb-tab="rig">Rig &amp; Tail</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="contacts">Contacts</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="combat">Traces &amp; Combat</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="test">Test Mode</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="auto">Auto &amp; Export</button>
        </div>
        <div class="m2m-wb-body" id="m2m-wb-body"></div>
      </div>
      <button type="button" id="m2m-workbench-toggle" aria-expanded="false">
        Motion &amp; Combat
      </button>
    `
    document.body.appendChild(dock)
    this.rootEl = dock
    this.panelEl = dock.querySelector('#m2m-workbench-panel')
    this.toggleBtn = dock.querySelector('#m2m-workbench-toggle')
    this.bodyEl = dock.querySelector('#m2m-wb-body')

    this.toggleBtn?.addEventListener('click', () => {
      const open = this.panelEl?.hidden ?? true
      if (this.panelEl !== null) this.panelEl.hidden = !open
      this.toggleBtn?.setAttribute('aria-expanded', String(open))
      if (open) {
        this.sync_from_host()
        this.render()
      }
    })
    dock.querySelector('#m2m-wb-close')?.addEventListener('click', () => {
      if (this.panelEl !== null) this.panelEl.hidden = true
      this.toggleBtn?.setAttribute('aria-expanded', 'false')
    })

    dock.querySelectorAll<HTMLButtonElement>('[data-wb-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.wbTab as WorkbenchTab | undefined
        if (tab === undefined) return
        this.activeTab = tab
        dock.querySelectorAll('[data-wb-tab]').forEach((b) => {
          b.classList.toggle('is-active', b === btn)
        })
        this.render()
      })
    })
  }

  public frame_change (deltaSeconds: number): void {
    if (!this.testModeActive) {
      return
    }
    this.playtest.advance_live(deltaSeconds)
    this.update_3d_diagnostics()
  }

  public get_project (): MotionProject {
    return this.project
  }

  public set_project (project: MotionProject): void {
    this.project = project
    this.render()
  }

  public sync_from_host (): void {
    const meshes = this.host.get_active_skinned_meshes()
    if (meshes.length === 0) return

    const skeleton = meshes[0].skeleton
    this.registry = new RigIdentityRegistry(this.project.rigs[0]?.rigId, this.host.get_skeleton_type())
    const rigData = this.registry.register_skeleton(skeleton, meshes)

    if (this.project.rigs.length === 0) {
      this.project.rigs = [rigData]
    } else {
      this.project.rigs[0] = rigData
    }

    const profile = RigCapabilityMapper.build_profile(skeleton, this.registry, {
      secondaryChainIds: this.tailBuilder.get_chains().map((c) => c.chainId),
      attachmentAnchorIds: this.project.attachments.map((a) => a.anchorId),
      hurtboxIds: this.project.combatProfiles[0]?.hurtboxes.map((h) => h.hurtboxId) ?? []
    })

    if (this.project.rigProfiles.length === 0) {
      this.project.rigProfiles = [profile]
    } else {
      this.project.rigProfiles[0] = profile
    }

    // Ensure default combat profile exists for quick testing
    if (this.project.combatProfiles.length === 0) {
      this.project.combatProfiles.push(this.create_default_combat_profile(skeleton, profile))
    }

    if (this.project.secondaryMotionProfiles.length === 0) {
      this.project.secondaryMotionProfiles.push({
        profileId: 'sec_default',
        solverVersion: 'kawaii-ts/1.0.0',
        units: 'meters',
        space: 'world',
        chains: this.tailBuilder.get_chains()
      })
    }
  }

  private create_default_combat_profile (skeleton: Skeleton, profile: RigCapabilityProfile): CombatProfile {
    const handBone = skeleton.bones.find((b) => /right.*hand|hand.*r/i.test(b.name)) ?? skeleton.bones[0]
    const handId = handBone !== undefined ? (this.registry.get_bone_id(handBone) ?? handBone.name) : profile.pelvisBoneId
    const handName = handBone?.name ?? 'root'

    const startAnchor = EquipmentManager.create_anchor({
      anchorId: 'anc_main_grip',
      label: 'Main-Hand Grip',
      parentBoneId: handId,
      exportBoneName: handName,
      semanticRole: 'main-hand',
      position: [0, 0, 0]
    })
    const tipAnchor = EquipmentManager.create_anchor({
      anchorId: 'anc_main_tip',
      label: 'Main-Hand Tip',
      parentBoneId: handId,
      exportBoneName: handName,
      semanticRole: 'weapon-tip',
      position: [0, 0.85, 0]
    })
    this.project.attachments = [startAnchor, tipAnchor]
    this.equipment.set_anchors(this.project.attachments)

    const clipId = this.host.get_current_clip_id() ?? 'clip_attack'
    const slash1: ActionDefinition = {
      actionId: 'act_slash_1',
      label: 'Slash 1',
      clipId,
      playbackRate: 1,
      startupDuration: 0.12,
      totalDuration: 0.65,
      movementPolicy: 'locked',
      interruptionPriority: 2,
      staminaCost: 15,
      damage: 25,
      hitstunDuration: 0.3,
      knockbackImpulse: [0, 0, 2.5],
      activeTraceWindows: [
        { windowId: 'win_s1', startTime: 0.12, endTime: 0.36, traceId: 'tr_main_weapon', strikeGroupId: 'sg_slash_1' }
      ],
      transitionWindows: [
        { windowId: 'tw_s1_s2', startTime: 0.25, endTime: 0.6, targetActionIds: ['act_slash_2'], consumeBufferedInput: true, cancelPriority: 1 }
      ],
      invulnerabilityWindows: []
    }
    const slash2: ActionDefinition = {
      actionId: 'act_slash_2',
      label: 'Combo Slash 2',
      clipId,
      playbackRate: 1.1,
      startupDuration: 0.1,
      totalDuration: 0.7,
      movementPolicy: 'locked',
      interruptionPriority: 3,
      staminaCost: 20,
      damage: 35,
      hitstunDuration: 0.4,
      knockbackImpulse: [0, 0, 4.0],
      activeTraceWindows: [
        { windowId: 'win_s2', startTime: 0.1, endTime: 0.38, traceId: 'tr_main_weapon', strikeGroupId: 'sg_slash_2' }
      ],
      transitionWindows: [],
      invulnerabilityWindows: []
    }

    return {
      profileId: 'combat_default',
      rigId: profile.rigId,
      defaultActionId: 'act_slash_1',
      actions: [slash1, slash2],
      traces: [
        {
          traceId: 'tr_main_weapon',
          label: 'Primary Strike Trace',
          startAnchorId: startAnchor.anchorId,
          endAnchorId: tipAnchor.anchorId,
          shapeType: 'swept-sphere',
          radiusMeters: 0.14,
          spatialSamples: 4,
          maxTemporalSubsteps: 6,
          maxArcAngleRadians: 0.22,
          repeatPolicy: 'once-per-strike',
          rearmIntervalSeconds: 0.25,
          respectEnvironmentOcclusion: true
        }
      ],
      hurtboxes: [
        {
          hurtboxId: 'hb_pelvis',
          label: 'Body Hurtbox',
          ownerId: profile.rigId,
          boneId: profile.pelvisBoneId,
          shape: 'capsule',
          localOffset: [0, -0.2, 0],
          localEndOffset: [0, 0.5, 0],
          radiusMeters: 0.3,
          hitGroup: 'body',
          damageMultiplier: 1.0,
          defenseRouting: 'standard'
        }
      ],
      maxHealth: 100,
      maxStamina: 100,
      staminaRegenPerSecond: 18,
      simultaneousTradePolicy: 'allow-trade'
    }
  }

  private render (): void {
    if (this.bodyEl === null) return

    const profile = this.project.rigProfiles[0]
    const timelineHtml = this.render_shared_timeline()

    if (this.activeTab === 'rig') {
      const caps = profile?.validation.supportedCapabilities.join(', ') ?? 'none'
      const missing = profile?.validation.missingRequirements.join(', ') || 'None'
      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Rig Capability Profile</strong>
          <div>Supported: <code>${caps}</code></div>
          <div>Support Limbs: <strong>${profile?.supportLimbs.length ?? 0}</strong> | Chains: <strong>${this.tailBuilder.get_chains().length}</strong></div>
          <div>Missing: <small>${missing}</small></div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-refresh-rig">Refresh Profile</button>
            <button type="button" class="m2m-wb-btn" id="wb-add-tail">Create Tail (3 segs)</button>
            <button type="button" class="m2m-wb-btn" id="wb-undo-tail" ${this.tailBuilder.can_undo() ? '' : 'disabled'}>Undo Tail</button>
          </div>
        </div>
        <div class="m2m-wb-log">${this.escape_html(this.lastLog)}</div>
      `
      this.bind_rig_actions()
      return
    }

    if (this.activeTab === 'contacts') {
      const clipId = this.host.get_current_clip_id() ?? 'active_clip'
      const tracks = this.project.contactTracks.filter((t) => t.clipId === clipId)
      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Contacts &amp; Grounding</strong>
          <div>Active Clip: <code>${this.escape_html(clipId)}</code> | Tracks: <strong>${tracks.length}</strong></div>
          <div class="m2m-wb-row">
            <label><input type="checkbox" id="wb-toggle-grounding" ${this.runtime.enableGrounding ? 'checked' : ''} /> Grounding + Leg IK</label>
            <label><input type="checkbox" id="wb-toggle-dynamics" ${this.runtime.enableSecondaryMotion ? 'checked' : ''} /> Tail Dynamics</label>
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-detect-contacts">Detect Contacts (A2)</button>
            <button type="button" class="m2m-wb-btn" id="wb-bake-clip">Bake Grounded Clip</button>
          </div>
        </div>
        <div class="m2m-wb-log">${this.escape_html(this.lastLog)}</div>
      `
      this.bind_contacts_actions()
      return
    }

    if (this.activeTab === 'combat') {
      const combat = this.project.combatProfiles[0]
      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Attachments, Traces &amp; Combat</strong>
          <div>Anchors: <strong>${this.project.attachments.length}</strong> | Traces: <strong>${combat?.traces.length ?? 0}</strong> | Hurtboxes: <strong>${combat?.hurtboxes.length ?? 0}</strong></div>
          <div>Actions: <strong>${combat?.actions.map((a) => a.label).join(', ') ?? 'None'}</strong></div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-fit-colliders">Auto-Fit Colliders &amp; Hurtboxes (A3)</button>
            <button type="button" class="m2m-wb-btn" id="wb-prepare-weapon">Prepare Weapon</button>
          </div>
        </div>
        <div class="m2m-wb-log">${this.escape_html(this.lastLog)}</div>
      `
      this.bind_combat_actions()
      return
    }

    if (this.activeTab === 'test') {
      const diag = this.playtest.get_diagnostics()
      const actorLines = diag.actorSummaries.map(
        (a) => `${a.actorId}: HP=${a.health} Stamina=${Math.round(a.stamina)} Action=${a.currentActionId ?? 'idle'} ${a.blocking ? '[BLOCK]' : ''}`
      ).join('\n')
      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Standalone Test Mode (60 Hz)</strong>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-start-test">${this.testModeActive ? 'Restart Test' : 'Launch Test Arena'}</button>
            <button type="button" class="m2m-wb-btn" id="wb-step-test">Step 1 Tick</button>
            <button type="button" class="m2m-wb-btn" id="wb-pause-test">${this.runtime.clock.paused ? 'Resume' : 'Pause'}</button>
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-trigger-attack">Attack / Combo</button>
            <button type="button" class="m2m-wb-btn" id="wb-trigger-parry">Parry</button>
            <select id="wb-target-behavior" class="m2m-wb-btn">
              <option value="stationary">Target: Stationary</option>
              <option value="crossing">Target: Crossing</option>
              <option value="blocking">Target: Blocking</option>
              <option value="scripted-attack">Target: Scripted Attack</option>
            </select>
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-record-toggle">Record Inputs</button>
            <button type="button" class="m2m-wb-btn" id="wb-replay-run">Replay</button>
            <label><input type="checkbox" id="wb-show-3d-diag" ${this.showDiagnostics3D ? 'checked' : ''} /> 3D Overlays</label>
          </div>
        </div>
        <div class="m2m-wb-log">${this.escape_html(actorLines || this.lastLog)}</div>
      `
      this.bind_test_actions()
      return
    }

    // Auto & Export (A1, A4, .m2m.zip, Portable Player)
    this.bodyEl.innerHTML = `
      <div class="m2m-wb-card">
        <strong>Automation Recipe (A1) &amp; Validation (A4)</strong>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-auto-analyze">Analyze &amp; Preview</button>
          <button type="button" class="m2m-wb-btn" id="wb-auto-apply" ${this.lastProposal !== null ? '' : 'disabled'}>Apply Selected</button>
          <button type="button" class="m2m-wb-btn" id="wb-auto-undo" ${this.automation.can_undo() ? '' : 'disabled'}>Undo</button>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-auto-batch">Run Batch</button>
          <button type="button" class="m2m-wb-btn" id="wb-preflight-val">Preflight Validate (A4)</button>
        </div>
      </div>
      <div class="m2m-wb-card">
        <strong>Standalone Persistence &amp; Player</strong>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-save-project">Save .m2m.zip</button>
          <button type="button" class="m2m-wb-btn" id="wb-export-player">Export Playable Web Package</button>
        </div>
      </div>
      <div class="m2m-wb-log">${this.escape_html(this.lastLog)}</div>
    `
    this.bind_auto_export_actions()
  }

  private render_shared_timeline (): string {
    const clipId = this.host.get_current_clip_id() ?? 'active_clip'
    const duration = Math.max(0.1, this.host.get_active_clips().get(clipId)?.duration ?? 1.0)
    const tracks = this.project.contactTracks.filter((t) => t.clipId === clipId)
    const actions = this.project.combatProfiles[0]?.actions ?? []

    const limbRows = tracks.map((t) => {
      const bars = t.intervals.map((iv) => {
        const left = Math.max(0, Math.min(100, (iv.startTime / duration) * 100))
        const width = Math.max(2, Math.min(100 - left, ((iv.endTime - iv.startTime) / duration) * 100))
        return `<span class="m2m-wb-interval ${iv.uncertain ? 'uncertain' : ''}" style="left:${left}%;width:${width}%"></span>`
      }).join('')
      return `<div class="m2m-wb-track ${this.selectedTrackId === t.trackId ? 'is-selected' : ''}" data-track-id="${t.trackId}"><span>Contact: ${t.limbId}</span>${bars}</div>`
    }).join('')

    const attackBars = actions.flatMap((a) => a.activeTraceWindows).map((w) => {
      const left = Math.max(0, Math.min(100, (w.startTime / duration) * 100))
      const width = Math.max(2, Math.min(100 - left, ((w.endTime - w.startTime) / duration) * 100))
      return `<span class="m2m-wb-interval attack" style="left:${left}%;width:${width}%"></span>`
    }).join('')

    return `
      <div class="m2m-wb-timeline">
        <div class="m2m-wb-track ${this.selectedTrackId === 'base' ? 'is-selected' : ''}" data-track-id="base">Base Clip (${duration.toFixed(2)}s)</div>
        ${limbRows}
        <div class="m2m-wb-track ${this.selectedTrackId === 'tail' ? 'is-selected' : ''}" data-track-id="tail">Secondary Motion (${this.tailBuilder.get_chains().length} chain)</div>
        <div class="m2m-wb-track ${this.selectedTrackId === 'attack' ? 'is-selected' : ''}" data-track-id="attack"><span>Attack Windows</span>${attackBars}</div>
      </div>
    `
  }

  private bind_rig_actions (): void {
    this.bodyEl?.querySelector('#wb-refresh-rig')?.addEventListener('click', () => {
      this.sync_from_host()
      this.log(`Profile refreshed: ${this.project.rigProfiles[0]?.supportLimbs.length ?? 0} limb(s).`)
    })

    this.bodyEl?.querySelector('#wb-add-tail')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      if (meshes.length === 0) {
        this.log('No active skinned mesh found in viewport.')
        return
      }
      const skel = meshes[0].skeleton
      const pelvis = skel.bones.find((b) => /hips|pelvis/i.test(b.name)) ?? skel.bones[0]
      pelvis.updateMatrixWorld(true)
      const pPos = pelvis.getWorldPosition(new Vector3())
      try {
        const res = this.tailBuilder.create_tail(skel, meshes, this.registry, {
          parentBone: pelvis,
          curvePoints: [
            pPos.clone().add(new Vector3(0, 0, -0.1)),
            pPos.clone().add(new Vector3(0, -0.05, -0.45)),
            pPos.clone().add(new Vector3(0, -0.1, -0.8))
          ],
          segmentCount: 3,
          influenceRadiusMeters: 0.45,
          includeTerminalTipBone: true
        })
        this.sync_from_host()
        this.log(`Created tail "${res.chainDefinition.label}" (${res.createdBones.length} bones, ${res.affectedVertexCount} vertices weighted).`)
      } catch (err) {
        this.log(`Tail skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    this.bodyEl?.querySelector('#wb-undo-tail')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      if (meshes.length === 0) return
      if (this.tailBuilder.undo(meshes[0].skeleton, meshes, this.registry)) {
        this.sync_from_host()
        this.log('Undid tail topology change and restored original skin weights.')
      }
    })
  }

  private bind_contacts_actions (): void {
    this.bodyEl?.querySelector<HTMLInputElement>('#wb-toggle-grounding')?.addEventListener('change', (e) => {
      this.runtime.enableGrounding = (e.target as HTMLInputElement).checked
    })
    this.bodyEl?.querySelector<HTMLInputElement>('#wb-toggle-dynamics')?.addEventListener('change', (e) => {
      this.runtime.enableSecondaryMotion = (e.target as HTMLInputElement).checked
    })
    this.bodyEl?.querySelector('#wb-detect-contacts')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      const clipId = this.host.get_current_clip_id()
      const clip = clipId !== null ? this.host.get_active_clips().get(clipId) : undefined
      const profile = this.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.log('Need an active skinned mesh, clip, and mapped rig profile.')
        return
      }
      const skel = meshes[0].skeleton
      const restPose = PoseAdapter.capture_rest_pose(skel, this.registry)
      const summary = ContactAnalyzer.analyze_clip({
        clip,
        clipId: clipId!,
        skeleton: skel,
        registry: this.registry,
        restPose,
        profile,
        existingTracks: this.project.contactTracks
      })
      for (const tr of summary.tracks) {
        const idx = this.project.contactTracks.findIndex((t) => t.clipId === tr.clipId && t.limbId === tr.limbId)
        if (idx >= 0) this.project.contactTracks[idx] = tr
        else this.project.contactTracks.push(tr)
      }
      this.log(`Detected ${summary.tracks.length} contact track(s) [${summary.inferredInterpretation}, speed=${summary.suggestedTravelSpeedMps} m/s, slip=${summary.metrics.beforeSlipMeters}m -> ${summary.metrics.afterSlipMeters}m].`)
    })

    this.bodyEl?.querySelector('#wb-bake-clip')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      const clipId = this.host.get_current_clip_id()
      const clip = clipId !== null ? this.host.get_active_clips().get(clipId) : undefined
      const profile = this.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.log('Cannot bake without active mesh, clip, and rig profile.')
        return
      }
      const skel = meshes[0].skeleton
      const contactMap = new Map(this.project.contactTracks.filter((t) => t.clipId === clipId).map((t) => [t.limbId, t]))
      const result = AnimationBaker.bake_clip({
        clip,
        clipId: clipId!,
        skeleton: skel,
        registry: this.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.registry),
        rigProfile: profile,
        contactTracks: contactMap,
        secondaryProfile: this.project.secondaryMotionProfiles[0],
        obstacles: create_default_test_obstacles(),
        loop: true,
        inPlaceOutput: true,
        enableGrounding: this.runtime.enableGrounding,
        enableSecondaryMotion: this.runtime.enableSecondaryMotion
      })
      this.project.bakes.push(result.record)
      this.log(`Baked "${result.bakedClip.name}" (${result.bakedClip.tracks.length} tracks, endpointErr=${result.record.endpointErrorMax}m).`)
    })
  }

  private bind_combat_actions (): void {
    this.bodyEl?.querySelector('#wb-fit-colliders')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      if (meshes.length === 0) {
        this.log('Load a skinned mesh first.')
        return
      }
      const proposal = ColliderFitter.propose_colliders_and_hurtboxes({
        meshes,
        skeleton: meshes[0].skeleton,
        registry: this.registry
      })
      if (this.project.combatProfiles[0] !== undefined) {
        this.project.combatProfiles[0].hurtboxes = proposal.hurtboxes
      }
      this.log(`Fitted ${proposal.hurtboxes.length} hurtbox(es), ${proposal.secondaryColliders.length} physics collider(s), ${proposal.anatomicalTraces.length} anatomical strike trace(s).`)
    })

    this.bodyEl?.querySelector('#wb-prepare-weapon')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      if (meshes.length === 0) {
        this.log('Load a rigged character first.')
        return
      }
      const swordGeo = new BoxGeometry(0.08, 0.9, 0.04)
      const swordMesh = new Mesh(swordGeo, new MeshBasicMaterial())
      const skel = meshes[0].skeleton
      const hand = skel.bones.find((b) => /right.*hand|hand.*r/i.test(b.name)) ?? skel.bones[0]
      const clipId = this.host.get_current_clip_id()
      const clip = clipId !== null ? this.host.get_active_clips().get(clipId) : undefined
      const prep = ColliderFitter.prepare_weapon({
        weaponMesh: swordMesh,
        weaponId: 'sword_default',
        weaponClass: 'sword',
        parentBoneId: this.registry.get_bone_id(hand) ?? hand.name,
        parentBoneName: hand.name,
        sampleClip: clip,
        skeleton: skel,
        registry: this.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.registry)
      })
      this.project.attachments = [prep.gripAnchor, prep.tipAnchor]
      this.equipment.set_anchors(this.project.attachments)
      if (this.project.combatProfiles[0] !== undefined) {
        this.project.combatProfiles[0].traces = [prep.traceDefinition]
      }
      this.log(`Prepared sword trace (${prep.traceDefinition.spatialSamples} swept spheres, ${prep.suggestedAttackWindows.length} suggested window(s)).`)
    })
  }

  private bind_test_actions (): void {
    this.bodyEl?.querySelector('#wb-start-test')?.addEventListener('click', () => {
      this.launch_test_scenario()
    })
    this.bodyEl?.querySelector('#wb-step-test')?.addEventListener('click', () => {
      const summary = this.playtest.step_once()
      this.update_3d_diagnostics()
      this.log(`Stepped tick ${summary.tick} (${summary.combatEvents.length} combat event(s)).`)
    })
    this.bodyEl?.querySelector('#wb-pause-test')?.addEventListener('click', () => {
      this.runtime.clock.paused = !this.runtime.clock.paused
      this.render()
    })
    this.bodyEl?.querySelector('#wb-trigger-attack')?.addEventListener('click', () => {
      const actionId = this.project.combatProfiles[0]?.defaultActionId ?? 'act_slash_1'
      this.playtest.submit_player_input({
        actorId: 'actor_player',
        moveInput: [0, 0],
        turnInput: 0,
        actionTriggerId: actionId,
        blocking: false,
        parryPressed: false
      })
      this.render()
    })
    this.bodyEl?.querySelector('#wb-trigger-parry')?.addEventListener('click', () => {
      this.playtest.submit_player_input({
        actorId: 'actor_player',
        moveInput: [0, 0],
        turnInput: 0,
        actionTriggerId: null,
        blocking: true,
        parryPressed: true
      })
      this.render()
    })
    this.bodyEl?.querySelector<HTMLSelectElement>('#wb-target-behavior')?.addEventListener('change', (e) => {
      const behavior = (e.target as HTMLSelectElement).value as TargetBehaviorType
      this.playtest.set_target_behavior('actor_target', behavior, [this.project.combatProfiles[0]?.defaultActionId ?? 'act_slash_1'])
    })
    this.bodyEl?.querySelector('#wb-record-toggle')?.addEventListener('click', () => {
      this.playtest.start_recording()
      this.log('Recording playtest inputs...')
    })
    this.bodyEl?.querySelector('#wb-replay-run')?.addEventListener('click', () => {
      try {
        const frames: ReplayInputFrame[] = this.playtest.stop_recording()
        this.playtest.start_replay(frames)
        this.log(`Replaying ${frames.length} input frame(s) deterministically.`)
      } catch (err) {
        this.log(err instanceof Error ? err.message : String(err))
      }
    })
    this.bodyEl?.querySelector<HTMLInputElement>('#wb-show-3d-diag')?.addEventListener('change', (e) => {
      this.showDiagnostics3D = (e.target as HTMLInputElement).checked
      this.debugOverlayGroup.visible = this.showDiagnostics3D
    })
  }

  private bind_auto_export_actions (): void {
    const buildContext = () => {
      const meshes = this.host.get_active_skinned_meshes()
      if (meshes.length === 0) throw new Error('Load a skinned mesh first.')
      const skel = meshes[0].skeleton
      return {
        project: this.project,
        skeleton: skel,
        skinnedMeshes: meshes,
        registry: this.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.registry),
        clips: this.host.get_active_clips()
      }
    }

    this.bodyEl?.querySelector('#wb-auto-analyze')?.addEventListener('click', () => {
      try {
        const ctx = buildContext()
        this.lastProposal = this.automation.preview(ctx, this.activeRecipe)
        this.log(`Preview ready: ${this.lastProposal.contactAnalyses.length} clip analyses, score=${this.lastProposal.preflightValidation?.score ?? 100}.`)
      } catch (err) {
        this.log(err instanceof Error ? err.message : String(err))
      }
    })

    this.bodyEl?.querySelector('#wb-auto-apply')?.addEventListener('click', () => {
      if (this.lastProposal === null) return
      try {
        const ctx = buildContext()
        const res = this.automation.apply(ctx, this.lastProposal)
        this.project = res.project
        this.log(`Applied ${res.appliedCount} item(s) (${res.skippedStaleCount} stale skipped).`)
      } catch (err) {
        this.log(err instanceof Error ? err.message : String(err))
      }
    })

    this.bodyEl?.querySelector('#wb-auto-undo')?.addEventListener('click', () => {
      const prev = this.automation.undo_last_apply()
      if (prev !== null) {
        this.project = prev
        this.log('Undid last automation commit.')
      }
    })

    this.bodyEl?.querySelector('#wb-auto-batch')?.addEventListener('click', () => {
      try {
        const ctx = buildContext()
        const clipIds = Array.from(ctx.clips.keys())
        void this.automation.batch({
          context: ctx,
          recipe: this.activeRecipe,
          itemClipIds: clipIds
        }).then(({ report, updatedProject }) => {
          this.project = updatedProject
          this.log(`Batch finished: ${report.successCount} ok, ${report.failureCount} failed, score=${report.validationScore}.`)
        })
      } catch (err) {
        this.log(err instanceof Error ? err.message : String(err))
      }
    })

    this.bodyEl?.querySelector('#wb-preflight-val')?.addEventListener('click', () => {
      try {
        const ctx = buildContext()
        const report = this.automation.validate(ctx)
        this.log(`Preflight ${report.passed ? 'PASSED' : 'FAILED'} (score=${report.score}, issues=${report.issues.length}).`)
        void GltfOptimizer
      } catch (err) {
        this.log(err instanceof Error ? err.message : String(err))
      }
    })

    this.bodyEl?.querySelector('#wb-save-project')?.addEventListener('click', () => {
      void ProjectArchive.pack(this.project).then((bytes) => {
        this.trigger_download(bytes, `${this.project.name.replace(/\s+/g, '_')}.m2m.zip`, 'application/zip')
        this.log(`Saved .m2m.zip (${bytes.byteLength} bytes).`)
      })
    })

    this.bodyEl?.querySelector('#wb-export-player')?.addEventListener('click', () => {
      void PortablePlayerPackager.export_package(this.project, {
        recordedInputs: this.playtest.get_recorded_frames()
      }).then((bytes) => {
        this.trigger_download(bytes, `${this.project.name.replace(/\s+/g, '_')}_player.zip`, 'application/zip')
        this.log(`Exported playable web package (${bytes.byteLength} bytes). Serve over HTTP to launch.`)
      })
    })
  }

  private launch_test_scenario (): void {
    const meshes = this.host.get_active_skinned_meshes()
    if (meshes.length === 0) {
      this.log('Load a character first before launching Test Mode.')
      return
    }
    this.sync_from_host()
    const skel = meshes[0].skeleton
    const profile = this.project.rigProfiles[0]
    const combat = this.project.combatProfiles[0]
    const sec = this.project.secondaryMotionProfiles[0]
    const clips = this.host.get_active_clips()
    const defaultClipId = this.host.get_current_clip_id() ?? Array.from(clips.keys())[0] ?? 'idle'

    const targetSkel = skel.clone()
    const targetReg = new RigIdentityRegistry('rig_target', this.host.get_skeleton_type())
    targetReg.register_skeleton(targetSkel)
    const targetProfile = RigCapabilityMapper.build_profile(targetSkel, targetReg)
    const targetCombat: CombatProfile = {
      ...combat,
      profileId: 'combat_target',
      rigId: targetReg.get_rig_id(),
      hurtboxes: combat.hurtboxes.map((h) => ({ ...h, ownerId: targetReg.get_rig_id() }))
    }

    const scenario: TestScenario = {
      scenarioId: 'scn_default',
      label: 'Workbench Arena',
      seed: 1,
      fixedTickHz: 60,
      obstacles: create_default_test_obstacles(),
      actors: [
        {
          actorId: 'actor_player',
          label: 'Player',
          team: 'player',
          rigId: profile.rigId,
          combatProfileId: combat.profileId,
          position: [0, 0, 0],
          yawRadians: 0,
          behavior: 'player-controlled',
          moveSpeedMps: 2.8
        },
        {
          actorId: 'actor_target',
          label: 'Test Target',
          team: 'enemy',
          rigId: targetReg.get_rig_id(),
          combatProfileId: targetCombat.profileId,
          position: [0, 0, 1.1],
          yawRadians: Math.PI,
          behavior: 'stationary',
          moveSpeedMps: 2.0
        }
      ]
    }
    this.project.scenarios = [scenario]

    this.playtest.setup_scenario(scenario, [
      {
        actorId: 'actor_player',
        team: 'player',
        position: new Vector3(0, 0, 0),
        yawRadians: 0,
        moveSpeedMps: 2.8,
        skeleton: skel,
        registry: this.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.registry),
        rigProfile: profile,
        combatProfile: combat,
        secondaryProfile: sec,
        equipment: this.equipment,
        clips,
        contactTracks: new Map(),
        defaultClipId
      },
      {
        actorId: 'actor_target',
        team: 'enemy',
        position: new Vector3(0, 0, 1.1),
        yawRadians: Math.PI,
        moveSpeedMps: 2.0,
        skeleton: targetSkel,
        registry: targetReg,
        restPose: PoseAdapter.capture_rest_pose(targetSkel, targetReg),
        rigProfile: targetProfile,
        combatProfile: targetCombat,
        secondaryProfile: sec,
        equipment: new EquipmentManager(),
        clips,
        contactTracks: new Map(),
        defaultClipId
      }
    ])

    const scene = this.host.get_scene()
    if (!scene.children.includes(this.debugOverlayGroup)) {
      scene.add(this.debugOverlayGroup)
    }
    this.testModeActive = true
    this.log('Test Mode launched (2 actors, diagnostic floor/ramp/step).')
  }

  private update_3d_diagnostics (): void {
    this.debugOverlayGroup.clear()
    if (!this.showDiagnostics3D) return
    const diag = this.playtest.get_diagnostics()
    for (const sample of diag.traceSamples) {
      const sph = new Mesh(
        new SphereGeometry(sample.radius, 10, 10),
        new MeshBasicMaterial({ color: sample.hit ? 0xef4444 : 0x3b82f6, wireframe: true })
      )
      sph.position.set(...sample.center)
      this.debugOverlayGroup.add(sph)
    }
    for (const anchor of diag.plantedAnchors) {
      const marker = new Mesh(
        new SphereGeometry(0.05, 8, 8),
        new MeshBasicMaterial({ color: 0x22c55e })
      )
      marker.position.set(...anchor.position)
      this.debugOverlayGroup.add(marker)
    }
  }

  private trigger_download (bytes: Uint8Array, filename: string, mimeType: string): void {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const blob = new Blob([copy], { type: mimeType })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
  }

  private log (msg: string): void {
    this.lastLog = msg
    this.render()
  }

  private escape_html (text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
  }
}

export { AssetValidator }
