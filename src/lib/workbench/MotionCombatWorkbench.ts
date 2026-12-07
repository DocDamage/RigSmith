import {
  type AnimationClip,
  type Bone,
  type Object3D,
  type Scene,
  Skeleton,
  type SkinnedMesh,
  Vector3
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { AnimationBaker } from '../animation-bake/AnimationBaker.ts'
import { NonDestructiveAnimationStack } from '../animation-editor/NonDestructiveAnimationStack.ts'
import { AnimationRepairAssistant, type AnimationQualityReport } from '../asset-analysis/AnimationRepairAssistant.ts'
import { ColliderFitter, type WeaponPreparationProposal } from '../asset-analysis/ColliderFitter.ts'
import { ContactAnalyzer } from '../asset-analysis/ContactAnalyzer.ts'
import { AssetValidator } from '../asset-validation/AssetValidator.ts'
import { UniversalExportCenter, type UniversalExportInspectionReport, type UniversalExportPreset } from '../asset-validation/UniversalExportCenter.ts'
import { AutomationEngine, type AutomationProposal, compute_content_hash, create_default_automation_recipe } from '../automation/AutomationEngine.ts'
import { AutomationWorkerClient, WorkerExecutionError } from '../automation/AutomationWorkerClient.ts'
import { CombatAuthoringGraph, type CombatAnalysisReport, HitboxDebugRecorder } from '../combat/CombatAuthoringGraph.ts'
import { EquipmentManager } from '../combat/EquipmentManager.ts'
import { GAIT_PRESETS, LocomotionSystem, type MovementCalibrationResult, type QuadrupedGaitPreset } from '../locomotion/LocomotionSystem.ts'
import { MotionMatchingEngine } from '../motion-matching/MotionMatchingEngine.ts'
import { MotionRuntime } from '../motion-runtime/MotionRuntime.ts'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { DiagnosticOverlayPool } from '../playtest/DiagnosticOverlayPool.ts'
import { MultiCharacterStudio } from '../playtest/MultiCharacterStudio.ts'
import { PlaytestRunner, create_default_test_obstacles } from '../playtest/PlaytestRunner.ts'
import { ProjectArchive } from '../project/ProjectArchive.ts'
import { resolve_character_asset } from '../project/ProjectRigReferences.ts'
import {
  type ActionDefinition,
  type CombatProfile,
  type ContactTrack,
  type MotionProject,
  type ReplayInputFrame,
  type RigCapabilityProfile,
  type TargetBehaviorType,
  type TestScenario,
  create_default_motion_project
} from '../project/ProjectSchema.ts'
import { BoneChainEditor } from '../rigging/BoneChainEditor.ts'
import { type AnatomyAnalysisReport, CharacterAnatomyAnalyzer } from '../rigging/CharacterAnatomyAnalyzer.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { collect_skin_bones, RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { TailBuilder } from '../rigging/TailBuilder.ts'
import { ProceduralWingTailSystem, type TailBehaviorPreset, type WingFlightMode } from '../secondary-motion/ProceduralWingTailSystem.ts'
import { has_rig_project_data, merge_rig_project, split_rig_project } from './WorkbenchRigProject.ts'
import { ClipOwnershipRegistry, type OwnershipRig, type UnassignedClip } from './ClipOwnership.ts'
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
  export_baked_clip?: (clip: AnimationClip, format: 'glb' | 'fbx', fileName: string, meshes?: SkinnedMesh[]) => Promise<void>
  build_character_glb_bytes?: (clips: AnimationClip[], meshes: SkinnedMesh[]) => Promise<Uint8Array | null>
}

type WorkbenchTab = 'rig' | 'editor' | 'contacts' | 'combat' | 'test' | 'auto'

interface ArchivedCharacter {
  root: Object3D
  meshes: SkinnedMesh[]
  clips: Map<string, AnimationClip>
}

function create_rig_editor (registry = new RigIdentityRegistry()) {
  return {
    meshes: [] as SkinnedMesh[],
    skeleton: new Skeleton(),
    pendingWorkerFallback: null as 'contacts' | 'colliders' | 'analyze' | null,
    label: '',
    initialized: false,
    registry,
    tailBuilder: new TailBuilder(),
    boneEditor: new BoneChainEditor(),
    equipment: new EquipmentManager(),
    motionMatching: new MotionMatchingEngine(),
    automation: new AutomationEngine(),
    activeRecipe: create_default_automation_recipe(),
    lastProposal: null as AutomationProposal | null,
    lastBakedClip: null as AnimationClip | null,
    lastAnatomyReport: null as AnatomyAnalysisReport | null,
    selectedEditBoneName: '',
    animationStacks: new Map<string, NonDestructiveAnimationStack>(),
    lastQualityReport: null as AnimationQualityReport | null,
    lastCalibration: null as MovementCalibrationResult | null,
    selectedGaitPreset: 'biped-walk' as QuadrupedGaitPreset,
    calibrationTargetSpeedMps: 1.6,
    combatGraph: new CombatAuthoringGraph(),
    lastCombatAnalysis: null as CombatAnalysisReport | null,
    wingMode: 'flap' as WingFlightMode,
    wingSpanMeters: (2.2) as number,
    wingFreqHz: 1.6,
    manualWingLeftBoneName: '',
    manualWingRightBoneName: '',
    tailPreset: 'idle-sway' as TailBehaviorPreset,
    locomotionMode: 'clip' as 'clip' | 'motion-matching',
    importedWeaponObject: null as Object3D | null,
    importedWeaponName: '',
    lastWeaponProposal: null as WeaponPreparationProposal | null,
    weaponConfirmState: {
      weaponClass: 'sword' as WeaponPreparationProposal['weaponClass'],
      parentBoneName: '',
      grip: [0, 0, 0] as [number, number, number],
      tip: [0, 0.85, 0] as [number, number, number],
      radius: 0.12
    },
    tailFormState: {
      parentBoneName: '',
      segmentCount: 4,
      influenceRadius: 0.45,
      lengthMeters: 0.9,
      droopMeters: 0.12,
      direction: [0, 0, -1] as [number, number, number],
      includeTerminalTipBone: true
    },
  }
}

type RigEditorContext = ReturnType<typeof create_rig_editor>

/**
 * Contextual Motion & Combat Workbench UI controller.
 * Unifies Universal Rig Intelligence, Non-destructive Animation Editor,
 * Advanced Foot IK & Locomotion, Visual Combat Authoring & Hitbox Debugger,
 * Procedural Wings & Tails, Animation Repair Assistant, Multi-Character Studio,
 * Motion Matching, A1-A4 Automation, and Universal Export Validation.
 */
export class MotionCombatWorkbench {
  private readonly host: WorkbenchHostAdapter
  private project: MotionProject = create_default_motion_project('Mesh2Motion Project')
  private editor = create_rig_editor()
  private readonly editors = new Map<string, RigEditorContext>()
  private otherRigs: MotionProject | null = null
  private exportInProgress = false
  private archivedAssets = new Map<string, Uint8Array>()
  private archivedCharacters: ArchivedCharacter[] = []
  private readonly clipOwnership = new ClipOwnershipRegistry()
  private readonly world = new WorldCollisionBackend(create_default_test_obstacles())
  private readonly runtime = new MotionRuntime(this.world)
  private readonly playtest = new PlaytestRunner(this.runtime)
  private readonly studio = new MultiCharacterStudio()
  private readonly hitboxDebugger = new HitboxDebugRecorder()
  private exportPreset: UniversalExportPreset = 'standalone-player'
  private lastExportInspection: UniversalExportInspectionReport | null = null

  private activeWorkerAbort: AbortController | null = null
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
    for (const character of this.archivedCharacters) character.root.removeFromParent()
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
        <div class="m2m-wb-row" id="wb-character-picker" hidden>
          <label for="wb-active-character">Active character</label>
          <select id="wb-active-character"></select>
        </div>
        <section class="m2m-wb-card" id="wb-clip-ownership" hidden aria-label="Animation clip ownership"></section>
        <div class="m2m-wb-tabs" role="tablist">
          <button type="button" class="m2m-wb-tab is-active" data-wb-tab="rig">Rig &amp; AI</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="editor">Anim Editor</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="contacts">Locomotion</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="combat">Combat Graph</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="test">Studio &amp; Test</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="auto">Export &amp; Auto</button>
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

    dock.querySelector<HTMLSelectElement>('#wb-active-character')?.addEventListener('change', (event) => {
      const editor = this.editors.get((event.target as HTMLSelectElement).value)
      if (editor === undefined || this.activeWorkerAbort !== null || this.exportInProgress) return
      this.testModeActive = false
      this.overlayPool.update([], [])
      this.activate_editor(editor)
      this.render()
    })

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
    const summaries = this.playtest.advance_live(deltaSeconds)
    for (const s of summaries) {
      if (s.combatEvents.length > 0) {
        this.hitboxDebugger.record_events(s.tick, s.simulationTime, s.combatEvents)
      }
    }
    this.update_3d_diagnostics()
  }

  public get_runtime (): MotionRuntime {
    return this.runtime
  }

  public get_project (): MotionProject {
    return this.otherRigs === null || !has_rig_project_data(this.otherRigs)
      ? this.project
      : merge_rig_project(this.project, this.otherRigs, this.editor.registry.get_rig_id())
  }

  public set_project (project: MotionProject, assets = new Map<string, Uint8Array>(), characters: ArchivedCharacter[] = []): void {
    this.activeWorkerAbort?.abort()
    this.activeWorkerAbort = null
    this.testModeActive = false
    this.runtime.clear_actors()
    for (const character of this.archivedCharacters) character.root.removeFromParent()
    this.archivedCharacters = characters
    for (const character of characters) this.host.get_scene().add(character.root)
    for (const pair of this.studio.list_paired_interactions()) this.studio.remove_paired_interaction(pair.interactionId)
    for (const slot of this.studio.list_characters()) this.studio.remove_character(slot.actorId)
    this.editors.clear()
    this.editor = create_rig_editor()
    this.otherRigs = null
    this.archivedAssets = assets
    this.project = project
    this.clipOwnership.reset(project)
    this.sync_from_host()
    this.render()
  }

  /**
   * Reconstructs all in-memory editor subsystems from a loaded/restored MotionProject
   * before any host synchronization runs, preserving saved chains, stacks, graphs, and anchors.
   */
  public hydrate_from_project (project: MotionProject): void {
    const savedChains = project.secondaryMotionProfiles[0]?.chains ?? []
    this.editor.tailBuilder.set_chains(savedChains)

    this.editor.equipment.set_anchors(project.attachments)

    this.editor.animationStacks.clear()
    for (const stackData of project.animationStacks ?? []) {
      this.editor.animationStacks.set(stackData.targetClipId, new NonDestructiveAnimationStack(stackData.targetClipId, stackData))
    }

    if (project.combatGraphs !== undefined && project.combatGraphs.length > 0) {
      this.editor.combatGraph = new CombatAuthoringGraph(project.combatGraphs[0])
    } else if (project.combatProfiles.length > 0) {
      this.editor.combatGraph = CombatAuthoringGraph.from_combat_profile(project.combatProfiles[0])
    }

    this.editor.lastAnatomyReport = project.anatomyReports?.[0] ?? null

    if (project.wingProfiles !== undefined && project.wingProfiles.length > 0) {
      const leftWing = project.wingProfiles.find((w) => w.side === 'left')
      const rightWing = project.wingProfiles.find((w) => w.side === 'right')
      if (leftWing !== undefined) {
        const boneName = project.rigs[0]?.bones.find((b) => b.boneId === leftWing.shoulderBoneId)?.name
        if (boneName !== undefined) this.editor.manualWingLeftBoneName = boneName
      }
      if (rightWing !== undefined) {
        const boneName = project.rigs[0]?.bones.find((b) => b.boneId === rightWing.shoulderBoneId)?.name
        if (boneName !== undefined) this.editor.manualWingRightBoneName = boneName
      }
    }

    for (const pair of project.pairedInteractions ?? []) {
      this.studio.add_paired_interaction(pair)
    }
  }

  private sync_animation_stacks_to_project (): void {
    const existing = [...(this.project.animationStacks ?? [])]
    const byClip = new Map(existing.map((s) => [s.targetClipId, s]))
    for (const [clipId, stack] of this.editor.animationStacks.entries()) {
      const data = stack.export_data()
      if (data.layers.length > 0 || byClip.has(clipId) || this.get_editor_clips().has(clipId)) byClip.set(clipId, data)
    }
    this.project.animationStacks = Array.from(byClip.values())
  }

  /**
   * Clips owned by one character. Archived characters carry their own clips; host-library clips
   * use explicit ownership bindings so characters sharing joint names never trade clips.
   */
  private get_editor_clips (editor = this.editor): Map<string, AnimationClip> {
    const archived = this.archivedCharacters.find((character) => character.meshes.some((mesh) => editor.meshes.includes(mesh)))
    if (archived !== undefined) return archived.clips
    return this.clipOwnership.clips_for_rig(editor.registry.get_rig_id(), this.host.get_active_clips(), this.ownership_rigs())
  }

  private ownership_rigs (): OwnershipRig[] {
    return Array.from(this.editors, ([rigId, editor]) => ({
      rigId,
      targetNames: new Set([...editor.skeleton.bones.map((bone) => bone.name), ...editor.meshes.map((mesh) => mesh.name)])
    }))
  }

  /** Host-library clips that no loaded character owns; always empty for archived characters. */
  private get_unassigned_clips (): UnassignedClip[] {
    if (this.archivedCharacters.length > 0) return []
    return this.clipOwnership.unassigned(this.host.get_active_clips(), this.ownership_rigs())
  }

  private get_editor_clip_id (): string | null {
    const current = this.host.get_current_clip_id()
    const clips = this.get_editor_clips()
    return current !== null && clips.has(current) ? current : clips.keys().next().value ?? null
  }

  private activate_editor (editor: RigEditorContext): void {
    const full = this.otherRigs === null ? this.project
      : merge_rig_project(this.project, this.otherRigs, this.editor.registry.get_rig_id())
    this.editor = editor
    const rigId = editor.registry.get_rig_id()
    this.project = split_rig_project(full, rigId, true)
    this.otherRigs = split_rig_project(full, rigId, false)
    if (!editor.initialized) this.hydrate_from_project(this.project)
  }

  public sync_from_host (): void {
    if (this.exportInProgress || this.activeWorkerAbort !== null) return
    const groups: Array<{ meshes: SkinnedMesh[], bones: Set<Bone> }> = []
    const loadedMeshes = this.archivedCharacters.length > 0
      ? this.archivedCharacters.flatMap((character) => character.meshes)
      : this.host.get_active_skinned_meshes()
    for (const mesh of loadedMeshes) {
      const bones = collect_skin_bones([mesh])
      const shared = groups.filter((group) => Array.from(bones).some((bone) => group.bones.has(bone)))
      const first = shared[0]
      if (first === undefined) groups.push({ meshes: [mesh], bones })
      else {
        first.meshes.push(mesh)
        for (const bone of bones) first.bones.add(bone)
        for (const group of shared.slice(1)) {
          first.meshes.push(...group.meshes)
          for (const bone of group.bones) first.bones.add(bone)
          groups.splice(groups.indexOf(group), 1)
        }
      }
    }
    const saved = this.get_project().rigs
    const previous = this.editor
    const available = new Map<string, RigEditorContext>()
    const nominations = groups.map(({ meshes, bones }) => {
      const known = Array.from(this.editors).filter(([, editor]) => editor.meshes.some((mesh) => meshes.includes(mesh)))
      if (known.length === 1) return known[0][0]
      const tags = new Set(meshes.map((mesh) => mesh.userData.m2mRigId as string | undefined).filter((id) => id !== undefined))
      if (tags.size === 1) {
        const taggedId = Array.from(tags)[0]!
        if (this.editors.has(taggedId) || saved.some((rig) => rig.rigId === taggedId)) return taggedId
      }
      const names = new Set(Array.from(bones, (bone) => bone.name))
      const ranked = saved.map((rig) => {
        const matching = rig.bones.filter((bone) => names.has(bone.name) || names.has(rig.exportNameMap[bone.boneId])).length
        const meshNames = rig.skins.filter((skin) => meshes.some((mesh) => mesh.name !== '' && mesh.name === skin.meshName)).length
        return { rigId: rig.rigId, score: matching / Math.max(rig.bones.length, names.size, 1) + 0.2 * Math.min(meshNames, 1) }
      }).sort((a, b) => b.score - a.score)
      return ranked[0]?.score >= 0.65 && ranked[0].score - (ranked[1]?.score ?? 0) >= 0.15 ? ranked[0].rigId : undefined
    })
    groups.forEach(({ meshes }, index) => {
      const nominated = nominations[index]
      const id = nominated !== undefined && nominations.filter((candidate) => candidate === nominated).length === 1
        ? nominated
        : undefined
      const data = saved.find((rig) => rig.rigId === id)
      const editor = (id !== undefined ? this.editors.get(id) : undefined) ??
        create_rig_editor(new RigIdentityRegistry(id, data?.skeletonType ?? this.host.get_skeleton_type()))
      const oldMeshes = editor.meshes
      editor.meshes = [...meshes].sort((a, b) => b.skeleton.bones.length - a.skeleton.bones.length)
      editor.label = editor.label || meshes.find((mesh) => mesh.name !== '')?.name || `Character ${index + 1}`
      if (oldMeshes.length > 0 && !oldMeshes.some((mesh) => meshes.includes(mesh))) editor.initialized = false
      editor.skeleton = new Skeleton(Array.from(collect_skin_bones(meshes)))
      available.set(editor.registry.get_rig_id(), editor)
    })
    this.editors.clear()
    for (const [id, editor] of available) this.editors.set(id, editor)
    this.clipOwnership.reconcile_loaded_rigs(available.keys())
    // Scope the legacy single-rig records before registering any additional characters.
    const ordered = Array.from(available.values()).sort((a, b) =>
      Number(saved.some((rig) => rig.rigId === b.registry.get_rig_id())) -
      Number(saved.some((rig) => rig.rigId === a.registry.get_rig_id())))
    for (const editor of ordered) {
      if (this.editor !== editor || this.otherRigs === null) this.activate_editor(editor)
      this.sync_editor()
    }
    const active = Array.from(available.values()).find((editor) => editor === previous) ?? ordered[0]
    if (active !== undefined && active !== this.editor) this.activate_editor(active)
    if (active === undefined) this.editor.meshes = []
    this.render_character_selector()
  }

  private sync_editor (): void {
    const meshes = this.editor.meshes
    const skeleton = this.editor.skeleton
    const savedRigData = this.project.rigs[0]
    const rigData = this.editor.registry.register_skeleton(skeleton, meshes, savedRigData)
    if (this.editor.registry.get_pending_reviews().length > 0) return
    this.project.rigs = [rigData]
    this.editor.initialized = true
    this.refresh_clip_metadata()

    this.editor.equipment.set_anchors(this.project.attachments)

    if (this.editor.tailFormState.parentBoneName === '') {
      const pelvis = skeleton.bones.find((b) => /hips|pelvis/i.test(b.name)) ?? skeleton.bones[0]
      this.editor.tailFormState.parentBoneName = pelvis?.name ?? ''
    }
    if (this.editor.weaponConfirmState.parentBoneName === '') {
      const hand = skeleton.bones.find((b) => /right.*hand|hand.*r/i.test(b.name)) ?? skeleton.bones[0]
      this.editor.weaponConfirmState.parentBoneName = hand?.name ?? ''
    }

    const existingProfile = this.project.rigProfiles[0]
    const autoProfile = RigCapabilityMapper.build_profile(skeleton, this.editor.registry, {
      secondaryChainIds: this.editor.tailBuilder.get_chains().map((c) => c.chainId),
      attachmentAnchorIds: this.project.attachments.map((a) => a.anchorId),
      hurtboxIds: this.project.combatProfiles[0]?.hurtboxes.map((h) => h.hurtboxId) ?? [],
      skinnedMeshes: meshes
    })

    if (this.editor.selectedEditBoneName === '' && skeleton.bones.length > 0) {
      this.editor.selectedEditBoneName = skeleton.bones[0].name
    }

    if (existingProfile === undefined || existingProfile.rigId !== autoProfile.rigId) {
      this.project.rigProfiles = [autoProfile]
    } else {
      // Preserve authored supportLimbs and actionMappings while refreshing chain/anchor IDs & validation
      const preserved: RigCapabilityProfile = {
        ...existingProfile,
        supportLimbs: existingProfile.supportLimbs.length > 0 ? existingProfile.supportLimbs : autoProfile.supportLimbs,
        secondaryChainIds: this.editor.tailBuilder.get_chains().map((c) => c.chainId),
        attachmentAnchorIds: this.project.attachments.map((a) => a.anchorId),
        hurtboxIds: this.project.combatProfiles[0]?.hurtboxes.map((h) => h.hurtboxId) ?? existingProfile.hurtboxIds
      }
      preserved.validation = RigCapabilityMapper.validate_profile(preserved, this.editor.registry)
      this.project.rigProfiles[0] = preserved
    }

    const activeProfile = this.project.rigProfiles[0]

    if (this.project.combatProfiles.length === 0) {
      const defCombat = this.create_default_combat_profile(skeleton, activeProfile)
      this.project.combatProfiles.push(defCombat)
      this.editor.combatGraph = CombatAuthoringGraph.from_combat_profile(defCombat)
    } else if (this.project.combatGraphs !== undefined && this.project.combatGraphs.length > 0) {
      this.editor.combatGraph = new CombatAuthoringGraph(this.project.combatGraphs[0])
    } else {
      this.editor.combatGraph = CombatAuthoringGraph.from_combat_profile(this.project.combatProfiles[0])
    }

    activeProfile.attachmentAnchorIds = this.project.attachments.map((anchor) => anchor.anchorId)
    activeProfile.hurtboxIds = this.project.combatProfiles[0].hurtboxes.map((hurtbox) => hurtbox.hurtboxId)
    // Hydrate any saved animation stacks not yet in memory, then ensure current clip has a stack
    for (const stackData of this.project.animationStacks ?? []) {
      if (!this.editor.animationStacks.has(stackData.targetClipId)) {
        this.editor.animationStacks.set(stackData.targetClipId, new NonDestructiveAnimationStack(stackData.targetClipId, stackData))
      }
    }
    const activeClipId = this.get_editor_clip_id()
    if (activeClipId !== null && !this.editor.animationStacks.has(activeClipId)) {
      this.editor.animationStacks.set(activeClipId, new NonDestructiveAnimationStack(activeClipId))
    }

    if (this.project.secondaryMotionProfiles.length === 0) {
      this.project.secondaryMotionProfiles.push({
        profileId: `sec_${rigData.rigId}`,
        rigId: rigData.rigId,
        solverVersion: 'kawaii-ts/1.0.0',
        units: 'meters',
        space: 'world',
        chains: this.editor.tailBuilder.get_chains()
      })
    } else {
      this.project.secondaryMotionProfiles[0].chains = this.editor.tailBuilder.get_chains()
    }
  }

  private create_default_combat_profile (skeleton: Skeleton, profile: RigCapabilityProfile): CombatProfile {
    const handBone = skeleton.bones.find((b) => /right.*hand|hand.*r/i.test(b.name)) ?? skeleton.bones[0]
    const handId = handBone !== undefined ? (this.editor.registry.get_bone_id(handBone) ?? handBone.name) : profile.pelvisBoneId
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
    if (this.project.attachments.length > 0) return this.create_default_combat_profile_with_anchors(profile, this.project.attachments[0], this.project.attachments[1] ?? this.project.attachments[0])
    this.project.attachments = [startAnchor, tipAnchor]
    this.editor.equipment.set_anchors(this.project.attachments)

    return this.create_default_combat_profile_with_anchors(profile, startAnchor, tipAnchor)
  }

  private create_default_combat_profile_with_anchors (
    profile: RigCapabilityProfile,
    startAnchor: MotionProject['attachments'][number],
    tipAnchor: MotionProject['attachments'][number]
  ): CombatProfile {
    const clipId = this.get_editor_clip_id()
    const slash1: ActionDefinition = {
      actionId: 'act_slash_1',
      label: 'Slash 1',
      clipId: clipId ?? '',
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
      clipId: clipId ?? '',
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
      profileId: `combat_${profile.rigId}`,
      rigId: profile.rigId,
      defaultActionId: clipId === null ? '' : 'act_slash_1',
      actions: clipId === null ? [] : [slash1, slash2],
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

  private render_character_selector (): void {
    const picker = this.rootEl?.querySelector<HTMLElement>('#wb-character-picker')
    const select = picker?.querySelector('select')
    if (picker == null || select == null) return
    picker.hidden = this.editors.size === 0
    select.replaceChildren(...Array.from(this.editors, ([id, editor]) => new Option(editor.label, id)))
    select.value = this.editor.registry.get_rig_id()
    select.disabled = this.activeWorkerAbort !== null || this.exportInProgress
  }

  private render_identity_review (): boolean {
    const reviews = this.editor.registry.get_pending_reviews()
    if (reviews.length === 0 || this.bodyEl === null) return false
    const section = document.createElement('section')
    section.className = 'm2m-wb-card'
    const heading = document.createElement('strong')
    heading.textContent = 'Review bone identities'
    const help = document.createElement('p')
    help.textContent = 'Choose the saved identity for each joint or explicitly keep it as a new joint.'
    section.append(heading, help)
    for (const review of reviews) {
      const row = document.createElement('div')
      row.className = 'm2m-wb-row'
      const label = document.createElement('label')
      label.textContent = [review.bone.parent?.name, review.bone.name].filter(Boolean).join(' / ') || 'Unnamed joint'
      if (review.duplicateId !== undefined) label.append(` (duplicate ID: ${review.duplicateId})`)
      const position = review.bone.position
      label.append(` · joint ${this.editor.skeleton.bones.indexOf(review.bone) + 1} · (${position.toArray().map((value) => value.toFixed(3)).join(', ')})`)
      const select = document.createElement('select')
      select.append(new Option('Choose an identity', ''), new Option('Keep as a new joint', 'new'))
      select.options[0].disabled = true
      for (const candidate of review.candidates) {
        select.append(new Option(`${candidate.name} · ${candidate.boneId} · ${Math.round(candidate.confidence * 100)}%`, candidate.boneId))
      }
      label.append(select)
      const apply = document.createElement('button')
      apply.type = 'button'
      apply.className = 'm2m-wb-btn'
      apply.textContent = 'Apply'
      const status = document.createElement('span')
      status.setAttribute('role', 'status')
      apply.addEventListener('click', () => {
        if (select.value === '') return
        if (!this.editor.registry.reconcile(review.bone, select.value === 'new' ? null : select.value)) {
          status.textContent = 'This identity is already assigned. Choose another.'
          return
        }
        this.sync_editor()
        this.render()
      })
      row.append(label, apply, status)
      section.append(row)
    }
    this.bodyEl.replaceChildren(section)
    return true
  }

  private render_clip_ownership (): void {
    const card = this.rootEl?.querySelector<HTMLElement>('#wb-clip-ownership')
    if (card == null) return
    const unassigned = this.get_unassigned_clips()
    const pending = unassigned.filter((clip) => clip.reason !== 'owner-unloaded')
    card.hidden = unassigned.length === 0
    card.replaceChildren()
    if (unassigned.length === 0) return
    const busy = this.activeWorkerAbort !== null || this.exportInProgress
    const labelFor = (rigId: string): string => this.editors.get(rigId)?.label ?? rigId
    const assign = (clipId: string, rigId: string): void => {
      this.clipOwnership.bind(clipId, rigId, 'manual')
      if (rigId === this.editor.registry.get_rig_id()) this.refresh_clip_metadata()
      this.render()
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
      for (const [rigId, editor] of this.editors) select.append(new Option(editor.label, rigId))
      select.value = clip.candidateRigIds.includes(this.editor.registry.get_rig_id()) || clip.candidateRigIds.length === 0
        ? this.editor.registry.get_rig_id()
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
      all.textContent = `Assign all ${pending.length} to ${this.editor.label}`
      all.disabled = busy
      all.addEventListener('click', () => {
        const rigId = this.editor.registry.get_rig_id()
        for (const clip of pending) this.clipOwnership.bind(clip.clipId, rigId, 'manual')
        this.refresh_clip_metadata()
        this.render()
      })
      card.append(all)
    }
  }

  private render (): void {
    if (this.bodyEl === null) return
    this.render_character_selector()
    this.render_clip_ownership()
    if (this.render_identity_review()) return

    const profile = this.project.rigProfiles[0]
    const timelineHtml = this.render_shared_timeline()
    const skeletonBones = this.editor.skeleton.bones ?? []

    if (this.activeTab === 'rig') {
      const caps = profile?.validation.supportedCapabilities.join(', ') ?? 'none'
      const missing = profile?.validation.missingRequirements.join(', ') || 'None'
      const boneOptions = skeletonBones.map((b) =>
        `<option value="${this.escape_html(b.name)}" ${b.name === this.editor.tailFormState.parentBoneName ? 'selected' : ''}>${this.escape_html(b.name)}</option>`
      ).join('')
      const editBoneOptions = skeletonBones.map((b) =>
        `<option value="${this.escape_html(b.name)}" ${b.name === this.editor.selectedEditBoneName ? 'selected' : ''}>${this.escape_html(b.name)}</option>`
      ).join('')
      const wingBoneOptions = (selectedName: string) =>
        `<option value="">(auto-detect / none)</option>` +
        skeletonBones
          .filter((b, idx) => idx > 0 || skeletonBones.length === 1)
          .map((b) => `<option value="${this.escape_html(b.name)}" ${b.name === selectedName ? 'selected' : ''}>${this.escape_html(b.name)}</option>`)
          .join('')
      const chains = this.editor.tailBuilder.get_chains()
      const anat = this.editor.lastAnatomyReport

      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Universal Rig Intelligence (#1)</strong>
          <div>Supported: <code>${caps}</code> | Limbs: <strong>${profile?.supportLimbs.length ?? 0}</strong> | Chains: <strong>${chains.length}</strong></div>
          <div>${anat !== null ? `Archetype: <span class="m2m-wb-badge ok">${anat.archetype}</span> Conf: <strong>${Math.round(anat.overallConfidence * 100)}%</strong> Ambiguous: <strong>${anat.ambiguousJoints.length}</strong>` : `Missing: <small>${missing}</small>`}</div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-analyze-anatomy">Analyze Anatomy</button>
            <button type="button" class="m2m-wb-btn" id="wb-apply-anatomy" ${anat !== null ? '' : 'disabled'}>Apply Proposal</button>
            <button type="button" class="m2m-wb-btn" id="wb-refresh-rig">Refresh Profile</button>
          </div>
        </div>
        <div class="m2m-wb-card">
          <strong>Visual Bone-Chain Editor (#1)</strong>
          <div class="m2m-wb-row">
            <label>Bone <select id="wb-edit-bone" class="m2m-wb-btn">${editBoneOptions}</select></label>
            <button type="button" class="m2m-wb-btn" id="wb-bone-split">Split</button>
            <button type="button" class="m2m-wb-btn" id="wb-bone-merge">Merge</button>
            <button type="button" class="m2m-wb-btn" id="wb-bone-extend">Extend</button>
            <button type="button" class="m2m-wb-btn" id="wb-bone-mirror">Mirror</button>
            <button type="button" class="m2m-wb-btn" id="wb-bone-undo" ${this.editor.boneEditor.can_undo() ? '' : 'disabled'}>Undo</button>
          </div>
        </div>
        <div class="m2m-wb-card">
          <strong>Procedural Wings &amp; Tail Rigging (#5)</strong>
          <div class="m2m-wb-row">
            <label>Parent Bone <select id="wb-tail-parent" class="m2m-wb-btn">${boneOptions}</select></label>
            <label>Segments <input id="wb-tail-segs" type="number" min="2" max="12" value="${this.editor.tailFormState.segmentCount}" style="width:48px" /></label>
          </div>
          <div class="m2m-wb-row">
            <label>Length (m) <input id="wb-tail-len" type="number" min="0.2" max="5" step="0.1" value="${this.editor.tailFormState.lengthMeters}" style="width:56px" /></label>
            <label>Droop (m) <input id="wb-tail-droop" type="number" min="-1" max="2" step="0.05" value="${this.editor.tailFormState.droopMeters}" style="width:56px" /></label>
            <label>Radius (m) <input id="wb-tail-rad" type="number" min="0.1" max="1.5" step="0.05" value="${this.editor.tailFormState.influenceRadius}" style="width:56px" /></label>
          </div>
          <div class="m2m-wb-row">
            <label>Dir X/Y/Z
              <input id="wb-tail-dx" type="number" step="0.1" value="${this.editor.tailFormState.direction[0]}" style="width:42px" />
              <input id="wb-tail-dy" type="number" step="0.1" value="${this.editor.tailFormState.direction[1]}" style="width:42px" />
              <input id="wb-tail-dz" type="number" step="0.1" value="${this.editor.tailFormState.direction[2]}" style="width:42px" />
            </label>
            <label><input type="checkbox" id="wb-tail-tip" ${this.editor.tailFormState.includeTerminalTipBone ? 'checked' : ''} /> Terminal tip bone</label>
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-add-tail">Create Tail</button>
            <button type="button" class="m2m-wb-btn" id="wb-resample-tail" ${chains.length > 0 ? '' : 'disabled'}>Resample</button>
            <button type="button" class="m2m-wb-btn" id="wb-delete-tail" ${chains.length > 0 ? '' : 'disabled'}>Delete</button>
            <button type="button" class="m2m-wb-btn" id="wb-undo-tail" ${this.editor.tailBuilder.can_undo() ? '' : 'disabled'}>Undo</button>
          </div>
          <div class="m2m-wb-row">
            <label>L Wing Root <select id="wb-wing-left-bone" class="m2m-wb-btn">${wingBoneOptions(this.editor.manualWingLeftBoneName)}</select></label>
            <label>R Wing Root <select id="wb-wing-right-bone" class="m2m-wb-btn">${wingBoneOptions(this.editor.manualWingRightBoneName)}</select></label>
          </div>
          <div class="m2m-wb-row">
            <label>Wing Mode
              <select id="wb-wing-mode" class="m2m-wb-btn">
                <option value="flap" ${this.editor.wingMode === 'flap' ? 'selected' : ''}>Flap</option>
                <option value="glide" ${this.editor.wingMode === 'glide' ? 'selected' : ''}>Glide</option>
                <option value="hover" ${this.editor.wingMode === 'hover' ? 'selected' : ''}>Hover</option>
                <option value="fold" ${this.editor.wingMode === 'fold' ? 'selected' : ''}>Fold</option>
              </select>
            </label>
            <label>Tail Preset
              <select id="wb-tail-preset" class="m2m-wb-btn">
                <option value="idle-sway" ${this.editor.tailPreset === 'idle-sway' ? 'selected' : ''}>Sway</option>
                <option value="curl" ${this.editor.tailPreset === 'curl' ? 'selected' : ''}>Curl</option>
                <option value="coil" ${this.editor.tailPreset === 'coil' ? 'selected' : ''}>Coil</option>
                <option value="strike" ${this.editor.tailPreset === 'strike' ? 'selected' : ''}>Strike</option>
                <option value="counterbalance" ${this.editor.tailPreset === 'counterbalance' ? 'selected' : ''}>Counterbalance</option>
              </select>
            </label>
            <button type="button" class="m2m-wb-btn" id="wb-gen-flight">Gen Flight Cycle</button>
          </div>
        </div>
        <div class="m2m-wb-log">${this.escape_html(this.lastLog)}</div>
      `
      this.bind_rig_actions()
      return
    }

    if (this.activeTab === 'editor') {
      const clipId = this.get_editor_clip_id() ?? 'active_clip'
      let stack = this.editor.animationStacks.get(clipId)
      if (stack === undefined) {
        stack = new NonDestructiveAnimationStack(clipId)
        this.editor.animationStacks.set(clipId, stack)
      }
      const layers = stack.get_layers()
      const layerRows = layers.map((l) => `
        <div class="m2m-wb-list-item">
          <label><input type="checkbox" data-layer-toggle="${l.layerId}" ${l.enabled ? 'checked' : ''} /> ${this.escape_html(l.label)} <small>(${l.kind}, mask=${l.boneMask.mode})</small></label>
          <span>${Math.round(l.weight * 100)}%</span>
        </div>
      `).join('')
      const qr = this.editor.lastQualityReport
      const issueRows = (qr?.issues ?? []).slice(0, 6).map((iss) => `
        <div class="m2m-wb-list-item">
          <span>${this.escape_html(iss.category)}: ${this.escape_html(iss.description)}</span>
          <span class="m2m-wb-badge ${iss.severity === 'critical' ? 'err' : 'warn'}">${iss.autoFixSafe ? 'auto-fix' : 'review'}</span>
        </div>
      `).join('')

      this.bodyEl.innerHTML = `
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
            <button type="button" class="m2m-wb-btn" id="wb-mm-query" ${this.editor.motionMatching.get_database().frames.length > 0 ? '' : 'disabled'}>Query Turn Match</button>
          </div>
        </div>
        <div class="m2m-wb-log">${this.escape_html(this.lastLog)}</div>
      `
      this.bind_editor_actions()
      return
    }

    if (this.activeTab === 'contacts') {
      const clipId = this.get_editor_clip_id() ?? 'active_clip'
      const tracks = this.project.contactTracks.filter((t) => t.clipId === clipId)
      const hasBake = this.editor.lastBakedClip !== null
      const workerBusy = this.activeWorkerAbort !== null
      const gaitOptions = (Object.keys(GAIT_PRESETS) as QuadrupedGaitPreset[]).map((g) =>
        `<option value="${g}" ${g === this.editor.selectedGaitPreset ? 'selected' : ''}>${g}</option>`
      ).join('')

      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Contacts, Grounding &amp; Bake (#3)</strong>
          <div>Active Clip: <code>${this.escape_html(clipId)}</code> | Tracks: <strong>${tracks.length}</strong></div>
          <div class="m2m-wb-row">
            <label><input type="checkbox" id="wb-toggle-grounding" ${this.runtime.enableGrounding ? 'checked' : ''} /> Grounding + Leg IK</label>
            <label><input type="checkbox" id="wb-toggle-dynamics" ${this.runtime.enableSecondaryMotion ? 'checked' : ''} /> Tail Dynamics</label>
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-detect-contacts" ${workerBusy ? 'disabled' : ''}>Detect Contacts (Worker A2)</button>
            <button type="button" class="m2m-wb-btn" id="wb-cancel-worker" ${workerBusy ? '' : 'disabled'}>Cancel Job</button>
            ${this.editor.pendingWorkerFallback === 'contacts' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-contacts">Run on Main Thread (Fallback)</button>' : ''}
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
            <label>Target Speed (m/s) <input id="wb-cal-speed" type="number" min="0.2" max="12" step="0.1" value="${this.editor.calibrationTargetSpeedMps}" style="width:54px" /></label>
          </div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-calibrate-loco">Auto-Calibrate Movement</button>
            <button type="button" class="m2m-wb-btn" id="wb-apply-gait">Apply Gait Sequence</button>
          </div>
          ${this.editor.lastCalibration !== null ? `<div><small>${this.escape_html(this.editor.lastCalibration.summary)}</small></div>` : ''}
        </div>
        <div class="m2m-wb-log">${this.escape_html(this.lastLog)}</div>
      `
      this.bind_contacts_actions()
      return
    }

    if (this.activeTab === 'combat') {
      const combat = this.project.combatProfiles[0]
      const attachedProps = (this.host.get_attached_props?.() ?? []).filter((prop) => prop.parentBone !== null && this.editor.registry.get_bone_by_id(this.editor.registry.get_bone_id(prop.parentBone) ?? '') === prop.parentBone)
      const workerBusy = this.activeWorkerAbort !== null
      const boneOptions = skeletonBones.map((b) =>
        `<option value="${this.escape_html(b.name)}" ${b.name === this.editor.weaponConfirmState.parentBoneName ? 'selected' : ''}>${this.escape_html(b.name)}</option>`
      ).join('')
      const weaponSourceLabel = this.editor.importedWeaponObject !== null
        ? `Imported: ${this.editor.importedWeaponName}`
        : attachedProps.length > 0
          ? `Equipped: ${attachedProps.map((p) => p.name).join(', ')}`
          : 'None equipped (equip a prop or import a weapon GLB)'
      const graphSvg = this.render_combat_graph_svg()
      const debugEntries = this.hitboxDebugger.get_entries().slice(-4).map((d) =>
        `<div class="m2m-wb-list-item"><span>#${d.tick} ${this.escape_html(d.actionId)}: ${this.escape_html(d.reason)}</span><span class="m2m-wb-badge ${d.outcome === 'hit' ? 'ok' : 'warn'}">${d.outcome}</span></div>`
      ).join('')

      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Visual Combat Graph &amp; Analyzer (#4)</strong>
          ${graphSvg}
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-cg-add-combo">+ Add Combo Node</button>
            <button type="button" class="m2m-wb-btn primary" id="wb-cg-analyze">Analyze Coverage &amp; Range</button>
            <button type="button" class="m2m-wb-btn" id="wb-cg-compile">Sync Graph</button>
          </div>
          ${this.editor.lastCombatAnalysis !== null ? `<div><small>Reach: ${this.editor.lastCombatAnalysis.minReachMeters}â€“${this.editor.lastCombatAnalysis.maxReachMeters}m | Avg Startup: ${this.editor.lastCombatAnalysis.averageStartupFrames}f | Combos: ${this.editor.lastCombatAnalysis.comboReachableCount}</small></div>` : ''}
          ${debugEntries ? `<div class="m2m-wb-list">${debugEntries}</div>` : ''}
        </div>
        <div class="m2m-wb-card">
          <strong>Attachments, Traces &amp; Combat</strong>
          <div>Anchors: <strong>${this.project.attachments.length}</strong> | Traces: <strong>${combat?.traces.length ?? 0}</strong> | Hurtboxes: <strong>${combat?.hurtboxes.length ?? 0}</strong></div>
          <div>Weapon Source: <small>${this.escape_html(weaponSourceLabel)}</small></div>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn primary" id="wb-fit-colliders" ${workerBusy ? 'disabled' : ''}>Auto-Fit Colliders (Worker A3)</button>
            ${this.editor.pendingWorkerFallback === 'colliders' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-colliders">Run on Main Thread (Fallback)</button>' : ''}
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
                <option value="sword" ${this.editor.weaponConfirmState.weaponClass === 'sword' ? 'selected' : ''}>Sword</option>
                <option value="hammer" ${this.editor.weaponConfirmState.weaponClass === 'hammer' ? 'selected' : ''}>Hammer</option>
                <option value="polearm" ${this.editor.weaponConfirmState.weaponClass === 'polearm' ? 'selected' : ''}>Polearm</option>
                <option value="dagger" ${this.editor.weaponConfirmState.weaponClass === 'dagger' ? 'selected' : ''}>Dagger</option>
              </select>
            </label>
          </div>
          <div class="m2m-wb-row">
            <label>Grip
              <input id="wb-wp-gx" type="number" step="0.02" value="${this.editor.weaponConfirmState.grip[0]}" style="width:46px" />
              <input id="wb-wp-gy" type="number" step="0.02" value="${this.editor.weaponConfirmState.grip[1]}" style="width:46px" />
              <input id="wb-wp-gz" type="number" step="0.02" value="${this.editor.weaponConfirmState.grip[2]}" style="width:46px" />
            </label>
          </div>
          <div class="m2m-wb-row">
            <label>Tip
              <input id="wb-wp-tx" type="number" step="0.02" value="${this.editor.weaponConfirmState.tip[0]}" style="width:46px" />
              <input id="wb-wp-ty" type="number" step="0.02" value="${this.editor.weaponConfirmState.tip[1]}" style="width:46px" />
              <input id="wb-wp-tz" type="number" step="0.02" value="${this.editor.weaponConfirmState.tip[2]}" style="width:46px" />
            </label>
            <label>Rad <input id="wb-wp-rad" type="number" min="0.02" max="0.6" step="0.02" value="${this.editor.weaponConfirmState.radius}" style="width:48px" /></label>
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
      const playerActor = this.runtime.get_actor('actor_player')
      const studioChars = this.studio.list_characters()
      const actorLines = diag.actorSummaries.map(
        (a) => `${a.actorId}: HP=${a.health} Stamina=${Math.round(a.stamina)} Action=${a.currentActionId ?? 'idle'} ${a.blocking ? '[BLOCK]' : ''}`
      ).join('\n')
      const mmInfo = this.editor.locomotionMode === 'motion-matching'
        ? ` | MM Clip: <code>${this.escape_html(playerActor?.lastMotionMatchClipId ?? 'none')}</code>`
        : ''
      this.bodyEl.innerHTML = `
        ${timelineHtml}
        <div class="m2m-wb-card">
          <strong>Standalone Test Mode (60 Hz)</strong>
          <div>Contacts: <strong>${this.project.contactTracks.length}</strong> | Actors: <strong>${studioChars.length}</strong>${mmInfo}</div>
          <div class="m2m-wb-row">
            <label>Locomotion
              <select id="wb-locomotion-mode" class="m2m-wb-btn">
                <option value="clip" ${this.editor.locomotionMode === 'clip' ? 'selected' : ''}>Standard Clip</option>
                <option value="motion-matching" ${this.editor.locomotionMode === 'motion-matching' ? 'selected' : ''}>Motion Matching</option>
              </select>
            </label>
            <button type="button" class="m2m-wb-btn" id="wb-test-move-turn">Move + Turn Step</button>
          </div>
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
        <div class="m2m-wb-card">
          <strong>Multi-Character Scene Studio (#8)</strong>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-studio-paired">Trigger Paired Grab</button>
            <button type="button" class="m2m-wb-btn" id="wb-studio-proportions">Evaluate Proportions</button>
          </div>
        </div>
        <div class="m2m-wb-log">${this.escape_html(actorLines ? `${this.lastLog}\n${actorLines}` : this.lastLog)}</div>
      `
      this.bind_test_actions()
      return
    }

    const workerBusy = this.activeWorkerAbort !== null
    const exp = this.lastExportInspection
    const expChecklist = (exp?.checklist ?? []).map((c) => `
      <div class="m2m-wb-list-item">
        <span>${this.escape_html(c.label)}</span>
        <span class="m2m-wb-badge ${c.passed ? 'ok' : c.severity === 'error' ? 'err' : 'warn'}">${c.passed ? 'PASS' : c.severity.toUpperCase()}</span>
      </div>
    `).join('')

    this.bodyEl.innerHTML = `
      <div class="m2m-wb-card">
        <strong>Universal Export &amp; Validation Center (#10)</strong>
        <div class="m2m-wb-row">
          <label>Preset
            <select id="wb-export-preset" class="m2m-wb-btn">
              <option value="glb-standard" ${this.exportPreset === 'glb-standard' ? 'selected' : ''}>Standard GLB (Baked)</option>
              <option value="fbx-standard" ${this.exportPreset === 'fbx-standard' ? 'selected' : ''}>Standard FBX (Baked)</option>
              <option value="m2m-project" ${this.exportPreset === 'm2m-project' ? 'selected' : ''}>Mesh2Motion Project (.m2m.zip)</option>
              <option value="standalone-player" ${this.exportPreset === 'standalone-player' ? 'selected' : ''}>Standalone Playable Package</option>
            </select>
          </label>
          <button type="button" class="m2m-wb-btn" id="wb-inspect-export">Inspect</button>
          <button type="button" class="m2m-wb-btn primary" id="wb-run-validated-export">Validated Export</button>
        </div>
        ${exp !== null ? `<div><strong>${exp.readyToExport ? 'READY' : 'BLOCKED'}</strong> (score=${exp.readinessScore}/100) | Runtime Behavior: <code>${exp.boundary.runtimeBehaviorData.included ? 'included' : 'baked-only'}</code></div>` : ''}
        ${expChecklist ? `<div class="m2m-wb-list">${expChecklist}</div>` : ''}
      </div>
      <div class="m2m-wb-card">
        <strong>Automation Recipe (A1) &amp; Validation (A4)</strong>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-auto-analyze" ${workerBusy ? 'disabled' : ''}>Analyze (Worker)</button>
          ${this.editor.pendingWorkerFallback === 'analyze' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-analyze">Run on Main Thread</button>' : ''}
          <button type="button" class="m2m-wb-btn" id="wb-auto-apply" ${this.editor.lastProposal !== null ? '' : 'disabled'}>Apply Selected</button>
          <button type="button" class="m2m-wb-btn" id="wb-auto-undo" ${this.editor.automation.can_undo() ? '' : 'disabled'}>Undo</button>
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
          <button type="button" class="m2m-wb-btn" id="wb-load-project">Load .m2m.zip</button>
          <input type="file" id="wb-load-project-input" accept=".zip,.m2m.zip" style="display:none" />
          <button type="button" class="m2m-wb-btn" id="wb-export-player">Export Playable Web Package</button>
        </div>
      </div>
      <div class="m2m-wb-log">${this.escape_html(this.lastLog)}</div>
    `
    this.bind_auto_export_actions()
  }

  private render_shared_timeline (): string {
    const clipId = this.get_editor_clip_id() ?? 'active_clip'
    const duration = Math.max(0.1, this.get_editor_clips().get(clipId)?.duration ?? 1.0)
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
        <div class="m2m-wb-track ${this.selectedTrackId === 'tail' ? 'is-selected' : ''}" data-track-id="tail">Secondary Motion (${this.editor.tailBuilder.get_chains().length} chain)</div>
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

    this.editor.tailFormState.parentBoneName = parentSelect?.value ?? parentBone.name
    this.editor.tailFormState.segmentCount = Math.max(2, Math.min(12, Number(segInput?.value ?? this.editor.tailFormState.segmentCount) || 4))
    this.editor.tailFormState.lengthMeters = Math.max(0.2, Number(lenInput?.value ?? this.editor.tailFormState.lengthMeters) || 0.9)
    this.editor.tailFormState.droopMeters = Number(droopInput?.value ?? this.editor.tailFormState.droopMeters) || 0
    this.editor.tailFormState.influenceRadius = Math.max(0.08, Number(radInput?.value ?? this.editor.tailFormState.influenceRadius) || 0.45)
    this.editor.tailFormState.direction = [
      Number(dxInput?.value ?? this.editor.tailFormState.direction[0]) || 0,
      Number(dyInput?.value ?? this.editor.tailFormState.direction[1]) || 0,
      Number(dzInput?.value ?? this.editor.tailFormState.direction[2]) || -1
    ]
    this.editor.tailFormState.includeTerminalTipBone = tipCheckbox?.checked ?? this.editor.tailFormState.includeTerminalTipBone

    parentBone.updateMatrixWorld(true)
    const origin = parentBone.getWorldPosition(new Vector3())
    const dir = new Vector3(...this.editor.tailFormState.direction)
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1)
    dir.normalize()

    const L = this.editor.tailFormState.lengthMeters
    const droop = this.editor.tailFormState.droopMeters
    return [
      origin.clone().addScaledVector(dir, L * 0.1),
      origin.clone().addScaledVector(dir, L * 0.55).add(new Vector3(0, -droop * 0.45, 0)),
      origin.clone().addScaledVector(dir, L).add(new Vector3(0, -droop, 0))
    ]
  }

  private render_combat_graph_svg (): string {
    const doc = this.editor.combatGraph.get_document()
    const nodeMap = new Map(doc.nodes.map((n) => [n.nodeId, n]))
    const scaleX = 0.65
    const scaleY = 0.55

    const edgesSvg = doc.edges.map((e) => {
      const a = nodeMap.get(e.fromNodeId)
      const b = nodeMap.get(e.toNodeId)
      if (a === undefined || b === undefined) return ''
      const x1 = a.x * scaleX + 44
      const y1 = a.y * scaleY + 14
      const x2 = b.x * scaleX
      const y2 = b.y * scaleY + 14
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#60a5fa" stroke-width="1.6" />`
    }).join('')

    const nodesSvg = doc.nodes.map((n) => {
      const nx = Math.round(n.x * scaleX)
      const ny = Math.round(n.y * scaleY)
      const fill = n.kind === 'idle' ? '#334155' : n.kind === 'finisher' ? '#b91c1c' : '#1d4ed8'
      return `<g><rect x="${nx}" y="${ny}" width="86" height="28" rx="6" fill="${fill}" stroke="#93c5fd" stroke-width="1" /><text x="${nx + 43}" y="${ny + 18}" fill="#f8fafc" font-size="9" text-anchor="middle">${this.escape_html(n.label.slice(0, 12))}</text></g>`
    }).join('')

    return `<svg class="m2m-wb-graph-svg" viewBox="0 0 390 120" aria-label="Combat State Graph">${edgesSvg}${nodesSvg}</svg>`
  }

  private bind_rig_actions (): void {
    this.bodyEl?.querySelector('#wb-analyze-anatomy')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) {
        this.log('Load a rigged mesh first to analyze anatomy.')
        return
      }
      const skel = this.editor.skeleton
      this.editor.lastAnatomyReport = CharacterAnatomyAnalyzer.analyze(skel, this.editor.registry, meshes)
      this.project.anatomyReports = [this.editor.lastAnatomyReport]
      this.log(`Anatomy: ${this.editor.lastAnatomyReport.archetype} (${Math.round(this.editor.lastAnatomyReport.overallConfidence * 100)}% conf, ${this.editor.lastAnatomyReport.proposedProfile.supportLimbs.length} limbs, ${this.editor.lastAnatomyReport.proposedWings.length} wings, ${this.editor.lastAnatomyReport.ambiguousJoints.length} ambiguous).`)
    })

    this.bodyEl?.querySelector('#wb-apply-anatomy')?.addEventListener('click', () => {
      if (this.editor.lastAnatomyReport === null) return
      this.project.rigProfiles[0] = this.editor.lastAnatomyReport.proposedProfile
      if (this.editor.lastAnatomyReport.proposedSecondaryChains.length > 0 && this.editor.tailBuilder.get_chains().length === 0) {
        this.editor.tailBuilder.set_chains(this.editor.lastAnatomyReport.proposedSecondaryChains)
        if (this.project.secondaryMotionProfiles[0] !== undefined) {
          this.project.secondaryMotionProfiles[0].chains = this.editor.tailBuilder.get_chains()
        }
      }
      this.log(`Applied proposed ${this.editor.lastAnatomyReport.archetype} profile (${this.editor.lastAnatomyReport.proposedProfile.supportLimbs.length} support limbs).`)
    })

    this.bodyEl?.querySelector<HTMLSelectElement>('#wb-edit-bone')?.addEventListener('change', (e) => {
      this.editor.selectedEditBoneName = (e.target as HTMLSelectElement).value
    })

    const runBoneEdit = (op: 'split' | 'merge' | 'extend' | 'mirror'): void => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) return
      const skel = this.editor.skeleton
      const boneName = this.bodyEl?.querySelector<HTMLSelectElement>('#wb-edit-bone')?.value ?? this.editor.selectedEditBoneName
      const bone = skel.bones.find((b) => b.name === boneName) ?? skel.bones[0]
      if (bone === undefined) return
      try {
        if (op === 'split') {
          const mid = this.editor.boneEditor.split_bone(skel, meshes, this.editor.registry, bone, 0.5)
          this.sync_editor()
          this.log(`Split "${bone.name}" -> created "${mid.name}".`)
        } else if (op === 'merge') {
          const parent = this.editor.boneEditor.merge_bones(skel, meshes, this.editor.registry, bone)
          this.editor.selectedEditBoneName = parent.name
          this.sync_editor()
          this.log(`Merged "${bone.name}" into "${parent.name}".`)
        } else if (op === 'extend') {
          const ext = this.editor.boneEditor.extend_chain(skel, meshes, this.editor.registry, bone, [0, 0.2, 0])
          this.sync_editor()
          this.log(`Extended "${bone.name}" with "${ext.name}".`)
        } else {
          const mirrored = this.editor.boneEditor.mirror_chain(skel, meshes, this.editor.registry, bone, 'x')
          this.sync_editor()
          this.log(`Mirrored chain from "${bone.name}" (${mirrored.length} bone(s)).`)
        }
      } catch (err) {
        this.log(`Bone edit failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    this.bodyEl?.querySelector('#wb-bone-split')?.addEventListener('click', () => runBoneEdit('split'))
    this.bodyEl?.querySelector('#wb-bone-merge')?.addEventListener('click', () => runBoneEdit('merge'))
    this.bodyEl?.querySelector('#wb-bone-extend')?.addEventListener('click', () => runBoneEdit('extend'))
    this.bodyEl?.querySelector('#wb-bone-mirror')?.addEventListener('click', () => runBoneEdit('mirror'))
    this.bodyEl?.querySelector('#wb-bone-undo')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) return
      if (this.editor.boneEditor.undo(this.editor.skeleton, meshes, this.editor.registry)) {
        this.sync_editor()
        this.log('Undid bone-chain topology edit.')
      }
    })

    this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wing-left-bone')?.addEventListener('change', (e) => {
      this.editor.manualWingLeftBoneName = (e.target as HTMLSelectElement).value
    })
    this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wing-right-bone')?.addEventListener('change', (e) => {
      this.editor.manualWingRightBoneName = (e.target as HTMLSelectElement).value
    })
    this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wing-mode')?.addEventListener('change', (e) => {
      this.editor.wingMode = (e.target as HTMLSelectElement).value as WingFlightMode
    })
    this.bodyEl?.querySelector<HTMLSelectElement>('#wb-tail-preset')?.addEventListener('change', (e) => {
      this.editor.tailPreset = (e.target as HTMLSelectElement).value as TailBehaviorPreset
    })
    this.bodyEl?.querySelector('#wb-gen-flight')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) {
        this.log('Load a rigged mesh first.')
        return
      }
      const skel = this.editor.skeleton
      const rootBone = skel.bones[0]
      const anat = this.editor.lastAnatomyReport ?? CharacterAnatomyAnalyzer.analyze(skel, this.editor.registry, meshes)

      const collectManualChain = (startBoneName: string, side: 'left' | 'right') => {
        if (startBoneName === '') return null
        const startBone = skel.bones.find((b) => b.name === startBoneName)
        if (startBone === undefined || (skel.bones.length > 1 && startBone === rootBone)) {
          return null
        }
        const chainIds: string[] = []
        let curr: Bone | undefined = startBone
        for (let depth = 0; depth < 4 && curr !== undefined; depth++) {
          chainIds.push(this.editor.registry.get_bone_id(curr) ?? curr.name)
          curr = curr.children.find((c): c is Bone => skel.bones.includes(c as Bone))
        }
        return {
          ...ProceduralWingTailSystem.create_default_wing_config(side, chainIds, [], this.editor.wingSpanMeters),
          flightMode: this.editor.wingMode,
          flapFrequencyHz: this.editor.wingFreqHz
        }
      }

      const manualWings = [
        collectManualChain(this.editor.manualWingLeftBoneName, 'left'),
        collectManualChain(this.editor.manualWingRightBoneName, 'right')
      ].filter((w): w is NonNullable<typeof w> => w !== null)

      const wingConfigs = manualWings.length > 0
        ? manualWings
        : anat.proposedWings.map((w) => ({
            ...ProceduralWingTailSystem.create_default_wing_config(w.side, w.mainChainBoneIds, w.digitChainsBoneIds, Math.max(1.2, w.spanMeters)),
            flightMode: this.editor.wingMode,
            flapFrequencyHz: this.editor.wingFreqHz
          }))

      if (wingConfigs.length === 0) {
        this.log('No wings detected or mapped. Select Left/Right Wing Root bones (not the root bone) or analyze a winged rig first.')
        return
      }

      const flightClip = ProceduralWingTailSystem.generate_flight_cycle({
        clipName: `flight_${this.editor.wingMode}`,
        wings: wingConfigs,
        skeleton: skel,
        registry: this.editor.registry,
        pelvisBoneId: this.project.rigProfiles[0]?.pelvisBoneId
      })
      this.editor.lastBakedClip = flightClip
      this.project.wingProfiles = wingConfigs
      this.log(`Generated "${flightClip.name}" (${flightClip.duration.toFixed(2)}s, ${wingConfigs.length} wing(s), mode=${this.editor.wingMode}).`)
    })

    this.bodyEl?.querySelector('#wb-refresh-rig')?.addEventListener('click', () => {
      this.sync_editor()
      this.log(`Profile refreshed: ${this.project.rigProfiles[0]?.supportLimbs.length ?? 0} limb(s).`)
    })

    this.bodyEl?.querySelector('#wb-add-tail')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) {
        this.log('No active skinned mesh found in viewport.')
        return
      }
      const skel = this.editor.skeleton
      const selectedName = this.bodyEl?.querySelector<HTMLSelectElement>('#wb-tail-parent')?.value
      const parentBone = skel.bones.find((b) => b.name === selectedName) ??
        skel.bones.find((b) => /hips|pelvis/i.test(b.name)) ??
        skel.bones[0]
      const curvePoints = this.read_tail_curve_from_form(parentBone)
      try {
        const res = this.editor.tailBuilder.create_tail(skel, meshes, this.editor.registry, {
          parentBone,
          curvePoints,
          segmentCount: this.editor.tailFormState.segmentCount,
          influenceRadiusMeters: this.editor.tailFormState.influenceRadius,
          includeTerminalTipBone: this.editor.tailFormState.includeTerminalTipBone
        })
        this.sync_editor()
        this.log(`Created tail "${res.chainDefinition.label}" (${res.createdBones.length} bones, ${res.affectedVertexCount} vertices weighted).`)
      } catch (err) {
        this.log(`Tail skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    this.bodyEl?.querySelector('#wb-resample-tail')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      const chain = this.editor.tailBuilder.get_chains()[0]
      if (meshes.length === 0 || chain === undefined) return
      const skel = this.editor.skeleton
      const firstBone = this.editor.registry.get_bone_by_id(chain.boneIds[0])
      const parentBone = (firstBone?.parent as Bone | null) ?? skel.bones[0]
      const curvePoints = this.read_tail_curve_from_form(parentBone)
      try {
        const res = this.editor.tailBuilder.resample_tail(
          chain.chainId,
          this.editor.tailFormState.segmentCount,
          curvePoints,
          this.editor.tailFormState.influenceRadius,
          skel,
          meshes,
          this.editor.registry
        )
        this.sync_editor()
        this.log(`Resampled tail to ${res.deformingBoneIds.length} segment(s).`)
      } catch (err) {
        this.log(`Resample failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    this.bodyEl?.querySelector('#wb-delete-tail')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      const chain = this.editor.tailBuilder.get_chains()[0]
      if (meshes.length === 0 || chain === undefined) return
      if (this.editor.tailBuilder.delete_tail(chain.chainId, this.editor.skeleton, meshes, this.editor.registry)) {
        this.sync_editor()
        this.log(`Deleted tail "${chain.label}".`)
      }
    })

    this.bodyEl?.querySelector('#wb-undo-tail')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) return
      if (this.editor.tailBuilder.undo(this.editor.skeleton, meshes, this.editor.registry)) {
        this.sync_editor()
        this.log('Undid tail topology change and restored original skin weights.')
      }
    })
  }

  private bind_editor_actions (): void {
    const clipId = this.get_editor_clip_id() ?? 'active_clip'
    let stack = this.editor.animationStacks.get(clipId)
    if (stack === undefined) {
      stack = new NonDestructiveAnimationStack(clipId)
      this.editor.animationStacks.set(clipId, stack)
    }

    this.bodyEl?.querySelectorAll<HTMLInputElement>('[data-layer-toggle]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const layerId = cb.dataset.layerToggle
        if (layerId !== undefined) {
          stack!.set_layer_enabled(layerId, cb.checked)
          this.sync_animation_stacks_to_project()
          this.log(`Layer "${layerId}" ${cb.checked ? 'enabled' : 'muted'}.`)
        }
      })
    })

    this.bodyEl?.querySelector('#wb-add-upper-layer')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      const maskIds = meshes.length > 0
        ? NonDestructiveAnimationStack.build_region_mask_ids(this.editor.skeleton, this.editor.registry, 'upper-body')
        : []
      const clips = Array.from(this.get_editor_clips().keys())
      stack!.add_layer({
        label: 'Upper-Body Override',
        kind: 'override',
        sourceClipId: clips[1] ?? clips[0] ?? null,
        boneMask: { mode: maskIds.length > 0 ? 'include' : 'all', boneIds: maskIds }
      })
      this.sync_animation_stacks_to_project()
      this.log(`Added upper-body override layer (${maskIds.length} masked bone(s)).`)
    })

    this.bodyEl?.querySelector('#wb-add-add-layer')?.addEventListener('click', () => {
      stack!.add_layer({
        label: 'Additive Polish',
        kind: 'additive',
        blendMode: 'additive',
        weight: 0.5
      })
      this.sync_animation_stacks_to_project()
      this.log('Added non-destructive additive layer.')
    })

    this.bodyEl?.querySelector('#wb-stack-undo')?.addEventListener('click', () => {
      if (stack!.undo()) {
        this.sync_animation_stacks_to_project()
        this.log('Undid non-destructive animation stack edit.')
      }
    })

    this.bodyEl?.querySelector('#wb-bake-stack')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) return
      const skel = this.editor.skeleton
      const baked = stack!.bake_to_clip({
        outputName: `${clipId}_stack_baked`,
        fps: 30,
        clips: this.get_editor_clips(),
        restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry),
        skeleton: skel,
        registry: this.editor.registry
      })
      this.editor.lastBakedClip = baked
      this.sync_animation_stacks_to_project()
      this.log(`Baked non-destructive stack -> "${baked.name}" (${baked.tracks.length} tracks); all ${this.project.animationStacks?.length ?? 1} stack(s) preserved.`)
    })

    this.bodyEl?.querySelector('#wb-repair-analyze')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      const clip = this.get_editor_clips().get(clipId)
      const profile = this.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.log('Need active mesh, clip, and rig profile for quality analysis.')
        return
      }
      const skel = this.editor.skeleton
      this.editor.lastQualityReport = AnimationRepairAssistant.analyze_animation({
        clip,
        clipId,
        skeleton: skel,
        registry: this.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry),
        profile
      })
      this.log(`Quality Score=${this.editor.lastQualityReport.overallScore}/100 (${this.editor.lastQualityReport.issues.length} issue(s); slip=${this.editor.lastQualityReport.metrics.footSlipMeters}m, loopErr=${this.editor.lastQualityReport.metrics.loopSeamError}).`)
    })

    this.bodyEl?.querySelector('#wb-repair-apply')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      const clip = this.get_editor_clips().get(clipId)
      const profile = this.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined || this.editor.lastQualityReport === null) return
      const skel = this.editor.skeleton
      const repaired = AnimationRepairAssistant.apply_fixes({
        clip,
        clipId,
        report: this.editor.lastQualityReport,
        skeleton: skel,
        registry: this.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry),
        profile
      })
      this.editor.lastBakedClip = repaired.repairedClip
      this.editor.lastQualityReport = repaired.afterReport
      this.log(`Applied ${repaired.appliedIssueIds.length} safe fix(es); skipped ${repaired.skippedUnsafeIds.length} stylized/review item(s). Score: ${repaired.beforeReport.overallScore} -> ${repaired.afterReport.overallScore}.`)
    })

    this.bodyEl?.querySelector('#wb-mm-build')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      const profile = this.project.rigProfiles[0]
      if (meshes.length === 0 || profile === undefined) return
      const skel = this.editor.skeleton
      const db = this.editor.motionMatching.build_database({
        clips: this.get_editor_clips(),
        skeleton: skel,
        registry: this.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry),
        profile,
        sampleRateHz: 15
      })
      this.log(`Motion Matching DB built: ${db.frames.length} frames across ${db.clipIds.length} clip(s).`)
    })

    this.bodyEl?.querySelector('#wb-mm-query')?.addEventListener('click', () => {
      const sel = this.editor.motionMatching.query_best_match({
        desiredVelocity: [1.5, 0, 1.5],
        desiredTrajectory: [
          { dtSeconds: 0.2, localPosXZ: [0.3, 0.3], localYawRad: 0.35 },
          { dtSeconds: 0.4, localPosXZ: [0.7, 0.5], localYawRad: 0.7 },
          { dtSeconds: 0.6, localPosXZ: [1.2, 0.6], localYawRad: 0.9 }
        ]
      })
      this.log(`Best Match: "${sel.selected.frame.clipId}" @ ${sel.selected.frame.timeSeconds.toFixed(2)}s (cost=${sel.selected.totalCost}, traj=${sel.selected.trajectoryCost}).`)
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
      const meshes = this.editor.meshes
      const clipId = this.get_editor_clip_id()
      const clip = clipId !== null ? this.get_editor_clips().get(clipId) : undefined
      const profile = this.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.log('Need an active skinned mesh, clip, and mapped rig profile.')
        return
      }
      const skel = this.editor.skeleton
      const restPose = PoseAdapter.capture_rest_pose(skel, this.editor.registry)
      const workerInput = ContactAnalyzer.build_worker_input({
        clip,
        clipId: clipId!,
        skeleton: skel,
        registry: this.editor.registry,
        restPose,
        profile,
        existingTracks: this.project.contactTracks
      })

      const ac = new AbortController()
      this.activeWorkerAbort = ac
      this.editor.pendingWorkerFallback = null
      this.render()

      void AutomationWorkerClient.analyze_contacts(workerInput, { signal: ac.signal, allowMainThreadFallback })
        .then((out) => {
          if (this.activeWorkerAbort !== ac) return
          this.activeWorkerAbort = null
          this.editor.pendingWorkerFallback = null
          for (const tr of out.tracks) {
            const idx = this.project.contactTracks.findIndex((t) => t.clipId === tr.clipId && t.limbId === tr.limbId)
            if (idx >= 0) this.project.contactTracks[idx] = tr
            else this.project.contactTracks.push(tr)
          }
          this.log(`Worker analyzed ${out.tracks.length} contact track(s) [${workerInput.interpretation}, speed=${workerInput.suggestedTravelSpeedMps} m/s, slip=${out.beforeSlipMeters}m -> ${out.afterSlipMeters}m].`)
        })
        .catch((err) => {
          if (this.activeWorkerAbort !== ac) return
          this.activeWorkerAbort = null
          if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
            this.editor.pendingWorkerFallback = 'contacts'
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
      const meshes = this.editor.meshes
      const clipId = this.get_editor_clip_id()
      const clip = clipId !== null ? this.get_editor_clips().get(clipId) : undefined
      const profile = this.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.log('Cannot bake without active mesh, clip, and rig profile.')
        return
      }
      const skel = this.editor.skeleton
      const contactMap = new Map(this.project.contactTracks.filter((t) => t.clipId === clipId).map((t) => [t.limbId, t]))
      const result = AnimationBaker.bake_clip({
        clip,
        clipId: clipId!,
        skeleton: skel,
        registry: this.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry),
        rigProfile: profile,
        contactTracks: contactMap,
        secondaryProfile: this.project.secondaryMotionProfiles[0],
        obstacles: create_default_test_obstacles(),
        loop: true,
        inPlaceOutput: true,
        enableGrounding: this.runtime.enableGrounding,
        enableSecondaryMotion: this.runtime.enableSecondaryMotion
      })
      this.editor.lastBakedClip = result.bakedClip
      this.project.bakes.push(result.record)
      this.log(`Baked "${result.bakedClip.name}" (${result.bakedClip.tracks.length} tracks, endpointErr=${result.record.endpointErrorMax}m). Ready to download as GLB or FBX.`)
    })

    this.bodyEl?.querySelector('#wb-download-baked-glb')?.addEventListener('click', () => {
      if (this.editor.lastBakedClip === null || this.host.export_baked_clip === undefined) return
      void this.run_validated_export('glb-standard')
    })

    this.bodyEl?.querySelector('#wb-download-baked-fbx')?.addEventListener('click', () => {
      if (this.editor.lastBakedClip === null || this.host.export_baked_clip === undefined) return
      void this.run_validated_export('fbx-standard')
    })

    this.bodyEl?.querySelector<HTMLSelectElement>('#wb-gait-preset')?.addEventListener('change', (e) => {
      this.editor.selectedGaitPreset = (e.target as HTMLSelectElement).value as QuadrupedGaitPreset
    })

    this.bodyEl?.querySelector('#wb-calibrate-loco')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      const clipId = this.get_editor_clip_id()
      const clip = clipId !== null ? this.get_editor_clips().get(clipId) : undefined
      const profile = this.project.rigProfiles[0]
      if (meshes.length === 0 || clip === undefined || profile === undefined) {
        this.log('Need an active mesh, clip, and mapped rig profile to calibrate movement.')
        return
      }
      const speedVal = Number(this.bodyEl?.querySelector<HTMLInputElement>('#wb-cal-speed')?.value ?? this.editor.calibrationTargetSpeedMps) || 1.6
      this.editor.calibrationTargetSpeedMps = speedVal
      const skel = this.editor.skeleton
      const cal = LocomotionSystem.calibrate_movement({
        clip,
        clipId: clipId!,
        skeleton: skel,
        registry: this.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry),
        profile,
        targetTravelSpeedMps: speedVal
      })
      this.editor.lastCalibration = cal
      for (const tr of cal.calibratedTracks) {
        const idx = this.project.contactTracks.findIndex((t) => t.clipId === tr.clipId && t.limbId === tr.limbId)
        if (idx >= 0) this.project.contactTracks[idx] = tr
        else this.project.contactTracks.push(tr)
      }
      this.log(cal.summary)
    })

    this.bodyEl?.querySelector('#wb-apply-gait')?.addEventListener('click', () => {
      const profile = this.project.rigProfiles[0]
      const clipId = this.get_editor_clip_id() ?? 'active_clip'
      const dur = this.get_editor_clips().get(clipId)?.duration ?? 1.0
      if (profile === undefined) return
      const intervals = LocomotionSystem.generate_gait_contact_intervals(profile, this.editor.selectedGaitPreset, dur)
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
            expectedTravelSpeedMps: GAIT_PRESETS[this.editor.selectedGaitPreset].referenceSpeedMps,
            expectedTravelDirection: [0, 0, 1]
          },
          sourceHash: 'gait_preset',
          stale: false
        }
        const idx = this.project.contactTracks.findIndex((t) => t.clipId === clipId && t.limbId === limbId)
        if (idx >= 0) this.project.contactTracks[idx] = track
        else this.project.contactTracks.push(track)
      }
      this.log(`Applied "${this.editor.selectedGaitPreset}" gait phase sequence across ${profile.supportLimbs.length} limb(s).`)
    })
  }

  private resolve_active_weapon_object (): { object: Object3D, name: string, parentBone: Bone | null } | null {
    if (this.editor.importedWeaponObject !== null) {
      const skel = this.editor.skeleton
      const bone = skel?.bones.find((b) => b.name === this.editor.weaponConfirmState.parentBoneName) ?? null
      return { object: this.editor.importedWeaponObject, name: this.editor.importedWeaponName || 'imported_weapon', parentBone: bone }
    }
    const rigBones = new Set(this.editor.registry.get_registered_bones())
    const attached = (this.host.get_attached_props?.() ?? []).filter((prop) =>
      prop.parentBone !== null && rigBones.has(prop.parentBone))
    if (attached.length > 0) {
      const first = attached[0]
      return { object: first.object, name: first.name, parentBone: first.parentBone }
    }
    return null
  }

  private bind_combat_actions (): void {
    this.bodyEl?.querySelector('#wb-cg-add-combo')?.addEventListener('click', () => {
      const clips = Array.from(this.get_editor_clips().keys())
      const clipId = this.get_editor_clip_id() ?? clips[0] ?? 'clip_attack'
      const nodes = this.editor.combatGraph.get_document().nodes
      const prevNode = nodes[nodes.length - 1]
      const added = this.editor.combatGraph.add_action_node({
        label: `Combo ${nodes.length}`,
        kind: nodes.length >= 3 ? 'finisher' : 'combo',
        clipId,
        damage: 25 + nodes.length * 8
      })
      if (prevNode !== undefined) {
        this.editor.combatGraph.connect_nodes(prevNode.nodeId, added.nodeId)
      }
      if (this.project.combatProfiles[0] !== undefined) {
        this.project.combatProfiles[0] = this.editor.combatGraph.compile_to_combat_profile(this.project.combatProfiles[0])
        this.project.combatGraphs = [this.editor.combatGraph.get_document()]
      }
      this.log(`Added combat node "${added.label}" and compiled combo transitions.`)
    })

    this.bodyEl?.querySelector('#wb-cg-compile')?.addEventListener('click', () => {
      if (this.project.combatProfiles[0] === undefined) return
      this.project.combatProfiles[0] = this.editor.combatGraph.compile_to_combat_profile(this.project.combatProfiles[0])
      this.project.combatGraphs = [this.editor.combatGraph.get_document()]
      this.log(`Compiled ${this.project.combatProfiles[0].actions.length} action(s) from visual combat graph.`)
    })

    this.bodyEl?.querySelector('#wb-cg-analyze')?.addEventListener('click', () => {
      const combat = this.project.combatProfiles[0]
      if (combat === undefined) return
      this.editor.lastCombatAnalysis = CombatAuthoringGraph.analyze_combat_profile(
        combat,
        this.project.attachments,
        this.get_editor_clips()
      )
      this.log(`Combat Analysis: reach=${this.editor.lastCombatAnalysis.minReachMeters}..${this.editor.lastCombatAnalysis.maxReachMeters}m, combos=${this.editor.lastCombatAnalysis.comboReachableCount}, weaponClasses=${this.editor.lastCombatAnalysis.weaponComparison.length}.`)
    })

    const runColliderJob = (allowMainThreadFallback: boolean): void => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) {
        this.log('Load a skinned mesh first.')
        return
      }
      const workerInput = ColliderFitter.build_worker_input({
        meshes,
        skeleton: this.editor.skeleton,
        registry: this.editor.registry
      })
      const ac = new AbortController()
      this.activeWorkerAbort = ac
      this.editor.pendingWorkerFallback = null
      this.render()

      void AutomationWorkerClient.fit_colliders(workerInput, { signal: ac.signal, allowMainThreadFallback })
        .then((out) => {
          if (this.activeWorkerAbort !== ac) return
          this.activeWorkerAbort = null
          this.editor.pendingWorkerFallback = null
          if (this.project.combatProfiles[0] !== undefined) {
            this.project.combatProfiles[0].hurtboxes = out.hurtboxes
          }
          if (this.project.secondaryMotionProfiles[0]?.chains[0] !== undefined) {
            this.project.secondaryMotionProfiles[0].chains[0].colliders = out.secondaryColliders
          }
          this.log(`Worker fitted ${out.hurtboxes.length} hurtbox(es), ${out.secondaryColliders.length} collider(s), ${out.anatomicalTraces.length} anatomical trace(s).`)
        })
        .catch((err) => {
          if (this.activeWorkerAbort !== ac) return
          this.activeWorkerAbort = null
          if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
            this.editor.pendingWorkerFallback = 'colliders'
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
      const editor = this.editor
      void file.arrayBuffer().then(async (buf) => {
        const loader = new GLTFLoader()
        const gltf = await loader.parseAsync(buf, '')
        if (this.editors.get(editor.registry.get_rig_id()) !== editor) return
        editor.importedWeaponObject = gltf.scene
        editor.importedWeaponName = file.name.replace(/\.[^.]+$/, '')
        const skel = editor.skeleton
        const bone = skel?.bones.find((b) => b.name === editor.weaponConfirmState.parentBoneName) ??
          skel?.bones.find((b) => /right.*hand|hand.*r/i.test(b.name)) ??
          skel?.bones[0]
        if (bone !== undefined) {
          bone.add(gltf.scene)
          editor.weaponConfirmState.parentBoneName = bone.name
        }
        this.log(`Imported weapon "${file.name}". Click "Inspect Weapon Geometry" to compute grip & tip anchors.`)
      }).catch((err) => {
        this.log(`Weapon import failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    })

    this.bodyEl?.querySelector('#wb-prepare-weapon')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) {
        this.log('Load a rigged character first.')
        return
      }
      const weapon = this.resolve_active_weapon_object()
      if (weapon === null) {
        this.log('No weapon equipped or imported. Attach a prop in the Props dock or click "Import Weapon GLB" first.')
        return
      }

      const skel = this.editor.skeleton
      const selectedBoneName = this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wp-bone')?.value ?? weapon.parentBone?.name
      const hand = skel.bones.find((b) => b.name === selectedBoneName) ?? weapon.parentBone ?? skel.bones[0]
      const weaponClass = (this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wp-class')?.value ?? 'sword') as WeaponPreparationProposal['weaponClass']
      const clipId = this.get_editor_clip_id()
      const clip = clipId !== null ? this.get_editor_clips().get(clipId) : undefined

      try {
        const prep = ColliderFitter.prepare_weapon({
          weaponMesh: weapon.object,
          weaponId: weapon.name,
          weaponClass,
          parentBoneId: this.editor.registry.get_bone_id(hand) ?? hand.name,
          parentBoneName: hand.name,
          sampleClip: clip,
          skeleton: skel,
          registry: this.editor.registry,
          restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry)
        })
        this.editor.lastWeaponProposal = prep
        this.editor.weaponConfirmState = {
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
      const meshes = this.editor.meshes
      if (meshes.length === 0) return
      const skel = this.editor.skeleton
      const boneName = this.bodyEl?.querySelector<HTMLSelectElement>('#wb-wp-bone')?.value ?? this.editor.weaponConfirmState.parentBoneName
      const bone = skel.bones.find((b) => b.name === boneName) ?? skel.bones[0]
      const boneId = this.editor.registry.get_bone_id(bone) ?? bone.name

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

      this.editor.weaponConfirmState = {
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
      this.editor.equipment.set_anchors(this.project.attachments)

      if (this.project.combatProfiles[0] !== undefined) {
        const len = new Vector3(...grip).distanceTo(new Vector3(...tip))
        this.project.combatProfiles[0].traces = [
          {
            traceId: 'tr_main_weapon',
            label: `${this.editor.lastWeaponProposal?.weaponClass ?? 'Weapon'} Trace`,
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
    this.bodyEl?.querySelector<HTMLSelectElement>('#wb-locomotion-mode')?.addEventListener('change', (e) => {
      this.editor.locomotionMode = (e.target as HTMLSelectElement).value as 'clip' | 'motion-matching'
      if (this.editor.locomotionMode === 'motion-matching') {
        const meshes = this.editor.meshes
        const profile = this.project.rigProfiles[0]
        if (meshes.length > 0 && profile !== undefined && this.editor.motionMatching.get_database().frames.length === 0) {
          this.editor.motionMatching.build_database({
            clips: this.get_editor_clips(),
            skeleton: this.editor.skeleton,
            registry: this.editor.registry,
            restPose: PoseAdapter.capture_rest_pose(this.editor.skeleton, this.editor.registry),
            profile,
            sampleRateHz: 15
          })
        }
        this.runtime.set_actor_locomotion_mode('actor_player', 'motion-matching', this.editor.motionMatching)
      } else {
        this.runtime.set_actor_locomotion_mode('actor_player', 'clip')
      }
      this.log(`Locomotion mode set to "${this.editor.locomotionMode}".`)
    })
    this.bodyEl?.querySelector('#wb-test-move-turn')?.addEventListener('click', () => {
      if (!this.testModeActive) this.launch_test_scenario()
      this.playtest.submit_player_input({
        actorId: 'actor_player',
        moveInput: [0.8, 0.6],
        turnInput: 0.9,
        actionTriggerId: null,
        blocking: false,
        parryPressed: false
      })
      const summary = this.playtest.step_once()
      this.update_3d_diagnostics()
      const p = this.runtime.get_actor('actor_player')
      this.log(`Moved tick ${summary.tick} (${this.editor.locomotionMode}${p?.lastMotionMatchClipId ? ` -> ${p.lastMotionMatchClipId}` : ''}).`)
    })
    this.bodyEl?.querySelector('#wb-start-test')?.addEventListener('click', () => {
      this.launch_test_scenario()
    })
    this.bodyEl?.querySelector('#wb-step-test')?.addEventListener('click', () => {
      const summary = this.playtest.step_once()
      if (summary.combatEvents.length > 0) {
        this.hitboxDebugger.record_events(summary.tick, summary.simulationTime, summary.combatEvents)
      }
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
    this.bodyEl?.querySelector('#wb-studio-paired')?.addEventListener('click', () => {
      if (!this.testModeActive) this.launch_test_scenario()
      const ok = this.studio.trigger_paired_interaction('pair_default_clash', this.playtest)
      this.update_3d_diagnostics()
      this.log(ok ? 'Triggered synchronized paired interaction between Player and Target.' : 'Launch Test Arena first to trigger paired interaction.')
    })
    this.bodyEl?.querySelector('#wb-studio-proportions')?.addEventListener('click', () => {
      if (this.studio.list_characters().length < 2) this.launch_test_scenario()
      const rep = this.studio.evaluate_proportion_interaction('actor_player', 'actor_target')
      this.log(rep !== null ? rep.notes : 'Need 2 studio characters to evaluate proportions.')
    })
  }

  private bind_auto_export_actions (): void {
    this.bodyEl?.querySelector<HTMLSelectElement>('#wb-export-preset')?.addEventListener('change', (e) => {
      this.exportPreset = (e.target as HTMLSelectElement).value as UniversalExportPreset
    })

    this.bodyEl?.querySelector('#wb-inspect-export')?.addEventListener('click', () => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) {
        this.log('Load a rigged character first.')
        return
      }
      const skel = this.editor.skeleton
      this.lastExportInspection = UniversalExportCenter.inspect_for_export({
        preset: this.exportPreset,
        project: this.project,
        skinnedMeshes: meshes,
        skeleton: skel,
        registry: this.editor.registry,
        clips: Array.from(this.get_editor_clips().values()),
        profile: this.project.rigProfiles[0]
      })
      this.log(this.lastExportInspection.summary)
    })

    this.bodyEl?.querySelector('#wb-run-validated-export')?.addEventListener('click', () => {
      void this.run_validated_export(this.exportPreset)
    })

    const buildContext = () => {
      const meshes = this.editor.meshes
      if (meshes.length === 0) throw new Error('Load a skinned mesh first.')
      const skel = this.editor.skeleton
      return {
        project: this.project,
        skeleton: skel,
        skinnedMeshes: meshes,
        registry: this.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry),
        clips: this.get_editor_clips()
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
        this.editor.pendingWorkerFallback = null
        this.render()
        void this.editor.automation.preview_async(ctx, this.editor.activeRecipe, ac.signal, allowMainThreadFallback)
          .then((proposal) => {
            if (this.activeWorkerAbort !== ac) return
            this.activeWorkerAbort = null
            this.editor.pendingWorkerFallback = null
            this.editor.lastProposal = proposal
            this.log(`Worker preview ready: ${proposal.contactAnalyses.length} clip analyses, score=${proposal.preflightValidation?.score ?? 100}.`)
          })
          .catch((err) => {
            if (this.activeWorkerAbort !== ac) return
            this.activeWorkerAbort = null
            if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
              this.editor.pendingWorkerFallback = 'analyze'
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
      if (this.editor.lastProposal === null) return
      try {
        const ctx = buildContext()
        const res = this.editor.automation.apply(ctx, this.editor.lastProposal)
        this.project = res.project
        this.log(`Applied ${res.appliedCount} item(s) (${res.skippedStaleCount} stale skipped).`)
      } catch (err) {
        this.log(err instanceof Error ? err.message : String(err))
      }
    })

    this.bodyEl?.querySelector('#wb-auto-undo')?.addEventListener('click', () => {
      const prev = this.editor.automation.undo_last_apply()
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
        void this.editor.automation.batch({
          context: ctx,
          recipe: this.editor.activeRecipe,
          itemClipIds: clipIds,
          signal: ac.signal
        }).then(({ report, updatedProject }) => {
          if (this.activeWorkerAbort !== ac) return
          this.activeWorkerAbort = null
          this.project = updatedProject
          this.log(`Batch finished: ${report.successCount} ok, ${report.failureCount} failed, score=${report.validationScore}.`)
        }).catch((err) => {
          if (this.activeWorkerAbort !== ac) return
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
        const report = this.editor.automation.validate(ctx)
        this.log(`Preflight ${report.passed ? 'PASSED' : 'FAILED'} (score=${report.score}, issues=${report.issues.length}).`)
      } catch (err) {
        this.log(err instanceof Error ? err.message : String(err))
      }
    })

    this.bodyEl?.querySelector('#wb-save-project')?.addEventListener('click', () => {
      void this.run_validated_export('m2m-project')
    })

    const loadInput = this.bodyEl?.querySelector<HTMLInputElement>('#wb-load-project-input')
    this.bodyEl?.querySelector('#wb-load-project')?.addEventListener('click', () => {
      loadInput?.click()
    })
    loadInput?.addEventListener('change', () => {
      const file = loadInput.files?.[0]
      if (file === undefined) return
      void file.arrayBuffer()
        .then((buf) => ProjectArchive.unpack(new Uint8Array(buf)))
        .then(async ({ project, assets }) => {
          const loader = new GLTFLoader()
          const characters: ArchivedCharacter[] = []
          for (const asset of project.assets) {
            const bytes = assets.get(asset.path)
            if (asset.kind !== 'character' || asset.format !== 'glb' || bytes === undefined) continue
            const gltf = await loader.parseAsync(new Uint8Array(bytes).buffer, '')
            const meshes: SkinnedMesh[] = []
            gltf.scene.traverse((object) => {
              const mesh = object as SkinnedMesh
              if (mesh.isSkinnedMesh) {
                if (asset.rigId !== undefined) mesh.userData.m2mRigId = asset.rigId
                meshes.push(mesh)
              }
            })
            if (meshes.length === 0) throw new Error(`Character asset "${asset.path}" has no skinned meshes.`)
            const clips = new Map<string, AnimationClip>()
            for (const clip of gltf.animations) {
              const metadata = project.clips.find((entry) => entry.name === clip.name &&
                (entry.assetId !== undefined
                  ? entry.assetId === asset.assetId
                  : entry.assetPath === asset.path || asset.clipIds?.includes(entry.clipId) === true) &&
                (entry.rigId === undefined || entry.rigId === asset.rigId))
              clips.set(metadata?.clipId ?? clip.name, clip)
            }
            characters.push({ root: gltf.scene, meshes, clips })
          }
          this.set_project(project, assets, characters)
          this.log(`Loaded .m2m.zip "${project.name}" (${project.secondaryMotionProfiles[0]?.chains.length ?? 0} chain(s), ${project.animationStacks?.length ?? 0} stack(s)).`)
        })
        .catch((err) => {
          this.log(`Load failed: ${err instanceof Error ? err.message : String(err)}`)
        })
    })

    this.bodyEl?.querySelector('#wb-export-player')?.addEventListener('click', () => {
      void this.run_validated_export('standalone-player')
    })
  }

  private refresh_clip_metadata (editor = this.editor): void {
    for (const [clipId, clip] of this.get_editor_clips(editor)) {
      const existing = this.project.clips.find((entry) => entry.clipId === clipId)
      if (existing !== undefined) {
        existing.name = clip.name
        existing.duration = clip.duration
      } else {
        this.project.clips.push({
          clipId, name: clip.name, duration: clip.duration, fps: 30, loop: true, rootMotion: false,
          sourceHash: compute_content_hash(`${clip.name}:${clip.duration}`)
        })
      }
    }
  }

  private async build_assets_for_package (project: MotionProject): Promise<Map<string, Uint8Array>> {
    const blobs = new Map(this.archivedAssets)
    for (const [rigId, editor] of this.editors) {
      const clips = new Map(this.get_editor_clips(editor))
      if (editor.lastBakedClip !== null) clips.set(editor.lastBakedClip.name, editor.lastBakedClip)
      const bytes = await this.host.build_character_glb_bytes?.(Array.from(clips.values()), editor.meshes)
      if (bytes === null || bytes === undefined || bytes.byteLength === 0) continue
      const existing = project.assets.find((asset) => asset.kind === 'character' && asset.rigId === rigId)
      const path = existing?.path ?? (project.rigs.length === 1 ? 'character.glb' : `characters/${encodeURIComponent(rigId)}.glb`)
      const asset = {
        assetId: existing?.assetId ?? `character_${rigId}`,
        kind: 'character' as const,
        path,
        format: 'glb' as const,
        hash: compute_content_hash(bytes),
        rigId,
        clipIds: Array.from(clips.keys())
      }
      blobs.set(path, bytes)
      const index = project.assets.indexOf(existing!)
      if (index >= 0) project.assets[index] = asset
      else project.assets.push(asset)
      for (const [clipId, clip] of clips) {
        let metadata = project.clips.find((entry) => entry.clipId === clipId && (entry.rigId === rigId || entry.rigId === undefined))
        if (metadata === undefined) {
          metadata = { clipId, rigId, name: clip.name, duration: clip.duration, fps: 30, loop: true, rootMotion: false, sourceHash: asset.hash }
          project.clips.push(metadata)
        }
        metadata.rigId = rigId
        metadata.assetPath = path
        metadata.assetId = asset.assetId
      }
    }
    for (const scenario of project.scenarios) {
      for (const actor of scenario.actors) {
        const asset = resolve_character_asset(project, actor)
        if (asset !== undefined) actor.characterAssetId = asset.assetId
      }
    }
    return blobs
  }

  public async run_validated_export (preset: UniversalExportPreset): Promise<void> {
    const meshes = this.editor.meshes
    if (meshes.length === 0) {
      this.log('Load a rigged character first before exporting.')
      return
    }
    if (this.exportInProgress) return
    if (Array.from(this.editors.values()).some((editor) => editor.registry.get_pending_reviews().length > 0)) {
      this.log('Review bone identities for each character before exporting.')
      return
    }
    const unowned = this.get_unassigned_clips().filter((clip) => clip.reason !== 'owner-unloaded')
    if (unowned.length > 0) {
      this.log(`Assign ${unowned.length} animation clip(s) to a character before exporting: ${unowned.map((clip) => `"${clip.name}"`).join(', ')}.`)
      this.render()
      return
    }
    this.refresh_clip_metadata()
    this.sync_animation_stacks_to_project()
    const project = structuredClone(this.get_project())
    const skel = this.editor.skeleton
    const clips = Array.from(this.get_editor_clips().values())
    if (this.editor.lastBakedClip !== null && !clips.includes(this.editor.lastBakedClip)) {
      clips.push(this.editor.lastBakedClip)
    }

    this.exportInProgress = true
    if (this.bodyEl !== null) this.bodyEl.inert = true
    this.render_character_selector()
    try {
      const result = await UniversalExportCenter.execute_validated_export({
        preset,
        project,
        skinnedMeshes: meshes,
        skeleton: skel,
        registry: this.editor.registry,
        clips,
        profile: this.project.rigProfiles[0],
        exportBakedClip: this.host.export_baked_clip !== undefined
          ? async (fmt) => {
            const clipToExport = this.editor.lastBakedClip ?? clips[0]
            if (clipToExport === undefined) {
              throw new Error('No animation clip available to export.')
            }
            await this.host.export_baked_clip!(clipToExport, fmt, clipToExport.name, meshes)
          }
          : undefined,
        buildAssetBlobs: () => this.build_assets_for_package(project),
        recordedInputs: this.playtest.get_recorded_frames()
      })

      this.lastExportInspection = result.report
      if (result.blocked || !result.executed) {
        this.log(result.reason)
        return
      }
      if (result.bytes !== undefined && result.filename !== undefined && result.mimeType !== undefined) {
        this.trigger_download(result.bytes, result.filename, result.mimeType)
      }
      this.log(result.reason)
    } catch (err) {
      this.log(`Validated export error: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      this.exportInProgress = false
      if (this.bodyEl !== null) this.bodyEl.inert = false
      this.render_character_selector()
    }
  }

  private map_contact_tracks_for_actor (
    sourceProfile: RigCapabilityProfile,
    targetProfile: RigCapabilityProfile,
    clipId: string,
    tracks = this.project.contactTracks
  ): Map<string, ContactTrack> {
    const out = new Map<string, ContactTrack>()
    const tracksToUse = tracks.filter((track) => track.clipId === clipId)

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
    const meshes = this.editor.meshes
    if (meshes.length === 0) {
      this.log('Load a character first before launching Test Mode.')
      return
    }
    this.sync_from_host()
    if (this.editor.registry.get_pending_reviews().length > 0 || this.project.combatProfiles[0] === undefined) {
      this.log('Review this character’s bone identities before launching Test Mode.')
      return
    }
    const skel = this.editor.skeleton
    const profile = this.project.rigProfiles[0]
    const combat = this.project.combatProfiles[0]
    const sec = this.project.secondaryMotionProfiles[0]
    const clips = this.get_editor_clips()
    const defaultClipId = this.get_editor_clip_id() ?? Array.from(clips.keys())[0] ?? 'idle'

    const targetEditor = Array.from(this.editors.values()).find((editor) =>
      editor !== this.editor && editor.initialized && editor.registry.get_pending_reviews().length === 0)
    const full = this.get_project()
    const targetProject = targetEditor === undefined ? this.project : split_rig_project(full, targetEditor.registry.get_rig_id(), true)
    const targetSkel = targetEditor?.skeleton ?? skel.clone()
    const targetReg = targetEditor?.registry ?? new RigIdentityRegistry(profile.rigId, this.host.get_skeleton_type())
    if (targetEditor === undefined) targetReg.register_skeleton(targetSkel)
    const targetProfile = targetProject.rigProfiles[0]
    const targetCombat = targetProject.combatProfiles[0]
    const targetSecondary = targetProject.secondaryMotionProfiles[0]
    const targetEquipment = targetEditor?.equipment ?? this.editor.equipment
    const targetClips = targetEditor === undefined ? clips : this.get_editor_clips(targetEditor)
    const targetClipId = targetEditor === undefined ? defaultClipId : targetClips.keys().next().value ?? 'idle'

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
          label: targetEditor?.label ?? 'Test Target',
          team: 'enemy',
          rigId: targetProfile.rigId,
          combatProfileId: targetCombat.profileId,
          position: [0, 0, 1.1],
          yawRadians: Math.PI,
          behavior: 'stationary',
          moveSpeedMps: 2.0
        }
      ]
    }
    this.project.scenarios = [scenario, ...this.project.scenarios.filter((saved) => saved.scenarioId !== scenario.scenarioId)]

    const playerContacts = this.map_contact_tracks_for_actor(profile, profile, defaultClipId)
    const targetContacts = this.map_contact_tracks_for_actor(targetProfile, targetProfile, targetClipId, targetProject.contactTracks)

    this.studio.add_or_update_character({
      actorId: 'actor_player',
      label: 'Player',
      team: 'player',
      behavior: 'player-controlled',
      skeleton: skel,
      skinnedMeshes: meshes,
      registry: this.editor.registry,
      rigProfile: profile,
      combatProfile: combat,
      secondaryProfile: sec,
      equipment: this.editor.equipment,
      clips,
      contactTracks: playerContacts,
      defaultClipId,
      spawnPosition: [0, 0, 0],
      spawnYawRadians: 0,
      moveSpeedMps: 2.8
    })
    this.studio.add_or_update_character({
      actorId: 'actor_target',
      label: targetEditor?.label ?? 'Test Target',
      team: 'enemy',
      behavior: 'stationary',
      skeleton: targetSkel,
      skinnedMeshes: targetEditor?.meshes,
      registry: targetReg,
      rigProfile: targetProfile,
      combatProfile: targetCombat,
      secondaryProfile: targetSecondary,
      equipment: targetEquipment,
      clips: targetClips,
      contactTracks: targetContacts,
      defaultClipId: targetClipId,
      spawnPosition: [0, 0, 1.1],
      spawnYawRadians: Math.PI,
      moveSpeedMps: 2.0
    })
    this.studio.remove_paired_interaction('pair_default_clash')
    if (targetClips.has(targetClipId) && combat.defaultActionId !== '') this.studio.add_paired_interaction({
      interactionId: 'pair_default_clash',
      label: 'Synchronized Clash',
      kind: 'parry-clash',
      initiatorActorId: 'actor_player',
      responderActorId: 'actor_target',
      initiatorActionId: combat.defaultActionId,
      responderReactionClipId: targetClipId,
      relativeOffsetMeters: [0, 0, 1.0],
      syncFacing: true,
      durationSeconds: 0.5
    })
    this.project.pairedInteractions = this.studio.list_paired_interactions()

    if (this.editor.locomotionMode === 'motion-matching' && this.editor.motionMatching.get_database().frames.length === 0 && clips.size > 0) {
      this.editor.motionMatching.build_database({
        clips,
        skeleton: skel,
        registry: this.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry),
        profile,
        sampleRateHz: 15
      })
    }

    this.playtest.setup_scenario(scenario, [
      {
        actorId: 'actor_player',
        team: 'player',
        position: new Vector3(0, 0, 0),
        yawRadians: 0,
        moveSpeedMps: 2.8,
        skeleton: skel,
        registry: this.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.editor.registry),
        rigProfile: profile,
        combatProfile: combat,
        secondaryProfile: sec,
        equipment: this.editor.equipment,
        clips,
        contactTracks: playerContacts,
        defaultClipId,
        locomotionMode: this.editor.locomotionMode,
        motionMatching: this.editor.motionMatching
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
        secondaryProfile: targetSecondary,
        equipment: targetEquipment,
        clips: targetClips,
        contactTracks: targetContacts,
        defaultClipId: targetClipId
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
