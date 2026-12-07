import {
  type AnimationClip,
  type Bone,
  type Object3D,
  type Scene,
  type Skeleton,
  type SkinnedMesh,
  Vector3
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { AnimationBaker } from '../animation-bake/AnimationBaker.ts'
import { ColliderFitter, type WeaponPreparationProposal } from '../asset-analysis/ColliderFitter.ts'
import { ContactAnalyzer } from '../asset-analysis/ContactAnalyzer.ts'
import { AssetValidator } from '../asset-validation/AssetValidator.ts'
import { AutomationEngine, type AutomationProposal, compute_content_hash, create_default_automation_recipe } from '../automation/AutomationEngine.ts'
import { AutomationWorkerClient, WorkerExecutionError } from '../automation/AutomationWorkerClient.ts'
import { EquipmentManager } from '../combat/EquipmentManager.ts'
import { MotionRuntime } from '../motion-runtime/MotionRuntime.ts'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { DiagnosticOverlayPool } from '../playtest/DiagnosticOverlayPool.ts'
import { PlaytestRunner, create_default_test_obstacles } from '../playtest/PlaytestRunner.ts'
import { PortablePlayerPackager } from '../project/PortablePlayerPackager.ts'
import { ProjectArchive } from '../project/ProjectArchive.ts'
import {
  type ActionDefinition,
  type AutomationRecipe,
  type CombatProfile,
  type ContactTrack,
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

export interface AttachedPropEntry {
  object: Object3D
  parentBone: Bone | null
  name: string
}

export interface WorkbenchHostAdapter {
  get_scene: () => Scene
  get_active_skinned_meshes: () => SkinnedMesh[]
  get_active_clips: () => Map<string, AnimationClip>
  get_current_clip_id: () => string | null
  get_skeleton_type: () => string
  get_attached_props?: () => AttachedPropEntry[]
  export_baked_clip?: (clip: AnimationClip, format: 'glb' | 'fbx', fileName: string) => Promise<void>
  build_character_glb_bytes?: (extraClips?: AnimationClip[]) => Promise<Uint8Array | null>
}

type WorkbenchTab = 'rig' | 'contacts' | 'combat' | 'test' | 'auto'

/**
 * Contextual Motion & Combat Workbench UI controller.
 * Shares one MotionRuntime across timeline inspection, grounding/dynamics preview,
 * interactive Test Mode playtest/replay, deterministic baking + FBX/GLB export,
 * real equipped/imported weapon fitting, worker-backed A1-A4 automation,
 * `.m2m.zip` persistence, and portable 3D web player packaging.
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
  private lastBakedClip: AnimationClip | null = null

  private importedWeaponObject: Object3D | null = null
  private importedWeaponName: string = ''
  private lastWeaponProposal: WeaponPreparationProposal | null = null
  private weaponConfirmState = {
    weaponClass: 'sword' as WeaponPreparationProposal['weaponClass'],
    parentBoneName: '',
    grip: [0, 0, 0] as [number, number, number],
    tip: [0, 0.85, 0] as [number, number, number],
    radius: 0.12
  }

  private tailFormState = {
    parentBoneName: '',
    segmentCount: 4,
    influenceRadius: 0.45,
    lengthMeters: 0.9,
    droopMeters: 0.12,
    direction: [0, 0, -1] as [number, number, number],
    includeTerminalTipBone: true
  }

  private activeWorkerAbort: AbortController | null = null
  private pendingWorkerFallback: 'contacts' | 'colliders' | 'analyze' | null = null
  private activeTab: WorkbenchTab = 'rig'
  private selectedTrackId: string = 'base'
  private testModeActive: boolean = false
  private showDiagnostics3D: boolean = true
  private readonly overlayPool = new DiagnosticOverlayPool('M2M Workbench Diagnostics')

  private rootEl: HTMLElement | null = null
  private panelEl: HTMLElement | null = null
  private toggleBtn: HTMLButtonElement | null = null
  private bodyEl: HTMLElement | null = null
  private lastLog: string = 'Ready. Load a rigged character to inspect or test.'

  constructor (host: WorkbenchHostAdapter) {
    this.host = host
  }

  public dispose (): void {
    this.activeWorkerAbort?.abort()
    this.overlayPool.dispose()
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

  public get_runtime (): MotionRuntime {
    return this.runtime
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

    if (this.tailFormState.parentBoneName === '') {
      const pelvis = skeleton.bones.find((b) => /hips|pelvis/i.test(b.name)) ?? skeleton.bones[0]
      this.tailFormState.parentBoneName = pelvis?.name ?? ''
    }
    if (this.weaponConfirmState.parentBoneName === '') {
      const hand = skeleton.bones.find((b) => /right.*hand|hand.*r/i.test(b.name)) ?? skeleton.bones[0]
      this.weaponConfirmState.parentBoneName = hand?.name ?? ''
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
    } else {
      this.project.secondaryMotionProfiles[0].chains = this.tailBuilder.get_chains()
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
      semanticRole: 'anatomical-strike',
      position: [0, 0, 0]
    })
    const tipAnchor = EquipmentManager.create_anchor({
      anchorId: 'anc_main_tip',
      label: 'Main-Hand Strike Tip',
      parentBoneId: handId,
      exportBoneName: handName,
      semanticRole: 'anatomical-strike',
      position: [0, 0.25, 0]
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
    const skeletonBones = this.host.get_active_skinned_meshes()[0]?.skeleton.bones ?? []

    if (this.activeTab === 'rig') {
      const caps = profile?.validation.supportedCapabilities.join(', ') ?? 'none'
      const missing = profile?.validation.missingRequirements.join(', ') || 'None'
      const boneOptions = skeletonBones.map((b) =>
        `<option value="${this.escape_html(b.name)}" ${b.name === this.tailFormState.parentBoneName ? 'selected' : ''}>${this.escape_html(b.name)}</option>`
      ).join('')
      const chains = this.tailBuilder.get_chains()

      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Rig Capability Profile</strong>
          <div>Supported: <code>${caps}</code></div>
          <div>Support Limbs: <strong>${profile?.supportLimbs.length ?? 0}</strong> | Chains: <strong>${chains.length}</strong></div>
          <div>Missing: <small>${missing}</small></div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-refresh-rig">Refresh Profile</button>
          </div>
        </div>
        <div class="m2m-wb-card">
          <strong>Tail Rig Builder</strong>
          <div class="m2m-wb-row">
            <label>Parent Bone <select id="wb-tail-parent" class="m2m-wb-btn">${boneOptions}</select></label>
            <label>Segments <input id="wb-tail-segs" type="number" min="2" max="12" value="${this.tailFormState.segmentCount}" style="width:48px" /></label>
          </div>
          <div class="m2m-wb-row">
            <label>Length (m) <input id="wb-tail-len" type="number" min="0.2" max="5" step="0.1" value="${this.tailFormState.lengthMeters}" style="width:56px" /></label>
            <label>Droop (m) <input id="wb-tail-droop" type="number" min="-1" max="2" step="0.05" value="${this.tailFormState.droopMeters}" style="width:56px" /></label>
            <label>Radius (m) <input id="wb-tail-rad" type="number" min="0.1" max="1.5" step="0.05" value="${this.tailFormState.influenceRadius}" style="width:56px" /></label>
          </div>
          <div class="m2m-wb-row">
            <label>Dir X/Y/Z
              <input id="wb-tail-dx" type="number" step="0.1" value="${this.tailFormState.direction[0]}" style="width:42px" />
              <input id="wb-tail-dy" type="number" step="0.1" value="${this.tailFormState.direction[1]}" style="width:42px" />
              <input id="wb-tail-dz" type="number" step="0.1" value="${this.tailFormState.direction[2]}" style="width:42px" />
            </label>
            <label><input type="checkbox" id="wb-tail-tip" ${this.tailFormState.includeTerminalTipBone ? 'checked' : ''} /> Terminal tip bone</label>
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-add-tail">Create Tail</button>
            <button type="button" class="m2m-wb-btn" id="wb-resample-tail" ${chains.length > 0 ? '' : 'disabled'}>Resample</button>
            <button type="button" class="m2m-wb-btn" id="wb-delete-tail" ${chains.length > 0 ? '' : 'disabled'}>Delete</button>
            <button type="button" class="m2m-wb-btn" id="wb-undo-tail" ${this.tailBuilder.can_undo() ? '' : 'disabled'}>Undo</button>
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
      const hasBake = this.lastBakedClip !== null
      const workerBusy = this.activeWorkerAbort !== null
      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Contacts, Grounding &amp; Bake</strong>
          <div>Active Clip: <code>${this.escape_html(clipId)}</code> | Tracks: <strong>${tracks.length}</strong></div>
          <div class="m2m-wb-row">
            <label><input type="checkbox" id="wb-toggle-grounding" ${this.runtime.enableGrounding ? 'checked' : ''} /> Grounding + Leg IK</label>
            <label><input type="checkbox" id="wb-toggle-dynamics" ${this.runtime.enableSecondaryMotion ? 'checked' : ''} /> Tail Dynamics</label>
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-detect-contacts" ${workerBusy ? 'disabled' : ''}>Detect Contacts (Worker A2)</button>
            <button type="button" class="m2m-wb-btn" id="wb-cancel-worker" ${workerBusy ? '' : 'disabled'}>Cancel Job</button>
            ${this.pendingWorkerFallback === 'contacts' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-contacts">Run on Main Thread (Fallback)</button>' : ''}
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-bake-clip">Bake Grounded Clip</button>
            <button type="button" class="m2m-wb-btn" id="wb-download-baked-glb" ${hasBake ? '' : 'disabled'}>Download Baked GLB</button>
            <button type="button" class="m2m-wb-btn" id="wb-download-baked-fbx" ${hasBake ? '' : 'disabled'}>Download Baked FBX</button>
          </div>
        </div>
        <div class="m2m-wb-log">${this.escape_html(this.lastLog)}</div>
      `
      this.bind_contacts_actions()
      return
    }

    if (this.activeTab === 'combat') {
      const combat = this.project.combatProfiles[0]
      const attachedProps = this.host.get_attached_props?.() ?? []
      const workerBusy = this.activeWorkerAbort !== null
      const boneOptions = skeletonBones.map((b) =>
        `<option value="${this.escape_html(b.name)}" ${b.name === this.weaponConfirmState.parentBoneName ? 'selected' : ''}>${this.escape_html(b.name)}</option>`
      ).join('')
      const weaponSourceLabel = this.importedWeaponObject !== null
        ? `Imported: ${this.importedWeaponName}`
        : attachedProps.length > 0
          ? `Equipped: ${attachedProps.map((p) => p.name).join(', ')}`
          : 'None equipped (equip a prop or import a weapon GLB)'

      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Attachments, Traces &amp; Combat</strong>
          <div>Anchors: <strong>${this.project.attachments.length}</strong> | Traces: <strong>${combat?.traces.length ?? 0}</strong> | Hurtboxes: <strong>${combat?.hurtboxes.length ?? 0}</strong></div>
          <div>Weapon Source: <small>${this.escape_html(weaponSourceLabel)}</small></div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-fit-colliders" ${workerBusy ? 'disabled' : ''}>Auto-Fit Colliders (Worker A3)</button>
            ${this.pendingWorkerFallback === 'colliders' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-colliders">Run on Main Thread (Fallback)</button>' : ''}
            <button type="button" class="m2m-wb-btn" id="wb-import-weapon-btn">Import Weapon GLB</button>
            <input type="file" id="wb-import-weapon-input" accept=".glb,.gltf" style="display:none" />
          </div>
        </div>
        <div class="m2m-wb-card">
          <strong>Guided Weapon Preparation &amp; Confirm</strong>
          <div class="m2m-wb-row">
            <label>Bone <select id="wb-wp-bone" class="m2m-wb-btn">${boneOptions}</select></label>
            <label>Class
              <select id="wb-wp-class" class="m2m-wb-btn">
                <option value="sword" ${this.weaponConfirmState.weaponClass === 'sword' ? 'selected' : ''}>Sword</option>
                <option value="hammer" ${this.weaponConfirmState.weaponClass === 'hammer' ? 'selected' : ''}>Hammer</option>
                <option value="polearm" ${this.weaponConfirmState.weaponClass === 'polearm' ? 'selected' : ''}>Polearm</option>
                <option value="dagger" ${this.weaponConfirmState.weaponClass === 'dagger' ? 'selected' : ''}>Dagger</option>
              </select>
            </label>
          </div>
          <div class="m2m-wb-row">
            <label>Grip
              <input id="wb-wp-gx" type="number" step="0.02" value="${this.weaponConfirmState.grip[0]}" style="width:46px" />
              <input id="wb-wp-gy" type="number" step="0.02" value="${this.weaponConfirmState.grip[1]}" style="width:46px" />
              <input id="wb-wp-gz" type="number" step="0.02" value="${this.weaponConfirmState.grip[2]}" style="width:46px" />
            </label>
          </div>
          <div class="m2m-wb-row">
            <label>Tip
              <input id="wb-wp-tx" type="number" step="0.02" value="${this.weaponConfirmState.tip[0]}" style="width:46px" />
              <input id="wb-wp-ty" type="number" step="0.02" value="${this.weaponConfirmState.tip[1]}" style="width:46px" />
              <input id="wb-wp-tz" type="number" step="0.02" value="${this.weaponConfirmState.tip[2]}" style="width:46px" />
            </label>
            <label>Rad <input id="wb-wp-rad" type="number" min="0.02" max="0.6" step="0.02" value="${this.weaponConfirmState.radius}" style="width:48px" /></label>
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-prepare-weapon">Inspect Weapon Geometry</button>
            <button type="button" class="m2m-wb-btn primary" id="wb-confirm-weapon">Confirm Weapon Anchors</button>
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
          <div>Authored Contact Tracks: <strong>${this.project.contactTracks.length}</strong></div>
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
        <div class="m2m-wb-log">${this.escape_html(actorLines ? `${this.lastLog}\n${actorLines}` : this.lastLog)}</div>
      `
      this.bind_test_actions()
      return
    }

    const workerBusy = this.activeWorkerAbort !== null
    this.bodyEl.innerHTML = `
      <div class="m2m-wb-card">
        <strong>Automation Recipe (A1) &amp; Validation (A4)</strong>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-auto-analyze" ${workerBusy ? 'disabled' : ''}>Analyze (Worker)</button>
          ${this.pendingWorkerFallback === 'analyze' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-analyze">Run on Main Thread</button>' : ''}
          <button type="button" class="m2m-wb-btn" id="wb-auto-apply" ${this.lastProposal !== null ? '' : 'disabled'}>Apply Selected</button>
          <button type="button" class="m2m-wb-btn" id="wb-auto-undo" ${this.automation.can_undo() ? '' : 'disabled'}>Undo</button>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-auto-batch" ${workerBusy ? 'disabled' : ''}>Run Batch</button>
          <button type="button" class="m2m-wb-btn" id="wb-preflight-val">Preflight Validate (A4)</button>
          <button type="button" class="m2m-wb-btn" id="wb-cancel-auto-worker" ${workerBusy ? '' : 'disabled'}>Cancel</button>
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

  private read_tail_curve_from_form (parentBone: Bone): Vector3[] {
    const segInput = this.bodyEl?.querySelector<HTMLInputElement>('#wb-tail-segs')
    const lenInput = this.bodyEl?.querySelector<HTMLInputElement>('#wb-tail-len')
    const droopInput = this.bodyEl?.querySelector<HTMLInputElement>('#wb-tail-droop')
    const radInput = this.bodyEl?.querySelector<HTMLInputElement>('#wb-tail-rad')
    const dxInput = this.bodyEl?.querySelector<HTMLInputElement>('#wb-tail-dx')
    const dyInput = this.bodyEl?.querySelector<HTMLInputElement>('#wb-tail-dy')
    const dzInput = this.bodyEl?.querySelector<HTMLInputElement>('#wb-tail-dz')
    const tipCheckbox = this.bodyEl?.querySelector<HTMLInputElement>('#wb-tail-tip')
    const parentSelect = this.bodyEl?.querySelector<HTMLSelectElement>('#wb-tail-parent')

    this.tailFormState.parentBoneName = parentSelect?.value ?? parentBone.name
    this.tailFormState.segmentCount = Math.max(2, Math.min(12, Number(segInput?.value ?? this.tailFormState.segmentCount) || 4))
    this.tailFormState.lengthMeters = Math.max(0.2, Number(lenInput?.value ?? this.tailFormState.lengthMeters) || 0.9)
    this.tailFormState.droopMeters = Number(droopInput?.value ?? this.tailFormState.droopMeters) || 0
    this.tailFormState.influenceRadius = Math.max(0.08, Number(radInput?.value ?? this.tailFormState.influenceRadius) || 0.45)
    this.tailFormState.direction = [
      Number(dxInput?.value ?? this.tailFormState.direction[0]) || 0,
      Number(dyInput?.value ?? this.tailFormState.direction[1]) || 0,
      Number(dzInput?.value ?? this.tailFormState.direction[2]) || -1
    ]
    this.tailFormState.includeTerminalTipBone = tipCheckbox?.checked ?? this.tailFormState.includeTerminalTipBone

    parentBone.updateMatrixWorld(true)
    const origin = parentBone.getWorldPosition(new Vector3())
    const dir = new Vector3(...this.tailFormState.direction)
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1)
    dir.normalize()

    const L = this.tailFormState.lengthMeters
    const droop = this.tailFormState.droopMeters
    return [
      origin.clone().addScaledVector(dir, L * 0.1),
      origin.clone().addScaledVector(dir, L * 0.55).add(new Vector3(0, -droop * 0.45, 0)),
      origin.clone().addScaledVector(dir, L).add(new Vector3(0, -droop, 0))
    ]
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
      const selectedName = this.bodyEl?.querySelector<HTMLSelectElement>('#wb-tail-parent')?.value
      const parentBone = skel.bones.find((b) => b.name === selectedName) ??
        skel.bones.find((b) => /hips|pelvis/i.test(b.name)) ??
        skel.bones[0]
      const curvePoints = this.read_tail_curve_from_form(parentBone)
      try {
        const res = this.tailBuilder.create_tail(skel, meshes, this.registry, {
          parentBone,
          curvePoints,
          segmentCount: this.tailFormState.segmentCount,
          influenceRadiusMeters: this.tailFormState.influenceRadius,
          includeTerminalTipBone: this.tailFormState.includeTerminalTipBone
        })
        this.sync_from_host()
        this.log(`Created tail "${res.chainDefinition.label}" (${res.createdBones.length} bones, ${res.affectedVertexCount} vertices weighted).`)
      } catch (err) {
        this.log(`Tail skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    this.bodyEl?.querySelector('#wb-resample-tail')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      const chain = this.tailBuilder.get_chains()[0]
      if (meshes.length === 0 || chain === undefined) return
      const skel = meshes[0].skeleton
      const firstBone = this.registry.get_bone_by_id(chain.boneIds[0])
      const parentBone = (firstBone?.parent as Bone | null) ?? skel.bones[0]
      const curvePoints = this.read_tail_curve_from_form(parentBone)
      try {
        const res = this.tailBuilder.resample_tail(
          chain.chainId,
          this.tailFormState.segmentCount,
          curvePoints,
          this.tailFormState.influenceRadius,
          skel,
          meshes,
          this.registry
        )
        this.sync_from_host()
        this.log(`Resampled tail to ${res.deformingBoneIds.length} segment(s).`)
      } catch (err) {
        this.log(`Resample failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    this.bodyEl?.querySelector('#wb-delete-tail')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      const chain = this.tailBuilder.get_chains()[0]
      if (meshes.length === 0 || chain === undefined) return
      if (this.tailBuilder.delete_tail(chain.chainId, meshes[0].skeleton, meshes, this.registry)) {
        this.sync_from_host()
        this.log(`Deleted tail "${chain.label}".`)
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

    this.bodyEl?.querySelector('#wb-cancel-worker')?.addEventListener('click', () => {
      this.activeWorkerAbort?.abort()
      this.activeWorkerAbort = null
      this.log('Cancelled worker contact analysis job.')
    })

    const runContactJob = (allowMainThreadFallback: boolean): void => {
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
      const workerInput = ContactAnalyzer.build_worker_input({
        clip,
        clipId: clipId!,
        skeleton: skel,
        registry: this.registry,
        restPose,
        profile,
        existingTracks: this.project.contactTracks
      })

      const ac = new AbortController()
      this.activeWorkerAbort = ac
      this.pendingWorkerFallback = null
      this.render()

      void AutomationWorkerClient.analyze_contacts(workerInput, { signal: ac.signal, allowMainThreadFallback })
        .then((out) => {
          this.activeWorkerAbort = null
          this.pendingWorkerFallback = null
          for (const tr of out.tracks) {
            const idx = this.project.contactTracks.findIndex((t) => t.clipId === tr.clipId && t.limbId === tr.limbId)
            if (idx >= 0) this.project.contactTracks[idx] = tr
            else this.project.contactTracks.push(tr)
          }
          this.log(`Worker analyzed ${out.tracks.length} contact track(s) [${workerInput.interpretation}, speed=${workerInput.suggestedTravelSpeedMps} m/s, slip=${out.beforeSlipMeters}m -> ${out.afterSlipMeters}m].`)
        })
        .catch((err) => {
          this.activeWorkerAbort = null
          if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
            this.pendingWorkerFallback = 'contacts'
            this.log(`Worker failed (${err.message}). Click "Run on Main Thread (Fallback)" to execute explicitly.`)
            return
          }
          this.log(err instanceof Error ? err.message : String(err))
        })
    }

    this.bodyEl?.querySelector('#wb-detect-contacts')?.addEventListener('click', () => {
      runContactJob(false)
    })
    this.bodyEl?.querySelector('#wb-fallback-contacts')?.addEventListener('click', () => {
      runContactJob(true)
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
      this.lastBakedClip = result.bakedClip
      this.project.bakes.push(result.record)
      this.log(`Baked "${result.bakedClip.name}" (${result.bakedClip.tracks.length} tracks, endpointErr=${result.record.endpointErrorMax}m). Ready to download as GLB or FBX.`)
    })

    this.bodyEl?.querySelector('#wb-download-baked-glb')?.addEventListener('click', () => {
      if (this.lastBakedClip === null || this.host.export_baked_clip === undefined) return
      void this.host.export_baked_clip(this.lastBakedClip, 'glb', this.lastBakedClip.name)
        .then(() => { this.log(`Exported baked GLB "${this.lastBakedClip!.name}.glb".`) })
        .catch((err) => { this.log(`GLB export error: ${err instanceof Error ? err.message : String(err)}`) })
    })

    this.bodyEl?.querySelector('#wb-download-baked-fbx')?.addEventListener('click', () => {
      if (this.lastBakedClip === null || this.host.export_baked_clip === undefined) return
      void this.host.export_baked_clip(this.lastBakedClip, 'fbx', this.lastBakedClip.name)
        .then(() => { this.log(`Exported baked FBX "${this.lastBakedClip!.name}.fbx".`) })
        .catch((err) => { this.log(`FBX export error: ${err instanceof Error ? err.message : String(err)}`) })
    })
  }

  private resolve_active_weapon_object (): { object: Object3D, name: string, parentBone: Bone | null } | null {
    if (this.importedWeaponObject !== null) {
      const skel = this.host.get_active_skinned_meshes()[0]?.skeleton
      const bone = skel?.bones.find((b) => b.name === this.weaponConfirmState.parentBoneName) ?? null
      return { object: this.importedWeaponObject, name: this.importedWeaponName || 'imported_weapon', parentBone: bone }
    }
    const attached = this.host.get_attached_props?.() ?? []
    if (attached.length > 0) {
      const first = attached[0]
      return { object: first.object, name: first.name, parentBone: first.parentBone }
    }
    return null
  }

  private bind_combat_actions (): void {
    const runColliderJob = (allowMainThreadFallback: boolean): void => {
      const meshes = this.host.get_active_skinned_meshes()
      if (meshes.length === 0) {
        this.log('Load a skinned mesh first.')
        return
      }
      const workerInput = ColliderFitter.build_worker_input({
        meshes,
        skeleton: meshes[0].skeleton,
        registry: this.registry
      })
      const ac = new AbortController()
      this.activeWorkerAbort = ac
      this.pendingWorkerFallback = null
      this.render()

      void AutomationWorkerClient.fit_colliders(workerInput, { signal: ac.signal, allowMainThreadFallback })
        .then((out) => {
          this.activeWorkerAbort = null
          this.pendingWorkerFallback = null
          if (this.project.combatProfiles[0] !== undefined) {
            this.project.combatProfiles[0].hurtboxes = out.hurtboxes
          }
          if (this.project.secondaryMotionProfiles[0]?.chains[0] !== undefined) {
            this.project.secondaryMotionProfiles[0].chains[0].colliders = out.secondaryColliders
          }
          this.log(`Worker fitted ${out.hurtboxes.length} hurtbox(es), ${out.secondaryColliders.length} collider(s), ${out.anatomicalTraces.length} anatomical trace(s).`)
        })
        .catch((err) => {
          this.activeWorkerAbort = null
          if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
            this.pendingWorkerFallback = 'colliders'
            this.log(`Worker failed (${err.message}). Click "Run on Main Thread (Fallback)" to execute explicitly.`)
            return
          }
          this.log(err instanceof Error ? err.message : String(err))
        })
    }

    this.bodyEl?.querySelector('#wb-fit-colliders')?.addEventListener('click', () => {
      runColliderJob(false)
    })
    this.bodyEl?.querySelector('#wb-fallback-colliders')?.addEventListener('click', () => {
      runColliderJob(true)
    })

    const fileInput = this.bodyEl?.querySelector<HTMLInputElement>('#wb-import-weapon-input')
    this.bodyEl?.querySelector('#wb-import-weapon-btn')?.addEventListener('click', () => {
      fileInput?.click()
    })
    fileInput?.addEventListener('change', () => {
      const file = fileInput.files?.[0]
      if (file === undefined) return
      void file.arrayBuffer().then(async (buf) => {
        const loader = new GLTFLoader()
        const gltf = await loader.parseAsync(buf, '')
        this.importedWeaponObject = gltf.scene
        this.importedWeaponName = file.name.replace(/\.[^.]+$/, '')
        const meshes = this.host.get_active_skinned_meshes()
        const skel = meshes[0]?.skeleton
        const bone = skel?.bones.find((b) => b.name === this.weaponConfirmState.parentBoneName) ??
          skel?.bones.find((b) => /right.*hand|hand.*r/i.test(b.name)) ??
          skel?.bones[0]
        if (bone !== undefined) {
          bone.add(gltf.scene)
          this.weaponConfirmState.parentBoneName = bone.name
        }
        this.log(`Imported weapon "${file.name}". Click "Inspect Weapon Geometry" to compute grip & tip anchors.`)
      }).catch((err) => {
        this.log(`Weapon import failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    })

    this.bodyEl?.querySelector('#wb-prepare-weapon')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      if (meshes.length === 0) {
        this.log('Load a rigged character first.')
        return
      }
      const weapon = this.resolve_active_weapon_object()
      if (weapon === null) {
        this.log('No weapon equipped or imported. Attach a prop in the Props dock or click "Import Weapon GLB" first.')
        return
      }

      const skel = meshes[0].skeleton
      const selectedBoneName = this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wp-bone')?.value ?? weapon.parentBone?.name
      const hand = skel.bones.find((b) => b.name === selectedBoneName) ?? weapon.parentBone ?? skel.bones[0]
      const weaponClass = (this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wp-class')?.value ?? 'sword') as WeaponPreparationProposal['weaponClass']
      const clipId = this.host.get_current_clip_id()
      const clip = clipId !== null ? this.host.get_active_clips().get(clipId) : undefined

      try {
        const prep = ColliderFitter.prepare_weapon({
          weaponMesh: weapon.object,
          weaponId: weapon.name,
          weaponClass,
          parentBoneId: this.registry.get_bone_id(hand) ?? hand.name,
          parentBoneName: hand.name,
          sampleClip: clip,
          skeleton: skel,
          registry: this.registry,
          restPose: PoseAdapter.capture_rest_pose(skel, this.registry)
        })
        this.lastWeaponProposal = prep
        this.weaponConfirmState = {
          weaponClass,
          parentBoneName: hand.name,
          grip: [...prep.gripAnchor.localTransform.position],
          tip: [...prep.tipAnchor.localTransform.position],
          radius: prep.traceDefinition.radiusMeters
        }
        this.log(`Inspected "${weapon.name}" (${prep.traceDefinition.spatialSamples} spheres, axis=[${prep.principalAxisLocal.join(',')}], ${prep.suggestedAttackWindows.length} suggested window(s)). Adjust grip/tip if needed and click Confirm.`)
      } catch (err) {
        this.log(`Inspect weapon failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    this.bodyEl?.querySelector('#wb-confirm-weapon')?.addEventListener('click', () => {
      const meshes = this.host.get_active_skinned_meshes()
      if (meshes.length === 0) return
      const skel = meshes[0].skeleton
      const boneName = this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wp-bone')?.value ?? this.weaponConfirmState.parentBoneName
      const bone = skel.bones.find((b) => b.name === boneName) ?? skel.bones[0]
      const boneId = this.registry.get_bone_id(bone) ?? bone.name

      const grip: [number, number, number] = [
        Number(this.bodyEl?.querySelector<HTMLInputElement>('#wb-wp-gx')?.value ?? 0) || 0,
        Number(this.bodyEl?.querySelector<HTMLInputElement>('#wb-wp-gy')?.value ?? 0) || 0,
        Number(this.bodyEl?.querySelector<HTMLInputElement>('#wb-wp-gz')?.value ?? 0) || 0
      ]
      const tip: [number, number, number] = [
        Number(this.bodyEl?.querySelector<HTMLInputElement>('#wb-wp-tx')?.value ?? 0) || 0,
        Number(this.bodyEl?.querySelector<HTMLInputElement>('#wb-wp-ty')?.value ?? 0.85) || 0,
        Number(this.bodyEl?.querySelector<HTMLInputElement>('#wb-wp-tz')?.value ?? 0) || 0
      ]
      const radius = Math.max(0.02, Number(this.bodyEl?.querySelector<HTMLInputElement>('#wb-wp-rad')?.value ?? 0.12) || 0.12)

      this.weaponConfirmState = {
        weaponClass: (this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wp-class')?.value ?? 'sword') as WeaponPreparationProposal['weaponClass'],
        parentBoneName: bone.name,
        grip,
        tip,
        radius
      }

      const gripAnchor = EquipmentManager.create_anchor({
        anchorId: 'anc_main_grip',
        label: 'Confirmed Weapon Grip',
        parentBoneId: boneId,
        exportBoneName: bone.name,
        semanticRole: 'main-hand',
        position: grip
      })
      const tipAnchor = EquipmentManager.create_anchor({
        anchorId: 'anc_main_tip',
        label: 'Confirmed Weapon Tip',
        parentBoneId: boneId,
        exportBoneName: bone.name,
        semanticRole: 'weapon-tip',
        position: tip
      })

      this.project.attachments = [gripAnchor, tipAnchor]
      this.equipment.set_anchors(this.project.attachments)

      if (this.project.combatProfiles[0] !== undefined) {
        const len = new Vector3(...grip).distanceTo(new Vector3(...tip))
        this.project.combatProfiles[0].traces = [
          {
            traceId: 'tr_main_weapon',
            label: `${this.lastWeaponProposal?.weaponClass ?? 'Weapon'} Trace`,
            startAnchorId: gripAnchor.anchorId,
            endAnchorId: tipAnchor.anchorId,
            shapeType: 'swept-sphere',
            radiusMeters: radius,
            spatialSamples: Math.max(3, Math.min(10, Math.ceil(len / (radius * 1.5)))),
            maxTemporalSubsteps: 8,
            maxArcAngleRadians: 0.22,
            repeatPolicy: 'once-per-strike',
            rearmIntervalSeconds: 0.25,
            respectEnvironmentOcclusion: true
          }
        ]
      }
      this.log(`Confirmed weapon anchors on "${bone.name}" (radius=${radius}m).`)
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
      this.overlayPool.group.visible = this.showDiagnostics3D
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

    this.bodyEl?.querySelector('#wb-cancel-auto-worker')?.addEventListener('click', () => {
      this.activeWorkerAbort?.abort()
      this.activeWorkerAbort = null
      this.log('Cancelled worker automation job.')
    })

    const runAnalyzeJob = (allowMainThreadFallback: boolean): void => {
      try {
        const ctx = buildContext()
        const ac = new AbortController()
        this.activeWorkerAbort = ac
        this.pendingWorkerFallback = null
        this.render()
        void this.automation.preview_async(ctx, this.activeRecipe, ac.signal, allowMainThreadFallback)
          .then((proposal) => {
            this.activeWorkerAbort = null
            this.pendingWorkerFallback = null
            this.lastProposal = proposal
            this.log(`Worker preview ready: ${proposal.contactAnalyses.length} clip analyses, score=${proposal.preflightValidation?.score ?? 100}.`)
          })
          .catch((err) => {
            this.activeWorkerAbort = null
            if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
              this.pendingWorkerFallback = 'analyze'
              this.log(`Worker failed (${err.message}). Click "Run on Main Thread" to execute explicitly.`)
              return
            }
            this.log(err instanceof Error ? err.message : String(err))
          })
      } catch (err) {
        this.log(err instanceof Error ? err.message : String(err))
      }
    }

    this.bodyEl?.querySelector('#wb-auto-analyze')?.addEventListener('click', () => {
      runAnalyzeJob(false)
    })
    this.bodyEl?.querySelector('#wb-fallback-analyze')?.addEventListener('click', () => {
      runAnalyzeJob(true)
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
        const ac = new AbortController()
        this.activeWorkerAbort = ac
        this.render()
        void this.automation.batch({
          context: ctx,
          recipe: this.activeRecipe,
          itemClipIds: clipIds,
          signal: ac.signal
        }).then(({ report, updatedProject }) => {
          this.activeWorkerAbort = null
          this.project = updatedProject
          this.log(`Batch finished: ${report.successCount} ok, ${report.failureCount} failed, score=${report.validationScore}.`)
        }).catch((err) => {
          this.activeWorkerAbort = null
          this.log(err instanceof Error ? err.message : String(err))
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
      } catch (err) {
        this.log(err instanceof Error ? err.message : String(err))
      }
    })

    const buildAssetsForPackage = async (): Promise<Map<string, Uint8Array>> => {
      const blobs = new Map<string, Uint8Array>()
      const extraClips = this.lastBakedClip !== null ? [this.lastBakedClip] : []
      const glbBytes = await this.host.build_character_glb_bytes?.(extraClips)
      if (glbBytes !== null && glbBytes !== undefined && glbBytes.byteLength > 0) {
        blobs.set('character.glb', glbBytes)
        const hash = compute_content_hash(`${glbBytes.byteLength}_${this.project.rigs[0]?.rigId ?? 'rig'}`)
        const existingIdx = this.project.assets.findIndex((a) => a.assetId === 'char_main')
        const entry = {
          assetId: 'char_main',
          kind: 'character' as const,
          path: 'character.glb',
          format: 'glb' as const,
          hash,
          rigId: this.project.rigs[0]?.rigId
        }
        if (existingIdx >= 0) this.project.assets[existingIdx] = entry
        else this.project.assets.push(entry)
      }
      return blobs
    }

    this.bodyEl?.querySelector('#wb-save-project')?.addEventListener('click', () => {
      void buildAssetsForPackage()
        .then((blobs) => ProjectArchive.pack(this.project, blobs))
        .then((bytes) => {
          this.trigger_download(bytes, `${this.project.name.replace(/\s+/g, '_')}.m2m.zip`, 'application/zip')
          this.log(`Saved .m2m.zip (${bytes.byteLength} bytes).`)
        })
        .catch((err) => {
          this.log(`Save failed: ${err instanceof Error ? err.message : String(err)}`)
        })
    })

    this.bodyEl?.querySelector('#wb-export-player')?.addEventListener('click', () => {
      void buildAssetsForPackage()
        .then((blobs) => PortablePlayerPackager.export_package(this.project, {
          recordedInputs: this.playtest.get_recorded_frames(),
          assetBlobs: blobs
        }))
        .then((bytes) => {
          this.trigger_download(bytes, `${this.project.name.replace(/\s+/g, '_')}_player.zip`, 'application/zip')
          this.log(`Exported standalone 3D playable package (${bytes.byteLength} bytes, character.glb=${this.project.assets.some((a) => a.kind === 'character') ? 'included' : 'fallback'}). Serve over HTTP to launch.`)
        })
        .catch((err) => {
          this.log(`Package export failed: ${err instanceof Error ? err.message : String(err)}`)
        })
    })
  }

  private map_contact_tracks_for_actor (
    sourceProfile: RigCapabilityProfile,
    targetProfile: RigCapabilityProfile,
    clipId: string
  ): Map<string, ContactTrack> {
    const out = new Map<string, ContactTrack>()
    const matching = this.project.contactTracks.filter((t) => t.clipId === clipId)
    const tracksToUse = matching.length > 0 ? matching : this.project.contactTracks

    for (const track of tracksToUse) {
      const direct = targetProfile.supportLimbs.find((l) => l.limbId === track.limbId)
      if (direct !== undefined) {
        out.set(direct.limbId, { ...track })
        continue
      }
      const sourceLimb = sourceProfile.supportLimbs.find((l) => l.limbId === track.limbId)
      if (sourceLimb?.exportAlias !== undefined) {
        const aliasMatch = targetProfile.supportLimbs.find((l) => l.exportAlias === sourceLimb.exportAlias)
        if (aliasMatch !== undefined) {
          out.set(aliasMatch.limbId, { ...track, limbId: aliasMatch.limbId })
        }
      }
    }
    return out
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

    const playerContacts = this.map_contact_tracks_for_actor(profile, profile, defaultClipId)
    const targetContacts = this.map_contact_tracks_for_actor(profile, targetProfile, defaultClipId)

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
        contactTracks: playerContacts,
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
        contactTracks: targetContacts,
        defaultClipId
      }
    ])

    const scene = this.host.get_scene()
    if (!scene.children.includes(this.overlayPool.group)) {
      scene.add(this.overlayPool.group)
    }
    this.testModeActive = true
    this.log(`Test Mode launched (2 actors, playerContacts=${playerContacts.size}, targetContacts=${targetContacts.size}).`)
  }

  private update_3d_diagnostics (): void {
    if (!this.showDiagnostics3D) {
      this.overlayPool.group.visible = false
      return
    }
    this.overlayPool.group.visible = true
    const diag = this.playtest.get_diagnostics()
    this.overlayPool.update(diag.traceSamples, diag.plantedAnchors)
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
