import { AnimationMixer, BufferAttribute, type AnimationClip, type Bone, type Object3D, type Scene, Skeleton, type SkinnedMesh } from 'three'
import { NonDestructiveAnimationStack } from '../animation-editor/NonDestructiveAnimationStack.ts'
import { type WeaponPreparationProposal } from '../asset-analysis/ColliderFitter.ts'
import {
  UniversalExportCenter,
  type UniversalExportInspectionReport,
  type UniversalExportPreset
} from '../asset-validation/UniversalExportCenter.ts'
import {
  AutomationEngine,
  type AutomationProposal,
  compute_content_hash,
  create_default_automation_recipe
} from '../automation/AutomationEngine.ts'
import { CombatAuthoringGraph, type CombatAnalysisReport, HitboxDebugRecorder } from '../combat/CombatAuthoringGraph.ts'
import { EquipmentManager } from '../combat/EquipmentManager.ts'
import { type MovementCalibrationResult, type QuadrupedGaitPreset } from '../locomotion/LocomotionSystem.ts'
import { MotionMatchingEngine } from '../motion-matching/MotionMatchingEngine.ts'
import { MotionRuntime } from '../motion-runtime/MotionRuntime.ts'
import { DiagnosticOverlayPool } from '../playtest/DiagnosticOverlayPool.ts'
import { MultiCharacterStudio } from '../playtest/MultiCharacterStudio.ts'
import { PlaytestRunner, create_default_test_obstacles } from '../playtest/PlaytestRunner.ts'
import { resolve_character_asset } from '../project/ProjectRigReferences.ts'
import {
  type ActionDefinition,
  type CombatProfile,
  type MotionProject,
  type RigCapabilityProfile,
  create_default_motion_project
} from '../project/ProjectSchema.ts'
import { BoneChainEditor } from '../rigging/BoneChainEditor.ts'
import { type AnatomyAnalysisReport } from '../rigging/CharacterAnatomyAnalyzer.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { collect_skin_bones, RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { TailBuilder } from '../rigging/TailBuilder.ts'
import { type TailBehaviorPreset, type WingFlightMode } from '../secondary-motion/ProceduralWingTailSystem.ts'
import { has_rig_project_data, merge_rig_project, split_rig_project } from './WorkbenchRigProject.ts'
import { ClipOwnershipRegistry, type OwnershipRig, type UnassignedClip } from './ClipOwnership.ts'
import { WorldCollisionBackend } from '../world/WorldCollisionBackend.ts'
import { NotificationCenter, type WorkbenchStatusType } from './ActionStatus.ts'
import { type HistoryManager } from '../history/HistoryManager.ts'
import { type WorkbenchViewport } from './WorkbenchViewport.ts'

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
  play_clip?: (clipId: string) => void
  pause_clip?: () => void
  history?: HistoryManager
  viewport?: WorkbenchViewport
  get_skeleton_type: () => string
  get_attached_props?: () => AttachedPropEntry[]
  export_baked_clip?: (clip: AnimationClip, format: 'glb' | 'fbx', fileName: string, meshes?: SkinnedMesh[]) => Promise<void>
  build_character_glb_bytes?: (clips: AnimationClip[], meshes: SkinnedMesh[], preserveKeys?: boolean) => Promise<Uint8Array | null>
}

export interface ArchivedCharacter {
  root: Object3D
  meshes: SkinnedMesh[]
  clips: Map<string, AnimationClip>
}

export function create_rig_editor (registry = new RigIdentityRegistry()) {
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
    generatedClips: new Map<string, AnimationClip>(),
    selectedClipId: null as string | null,
    lastAnatomyReport: null as AnatomyAnalysisReport | null,
    selectedEditBoneName: '',
    animationStacks: new Map<string, NonDestructiveAnimationStack>(),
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

export type RigEditorContext = ReturnType<typeof create_rig_editor>

export interface WorkbenchRigDraft {
  label: string
  selectedClipId: string | null
  bakedClipIds: string[]
  tail: RigEditorContext['tailFormState']
  weapon: RigEditorContext['weaponConfirmState']
  recipe: RigEditorContext['activeRecipe']
  selectedBone: string
  wingMode: WingFlightMode
  wingSpan?: number
  wingFrequency?: number
  wingRoots?: [string, string]
  tailPreset: TailBehaviorPreset
  gait: QuadrupedGaitPreset
  targetSpeed: number
  weaponObjectName?: string
  weaponName?: string
}

/** What the session needs from the shell that displays it. */
export interface WorkbenchView {
  /** Re-render the whole panel. */
  render: () => void
  /** Refresh the character picker after characters, the active one, or busy state change. */
  refresh_character_selector: () => void
  update_status?: () => void
}

/**
 * Shared state of the Workbench: the project, one editor per loaded character, and the simulation
 * runtime. Every workspace controller reads and edits this one session, so switching tabs never forks
 * project data and switching characters swaps a single active editor.
 */
export class WorkbenchSession {
  public readonly host: WorkbenchHostAdapter
  public project: MotionProject = create_default_motion_project('RigSmith Project')
  /** Editor of the active character; the others wait in {@link editors}. */
  public editor = create_rig_editor()
  public readonly editors = new Map<string, RigEditorContext>()
  /** Records of every inactive character, merged back in by {@link get_project}. */
  public otherRigs: MotionProject | null = null
  public exportInProgress = false
  public archivedAssets = new Map<string, Uint8Array>()
  public archivedCharacters: ArchivedCharacter[] = []
  public readonly clipOwnership = new ClipOwnershipRegistry()
  public readonly world = new WorldCollisionBackend(create_default_test_obstacles())
  public readonly runtime = new MotionRuntime(this.world)
  public readonly playtest = new PlaytestRunner(this.runtime)
  public readonly studio = new MultiCharacterStudio()
  public readonly hitboxDebugger = new HitboxDebugRecorder()
  public lastExportInspection: UniversalExportInspectionReport | null = null
  public activeWorkerAbort: AbortController | null = null
  public job: string | null = null
  public projectLoading = false
  public selectedTrackId: string = 'base'
  public testModeActive: boolean = false
  public showDiagnostics3D: boolean = true
  public readonly overlayPool = new DiagnosticOverlayPool('M2M Workbench Diagnostics')
  public readonly notifications = new NotificationCenter()
  private readonly recoveryAssets = new Map<string, { fingerprint: string, bytes: Uint8Array, hash: string }>()
  private previewMixer: AnimationMixer | null = null
  private previewOnHost = false
  private readonly hiddenHostMeshes = new Map<SkinnedMesh, boolean>()
  private readonly view: WorkbenchView

  constructor (host: WorkbenchHostAdapter, view: WorkbenchView) {
    this.host = host
    this.view = view
  }

  public render (): void {
    this.view.render()
  }

  public log (message: string, type: WorkbenchStatusType = 'completed', action?: string): void {
    const clipId = this.get_editor_clip_id()
    this.notifications.add({
      type, message, action, character: this.editor.label || undefined,
      clip: clipId === null ? undefined : this.available_clips().get(clipId)?.name
    })
    this.render()
  }

  public begin_job (message: string): AbortController | null {
    if (this.is_busy()) return null
    this.host.viewport?.stop()
    const controller = new AbortController()
    this.activeWorkerAbort = controller
    this.job = message
    this.log(message, 'working')
    return controller
  }

  public finish_job (controller: AbortController): boolean {
    if (this.activeWorkerAbort !== controller) return false
    this.activeWorkerAbort = null
    this.job = null
    return true
  }

  public set_job_progress (controller: AbortController, progress: string): void {
    if (this.activeWorkerAbort !== controller) return
    this.job = progress
    this.view.update_status?.()
  }

  public cancel_job (): void {
    const controller = this.activeWorkerAbort
    if (controller === null) return
    controller.abort()
    this.finish_job(controller)
    this.log('Analysis cancelled.', 'ready')
  }

  public is_busy (): boolean {
    return this.job !== null || this.exportInProgress || this.projectLoading
  }

  public dispose (): void {
    this.host.viewport?.stop()
    this.activeWorkerAbort?.abort()
    for (const character of this.archivedCharacters) character.root.removeFromParent()
    for (const [mesh, visible] of this.hiddenHostMeshes) mesh.visible = visible
    this.stop_preview()
    this.overlayPool.dispose()
  }

  /** Advances live Test Mode by one host frame. */
  public advance (deltaSeconds: number): void {
    if (!this.testModeActive) {
      this.previewMixer?.update(deltaSeconds)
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

  public get_project (): MotionProject {
    return this.otherRigs === null || !has_rig_project_data(this.otherRigs)
      ? this.project
      : merge_rig_project(this.project, this.otherRigs, this.editor.registry.get_rig_id())
  }

  public set_project (project: MotionProject, assets = new Map<string, Uint8Array>(), characters: ArchivedCharacter[] = []): void {
    this.host.viewport?.stop()
    this.activeWorkerAbort?.abort()
    this.activeWorkerAbort = null
    this.job = null
    this.stop_preview()
    for (const [mesh, visible] of this.hiddenHostMeshes) mesh.visible = visible
    this.hiddenHostMeshes.clear()
    if (characters.length > 0) {
      for (const mesh of this.host.get_active_skinned_meshes()) {
        this.hiddenHostMeshes.set(mesh, mesh.visible)
        mesh.visible = false
      }
    }
    this.testModeActive = false
    this.runtime.clear_actors()
    for (const character of this.archivedCharacters) character.root.removeFromParent()
    this.archivedCharacters = characters
    for (const character of characters) this.host.get_scene().add(character.root)
    for (const pair of this.studio.list_paired_interactions()) this.studio.remove_paired_interaction(pair.interactionId)
    for (const slot of this.studio.list_characters()) this.studio.remove_character(slot.actorId)
    this.editors.clear()
    this.recoveryAssets.clear()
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
    const id = this.editor.registry.get_rig_id()
    const recipe = project.recipes.find((entry) => entry.selectedModelIds.includes(id))
    if (recipe !== undefined) this.editor.activeRecipe = structuredClone(recipe)
    const savedChains = project.secondaryMotionProfiles[0]?.chains ?? []
    this.editor.tailBuilder.set_chains(savedChains)

    this.editor.equipment.set_anchors(project.attachments)
    const grip = project.attachments.find((anchor) => anchor.anchorId === 'anc_main_grip')
    const tip = project.attachments.find((anchor) => anchor.anchorId === 'anc_main_tip')
    const trace = project.combatProfiles[0]?.traces.find((entry) => entry.startAnchorId === grip?.anchorId && entry.endAnchorId === tip?.anchorId)
    if (grip !== undefined && tip !== undefined) {
      this.editor.weaponConfirmState.grip = [...grip.localTransform.position]
      this.editor.weaponConfirmState.tip = [...tip.localTransform.position]
      this.editor.weaponConfirmState.parentBoneName = project.rigs[0]?.bones.find((bone) => bone.boneId === grip.parentBoneId)?.name ?? ''
      if (trace !== undefined) this.editor.weaponConfirmState.radius = trace.radiusMeters
    }
    for (const [id, clip] of this.get_editor_clips()) {
      if (!id.startsWith('bake_')) continue
      this.editor.generatedClips.set(id, clip)
      this.editor.lastBakedClip = clip
    }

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

  public sync_animation_stacks_to_project (): void {
    const existing = [...(this.project.animationStacks ?? [])]
    const byClip = new Map(existing.map((s) => [s.targetClipId, s]))
    for (const [clipId, stack] of this.editor.animationStacks.entries()) {
      const data = stack.export_data()
      if (data.layers.length > 0 || byClip.has(clipId)) byClip.set(clipId, data)
    }
    this.project.animationStacks = Array.from(byClip.values())
  }

  /**
   * Clips owned by one character. Archived characters carry their own clips; host-library clips
   * use explicit ownership bindings so characters sharing joint names never trade clips.
   */
  public get_editor_clips (editor = this.editor): Map<string, AnimationClip> {
    const archived = this.archivedCharacters.find((character) => character.meshes.some((mesh) => editor.meshes.includes(mesh)))
    if (archived !== undefined) return archived.clips
    return this.clipOwnership.clips_for_rig(editor.registry.get_rig_id(), this.host.get_active_clips(), this.ownership_rigs())
  }

  public available_clips (editor = this.editor): Map<string, AnimationClip> {
    return new Map([...this.get_editor_clips(editor), ...editor.generatedClips])
  }

  public remember_bake (clip: AnimationClip): void {
    this.editor.lastBakedClip = clip
    this.editor.generatedClips.set(`bake_${clip.uuid}`, clip)
  }

  public preview_clip (clipId: string): boolean {
    const clip = this.available_clips().get(clipId)
    if (clip === undefined) return false
    const archived = this.archivedCharacters.find((character) => character.meshes.some((mesh) => this.editor.meshes.includes(mesh)))
    this.testModeActive = false
    this.editor.selectedClipId = clipId
    this.stop_preview()
    if (archived !== undefined) {
      this.previewMixer = new AnimationMixer(archived.root)
    } else if (this.editor.generatedClips.has(clipId) || this.editors.size > 1) {
      this.host.pause_clip?.()
      this.previewMixer = new AnimationMixer(this.editor.meshes[0])
    } else {
      this.previewOnHost = this.host.play_clip !== undefined
      this.host.play_clip?.(clipId)
    }
    this.previewMixer?.clipAction(clip).play()
    this.render()
    return true
  }

  public preview_result (clip: AnimationClip): void {
    this.stop_preview()
    this.testModeActive = false
    this.host.pause_clip?.()
    const archived = this.archivedCharacters.find((character) =>
      character.meshes.some((mesh) => this.editor.meshes.includes(mesh)))
    const root = archived?.root ?? this.editor.meshes[0]
    if (root === undefined) return
    this.previewMixer = new AnimationMixer(root)
    this.previewMixer.clipAction(clip).play()
    this.render()
  }

  public stop_preview (): void {
    if (this.previewOnHost) this.host.pause_clip?.()
    this.previewOnHost = false
    this.previewMixer?.stopAllAction()
    this.previewMixer = null
  }

  public is_previewing (): boolean { return this.previewMixer !== null || this.previewOnHost }

  private ownership_rigs (): OwnershipRig[] {
    return Array.from(this.editors, ([rigId, editor]) => ({
      rigId,
      targetNames: new Set([...editor.skeleton.bones.map((bone) => bone.name), ...editor.meshes.map((mesh) => mesh.name)])
    }))
  }

  /** Host-library clips that no loaded character owns; always empty for archived characters. */
  public get_unassigned_clips (): UnassignedClip[] {
    if (this.archivedCharacters.length > 0) return []
    return this.clipOwnership.unassigned(this.host.get_active_clips(), this.ownership_rigs())
  }

  public get_editor_clip_id (editor = this.editor): string | null {
    const current = this.host.get_current_clip_id()
    const clips = this.get_editor_clips(editor)
    const selected = editor.selectedClipId
    if (selected !== null && (clips.has(selected) || editor.generatedClips.has(selected))) return selected
    return current !== null && clips.has(current) ? current : clips.keys().next().value ?? editor.generatedClips.keys().next().value ?? null
  }

  public activate_editor (editor: RigEditorContext): void {
    if (this.editor !== editor) {
      this.host.viewport?.stop()
      this.stop_preview()
    }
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
    this.view.refresh_character_selector()
  }

  public sync_editor (): void {
    const meshes = this.editor.meshes
    const skeleton = this.editor.skeleton
    const savedRigData = this.project.rigs[0]
    const rigData = this.editor.registry.register_skeleton(skeleton, meshes, savedRigData)
    if (this.editor.registry.get_pending_reviews().length > 0) return
    this.project.rigs = [rigData]
    const wasInitialized = this.editor.initialized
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
    } else if (!wasInitialized && this.project.combatGraphs !== undefined && this.project.combatGraphs.length > 0) {
      this.editor.combatGraph = new CombatAuthoringGraph(this.project.combatGraphs[0])
    } else if (!wasInitialized) {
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

  public refresh_clip_metadata (editor = this.editor): void {
    for (const [clipId, clip] of this.available_clips(editor)) {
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

  public snapshot_rig_settings (): Array<[string, WorkbenchRigDraft]> {
    return Array.from(this.editors, ([rigId, editor]) => [rigId, {
      label: editor.label, selectedClipId: this.get_editor_clip_id(editor),
      bakedClipIds: [...editor.generatedClips.keys()], tail: editor.tailFormState,
      weapon: editor.weaponConfirmState, recipe: editor.activeRecipe, selectedBone: editor.selectedEditBoneName,
      wingMode: editor.wingMode, wingSpan: editor.wingSpanMeters, wingFrequency: editor.wingFreqHz,
      wingRoots: [editor.manualWingLeftBoneName, editor.manualWingRightBoneName],
      tailPreset: editor.tailPreset, gait: editor.selectedGaitPreset,
      targetSpeed: editor.calibrationTargetSpeedMps, weaponObjectName: editor.importedWeaponObject?.name,
      weaponName: editor.importedWeaponName || undefined
    }])
  }

  public restore_rig_settings (settings: Array<[string, WorkbenchRigDraft]>): void {
    for (const [id, saved] of settings) {
      const editor = this.editors.get(id)
      if (editor === undefined) continue
      editor.label = saved.label
      editor.selectedClipId = saved.selectedClipId
      editor.selectedEditBoneName = saved.selectedBone
      editor.tailFormState = saved.tail
      editor.weaponConfirmState = saved.weapon
      editor.activeRecipe = saved.recipe
      editor.wingMode = saved.wingMode
      editor.wingSpanMeters = saved.wingSpan ?? editor.wingSpanMeters
      editor.wingFreqHz = saved.wingFrequency ?? editor.wingFreqHz
      if (saved.wingRoots !== undefined) {
        [editor.manualWingLeftBoneName, editor.manualWingRightBoneName] = saved.wingRoots
      }
      editor.tailPreset = saved.tailPreset
      editor.selectedGaitPreset = saved.gait
      editor.calibrationTargetSpeedMps = saved.targetSpeed
      for (const clipId of saved.bakedClipIds) {
        const clip = this.get_editor_clips(editor).get(clipId)
        if (clip === undefined) continue
        editor.generatedClips.set(clipId, clip)
        editor.lastBakedClip = clip
      }
      if (saved.weaponObjectName !== undefined) {
        const bone = editor.skeleton.bones.find((b) => b.getObjectByName(saved.weaponObjectName!) !== undefined)
        editor.importedWeaponObject = bone?.getObjectByName(saved.weaponObjectName) ?? null
        editor.importedWeaponName = saved.weaponName ?? ''
      }
    }
  }

  public asset_fingerprint (rigId: string, editor: RigEditorContext, project: MotionProject): string {
    return JSON.stringify([
      project.rigs.find((rig) => rig.rigId === rigId),
      editor.meshes.map((mesh) => [mesh.uuid, mesh.geometry.uuid, ...Object.values(mesh.geometry.attributes)
        .map((attribute) => attribute instanceof BufferAttribute ? attribute.version : attribute.data.version)]),
      Array.from(this.available_clips(editor), ([id, clip]) => [id, clip.uuid, clip.name]),
      editor.importedWeaponObject?.uuid,
      this.host.get_attached_props?.().filter((prop) => prop.parentBone !== null && editor.skeleton.bones.includes(prop.parentBone))
        .map(({ object, parentBone }) => [object.uuid, parentBone?.uuid, object.position.toArray(), object.quaternion.toArray(), object.scale.toArray()])
    ])
  }

  public async build_assets_for_package (
    project: MotionProject, recovery = false, preserveKeys = recovery
  ): Promise<Map<string, Uint8Array>> {
    const blobs = new Map(this.archivedAssets)
    for (const [rigId, editor] of this.editors) {
      const clips = this.available_clips(editor)
      const existing = project.assets.find((asset) => asset.kind === 'character' && asset.rigId === rigId)
      const fingerprint = recovery ? this.asset_fingerprint(rigId, editor, project) : ''
      const cached = recovery ? this.recoveryAssets.get(rigId) : undefined
      const bytes = cached?.fingerprint === fingerprint
        ? cached.bytes
        : await this.host.build_character_glb_bytes?.(Array.from(clips.values()), editor.meshes, preserveKeys)
      if (bytes === null || bytes === undefined || bytes.byteLength === 0) {
        if (recovery) throw new Error(`Could not save the model for ${editor.label}.`)
        continue
      }
      const hash = bytes === cached?.bytes ? cached.hash : compute_content_hash(bytes)
      if (recovery) this.recoveryAssets.set(rigId, { fingerprint, bytes, hash })
      const path = existing?.path ?? (project.rigs.length === 1 ? 'character.glb' : `characters/${encodeURIComponent(rigId)}.glb`)
      const asset = {
        assetId: existing?.assetId ?? `character_${rigId}`,
        kind: 'character' as const,
        path,
        format: 'glb' as const,
        hash,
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
    if (recovery) {
      const missing = project.assets.find((asset) => !blobs.has(asset.path))
      if (missing !== undefined) throw new Error(`Project asset "${missing.path}" is missing.`)
    }
    return blobs
  }

  private export_clips (preset: UniversalExportPreset, override?: AnimationClip): AnimationClip[] {
    const available = this.available_clips()
    if (preset !== 'glb-standard' && preset !== 'fbx-standard') return Array.from(available.values())
    const id = this.get_editor_clip_id()
    const selected = override ?? (id === null ? undefined : available.get(id))
    return selected === undefined ? [] : [selected]
  }

  public inspect_export (preset: UniversalExportPreset): UniversalExportInspectionReport {
    return UniversalExportCenter.inspect_for_export({
      preset,
      project: this.get_project(),
      skinnedMeshes: this.editor.meshes,
      skeleton: this.editor.skeleton,
      registry: this.editor.registry,
      clips: this.export_clips(preset),
      profile: this.project.rigProfiles[0]
    })
  }

  public async run_validated_export (
    preset: UniversalExportPreset, options: { preview?: boolean, clip?: AnimationClip } = {}
  ): Promise<void> {
    const meshes = this.editor.meshes
    if (meshes.length === 0) {
      this.log('Load a rigged character first before exporting.', 'warning', 'open-character')
      return
    }
    if (this.is_busy()) return
    if (Array.from(this.editors.values()).some((editor) => editor.registry.get_pending_reviews().length > 0)) {
      this.log('Review bone identities for each character before exporting.', 'warning', 'review-rig')
      return
    }
    const unowned = this.get_unassigned_clips().filter((clip) => clip.reason !== 'owner-unloaded')
    if (unowned.length > 0) {
      this.log(`Assign ${unowned.length} animation clip(s) to a character before exporting: ${unowned.map((clip) => `"${clip.name}"`).join(', ')}.`, 'warning', 'assign-clips')
      return
    }
    this.refresh_clip_metadata()
    this.sync_animation_stacks_to_project()
    const project = structuredClone(this.get_project())
    const skel = this.editor.skeleton
    const clips = this.export_clips(preset, options.clip)

    this.exportInProgress = true
    this.job = preset === 'm2m-project' ? 'Saving Project ZIP' : 'Checking project and preparing export'
    this.log(this.job, 'working')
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
            const clipToExport = clips[0]
            if (clipToExport === undefined) {
              throw new Error('No animation clip available to export.')
            }
            await this.host.export_baked_clip!(clipToExport, fmt, clipToExport.name, meshes)
          }
          : undefined,
        buildAssetBlobs: () => this.build_assets_for_package(project, false, preset === 'm2m-project'),
        recordedInputs: this.playtest.get_recorded_frames()
      })

      this.lastExportInspection = result.report
      if (result.blocked || !result.executed) {
        this.log(result.reason, 'error', 'inspect-export')
        return
      }
      if (result.bytes !== undefined && result.filename !== undefined && result.mimeType !== undefined) {
        if (options.preview === true && preset === 'standalone-player') {
          const { show_player_export_preview } = await import('./PlayerExportPreview.ts')
          await show_player_export_preview(result.bytes)
        } else {
          this.trigger_download(result.bytes, result.filename, result.mimeType)
        }
      }
      this.log(result.reason)
    } catch (err) {
      this.log(`Validated export error: ${err instanceof Error ? err.message : String(err)}`, 'error', 'inspect-export')
    } finally {
      this.exportInProgress = false
      this.job = null
      this.render()
    }
  }

  public update_3d_diagnostics (): void {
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
}
