import { type AnimationLayerStackData } from '../animation-editor/NonDestructiveAnimationStack.ts'
import { type CombatGraphDocument } from '../combat/CombatAuthoringGraph.ts'
import { type PairedInteractionDefinition } from '../playtest/MultiCharacterStudio.ts'
import { type AnatomyAnalysisReport } from '../rigging/CharacterAnatomyAnalyzer.ts'
import { type TailProceduralConfig, type WingRigConfig } from '../secondary-motion/ProceduralWingTailSystem.ts'

export const MOTION_PROJECT_SCHEMA_VERSION = 1
export const MOTION_RUNTIME_VERSION = '1.0.0'

export type Vec3Tuple = [number, number, number]
export type QuatTuple = [number, number, number, number]

export interface TransformData {
  position: Vec3Tuple
  rotation: QuatTuple
  scale: Vec3Tuple
}

export interface UnitBasisConvention {
  distanceUnit: 'meters'
  timeUnit: 'seconds'
  upAxis: '+Y'
  forwardAxis: '+Z'
  handedness: 'right-handed'
}

export const DEFAULT_UNIT_BASIS: UnitBasisConvention = {
  distanceUnit: 'meters',
  timeUnit: 'seconds',
  upAxis: '+Y',
  forwardAxis: '+Z',
  handedness: 'right-handed'
}

export interface BoneIdentityRecord {
  meshInfluence?: number
  boneId: string
  name: string
  parentBoneId: string | null
  role: 'deforming' | 'terminal-unweighted' | 'socket' | 'helper'
  restLocalTransform: TransformData
  exportName?: string
}

/** Rest-pose shape of a skinned mesh in its own space; separates meshes that share topology but not geometry. */
export interface SkinGeometrySignature {
  vertexCount: number
  centroid: [number, number, number]
  min: [number, number, number]
  max: [number, number, number]
  /** Root-mean-square distance from the centroid along each axis. */
  spread: [number, number, number]
}

/** How a mesh was bound; separates otherwise identical meshes bound at different poses. */
export interface SkinBindSignature {
  /** The mesh's bind matrix (column-major). */
  bindMatrix: number[]
  /** Element-wise mean of the joints' inverse bind matrices, so joint order does not matter. */
  meanInverseBind: number[]
}

export interface SkinBindingIdentityRecord {
  meshTopology?: string
  meshGeometry?: SkinGeometrySignature
  bindSignature?: SkinBindSignature
  skinId: string
  meshName: string
  jointBoneIds: string[]
  inverseBindMatricesCount: number
}

export interface RigIdentityData {
  rigId: string
  skeletonType: string
  bones: BoneIdentityRecord[]
  skins: SkinBindingIdentityRecord[]
  exportNameMap: Record<string, string>
}

export type LimbSolverType = 'two-bone-analytic' | 'digitigrade' | 'ccd' | 'custom'

export interface SupportLimb {
  limbId: string
  label: string
  orderedBoneIds: string[]
  solverType: LimbSolverType
  poleDirection: Vec3Tuple
  jointLimits: Array<{
    boneId: string
    minEulerRad: Vec3Tuple
    maxEulerRad: Vec3Tuple
  }>
  soleOffset: Vec3Tuple
  heelOffset: Vec3Tuple
  toeOffset: Vec3Tuple
  maxReachMeters: number
  maxSlopeDegrees: number
  exportAlias?: string
}

export interface CapabilityDiagnostic {
  severity: 'info' | 'warning' | 'error'
  code: string
  message: string
  targetId?: string
}

export interface CapabilityValidationReport {
  valid: boolean
  supportedCapabilities: Array<'grounding' | 'secondary-motion' | 'melee-traces' | 'combat' | 'export'>
  missingRequirements: string[]
  diagnostics: CapabilityDiagnostic[]
}

export interface RigCapabilityProfile {
  profileId: string
  rigId: string
  rootBoneId: string
  pelvisBoneId: string
  supportLimbs: SupportLimb[]
  secondaryChainIds: string[]
  attachmentAnchorIds: string[]
  hurtboxIds: string[]
  actionMappings: Record<string, string>
  validation: CapabilityValidationReport
}

export type ClipInterpretationMode = 'root-motion' | 'in-place' | 'stationary'

export interface ContactInterval {
  intervalId: string
  startTime: number
  endTime: number
  confidence: number
  source: 'auto' | 'manual'
  locked: boolean
  uncertain?: boolean
  notes?: string
}

export interface ContactOverride {
  overrideId: string
  limbId: string
  startTime: number
  endTime: number
  state: 'planted' | 'airborne'
  reason?: string
}

export interface ContactDetectionSettings {
  entryHeightMeters: number
  releaseHeightMeters: number
  entrySpeedMps: number
  releaseSpeedMps: number
  minDurationSeconds: number
  mergeGapSeconds: number
  groundReferenceY: number
  expectedTravelSpeedMps: number
  expectedTravelDirection: Vec3Tuple
}

export interface ContactTrack {
  rigId?: string
  trackId: string
  clipId: string
  limbId: string
  timeDomain: 'source-seconds'
  interpretation: ClipInterpretationMode
  intervals: ContactInterval[]
  manualOverrides: ContactOverride[]
  detectionSettings: ContactDetectionSettings
  sourceHash: string
  stale: boolean
}

export type SecondaryChainRole = 'cosmetic' | 'authoritative'

export interface SecondaryColliderShape {
  colliderId: string
  boneId: string
  shape: 'sphere' | 'capsule' | 'plane'
  radius: number
  length?: number
  localOffset: Vec3Tuple
  localEndOffset?: Vec3Tuple
  planeNormal?: Vec3Tuple
}

export interface SecondaryChainDefinition {
  chainId: string
  label: string
  boneIds: string[]
  terminalBoneId: string | null
  virtualEndOffset: Vec3Tuple | null
  role: SecondaryChainRole
  damping: number
  stiffness: number
  worldDamping: number
  drag: number
  gravity: Vec3Tuple
  wind: Vec3Tuple
  radiusMeters: number
  maxAngleRadians: number
  preserveSegmentLengths: boolean
  colliders: SecondaryColliderShape[]
  resetOnTeleport: boolean
  deliberateActionBlendDown: boolean
}

export interface SecondaryMotionProfile {
  rigId?: string
  profileId: string
  solverVersion: string
  units: 'meters'
  space: 'world'
  chains: SecondaryChainDefinition[]
}

export interface AttachmentAnchor {
  rigId?: string
  anchorId: string
  label: string
  parentAssetId: string | null
  parentBoneId: string
  localTransform: TransformData
  semanticRole: 'main-hand' | 'offhand' | 'weapon-tip' | 'weapon-base' | 'anatomical-strike' | 'custom'
  offhandTargetAnchorId?: string | null
  exportBoneName: string
  space: 'bone-local'
  units: 'meters'
}

export type TraceShapeType = 'swept-sphere' | 'capsule' | 'box'
export type TraceRepeatPolicy = 'once-per-strike' | 'rearm-interval' | 'per-window'

export interface TraceDefinition {
  traceId: string
  label: string
  startAnchorId: string
  endAnchorId: string
  shapeType: TraceShapeType
  radiusMeters: number
  halfExtentsMeters?: Vec3Tuple
  orientationOffset?: QuatTuple
  spatialSamples: number
  maxTemporalSubsteps: number
  maxArcAngleRadians: number
  repeatPolicy: TraceRepeatPolicy
  rearmIntervalSeconds: number
  respectEnvironmentOcclusion: boolean
}

export interface HurtboxDefinition {
  hurtboxId: string
  label: string
  ownerId: string
  boneId: string
  shape: 'sphere' | 'capsule' | 'box'
  localOffset: Vec3Tuple
  localEndOffset?: Vec3Tuple
  radiusMeters: number
  halfExtentsMeters?: Vec3Tuple
  hitGroup: string
  damageMultiplier: number
  defenseRouting: 'standard' | 'shield' | 'weakpoint'
}

export interface ActionWindow {
  windowId: string
  startTime: number
  endTime: number
  traceId: string
  strikeGroupId: string
  authoritativeTailPose?: boolean
}

export interface TransitionWindow {
  windowId: string
  startTime: number
  endTime: number
  targetActionIds: string[]
  consumeBufferedInput: boolean
  cancelPriority: number
}

export interface ActionDefinition {
  actionId: string
  label: string
  clipId: string
  playbackRate: number
  startupDuration: number
  totalDuration: number
  movementPolicy: 'locked' | 'root-motion' | 'input-steered'
  interruptionPriority: number
  staminaCost: number
  damage: number
  hitstunDuration: number
  knockbackImpulse: Vec3Tuple
  reactionClipId?: string
  activeTraceWindows: ActionWindow[]
  transitionWindows: TransitionWindow[]
  blockWindow?: { startTime: number, endTime: number, arcDegrees: number }
  parryWindow?: { startTime: number, endTime: number, arcDegrees: number }
  invulnerabilityWindows: Array<{ startTime: number, endTime: number }>
}

export interface CombatProfile {
  profileId: string
  rigId: string
  defaultActionId: string
  actions: ActionDefinition[]
  traces: TraceDefinition[]
  hurtboxes: HurtboxDefinition[]
  maxHealth: number
  maxStamina: number
  staminaRegenPerSecond: number
  simultaneousTradePolicy: 'allow-trade' | 'higher-priority-wins'
  defaultReactionClipId?: string
}

export interface TestScenarioObstacle {
  obstacleId: string
  label: string
  kind: 'ground-plane' | 'ramp' | 'step' | 'box'
  position: Vec3Tuple
  size: Vec3Tuple
  rotationEulerRad: Vec3Tuple
  movingVelocity?: Vec3Tuple
}

export type TargetBehaviorType = 'stationary' | 'crossing' | 'blocking' | 'scripted-attack'

export interface TestScenarioActor {
  characterAssetId?: string
  actorId: string
  label: string
  team: 'player' | 'enemy'
  rigId: string
  combatProfileId: string
  position: Vec3Tuple
  yawRadians: number
  behavior: 'player-controlled' | TargetBehaviorType
  scriptedActionIds?: string[]
  moveSpeedMps: number
}

export interface TestScenario {
  scenarioId: string
  label: string
  seed: number
  fixedTickHz: 60
  obstacles: TestScenarioObstacle[]
  actors: TestScenarioActor[]
}

export interface ReplayInputFrame {
  tick: number
  actorId: string
  moveInput: [number, number]
  turnInput: number
  actionTriggerId: string | null
  blocking: boolean
  parryPressed: boolean
}

export interface ReplaySnapshot {
  runtimeVersion: string
  schemaVersion: number
  tick: number
  simulationTime: number
  actors: Array<{
    actorId: string
    position: Vec3Tuple
    yawRadians: number
    velocity: Vec3Tuple
    health: number
    stamina: number
    hitstunRemaining: number
    currentActionId: string | null
    actionTime: number
    bufferedActionId: string | null
    invulnerableRemaining: number
    blocking: boolean
    parryingRemaining: number
    plantedAnchors: Record<string, { position: Vec3Tuple, supportId: string | null, weight: number }>
    chainStates: Record<string, { particles: Vec3Tuple[], prevParticles: Vec3Tuple[] }>
    hitLedger: Record<string, number>
  }>
}

export interface BakeRecord {
  rigId?: string
  bakeId: string
  clipId: string
  inputHash: string
  runtimeVersion: string
  sampleIntervalSeconds: number
  bakedBoneIds: string[]
  groundAssumption: 'flat-floor' | 'scenario'
  inPlaceOutput: boolean
  endpointErrorMax: number
  createdAtIso: string
}

export type AutomationStageId =
  | 'import-inspection'
  | 'rig-mapping'
  | 'skinning-suggestions'
  | 'animation-normalization'
  | 'contact-analysis'
  | 'collider-fitting'
  | 'validation'
  | 'export-outputs'

export interface AutomationRecipeStageConfig {
  stageId: AutomationStageId
  enabled: boolean
  thresholds: Record<string, number | string | boolean>
  skipOnOverride: boolean
}

export interface AutomationRecipe {
  recipeId: string
  name: string
  version: number
  presetName?: string
  stages: AutomationRecipeStageConfig[]
  selectedClipIds: string[]
  selectedModelIds: string[]
  updatedAtIso: string
}

export interface AutomationJobItemResult {
  itemId: string
  itemType: 'model' | 'clip'
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'
  stageResults: Array<{
    stageId: AutomationStageId
    status: 'succeeded' | 'failed' | 'skipped'
    warnings: string[]
    errors: string[]
    changesProposed: number
    changesApplied: number
    sourceHash: string
    algorithmVersion: string
  }>
  errorMessage?: string
}

export interface AutomationReport {
  jobId: string
  recipeId: string
  startedAtIso: string
  finishedAtIso: string
  cancelled: boolean
  validationScore: number
  successCount: number
  failureCount: number
  warningCount: number
  changedFiles: string[]
  items: AutomationJobItemResult[]
}

export interface ProjectClipMetadata {
  rigId?: string
  clipId: string
  name: string
  duration: number
  fps: number
  loop: boolean
  rootMotion: boolean
  sourceHash: string
  assetPath?: string
  /** Character or animation asset whose GLB carries this clip; binds the clip to that asset's rig. */
  assetId?: string
}

export interface MotionProject {
  schemaVersion: number
  runtimeVersion: string
  projectId: string
  name: string
  units: UnitBasisConvention
  assets: Array<{
    assetId: string
    kind: 'character' | 'weapon' | 'animation'
    path: string
    format: 'glb' | 'fbx' | 'gltf' | 'internal'
    hash: string
    rigId?: string
    clipIds?: string[]
  }>
  rigs: RigIdentityData[]
  rigProfiles: RigCapabilityProfile[]
  clips: ProjectClipMetadata[]
  contactTracks: ContactTrack[]
  secondaryMotionProfiles: SecondaryMotionProfile[]
  attachments: AttachmentAnchor[]
  combatProfiles: CombatProfile[]
  scenarios: TestScenario[]
  recipes: AutomationRecipe[]
  bakes: BakeRecord[]
  anatomyReports?: AnatomyAnalysisReport[]
  animationStacks?: AnimationLayerStackData[]
  combatGraphs?: CombatGraphDocument[]
  wingProfiles?: WingRigConfig[]
  tailConfigs?: TailProceduralConfig[]
  pairedInteractions?: PairedInteractionDefinition[]
  createdAtIso: string
  updatedAtIso: string
}

export function create_default_motion_project (name: string = 'Untitled Motion Project'): MotionProject {
  const now = new Date().toISOString()
  return {
    schemaVersion: MOTION_PROJECT_SCHEMA_VERSION,
    runtimeVersion: MOTION_RUNTIME_VERSION,
    projectId: `proj_${Math.random().toString(36).slice(2, 10)}`,
    name,
    units: { ...DEFAULT_UNIT_BASIS },
    assets: [],
    rigs: [],
    rigProfiles: [],
    clips: [],
    contactTracks: [],
    secondaryMotionProfiles: [],
    attachments: [],
    combatProfiles: [],
    scenarios: [],
    recipes: [],
    bakes: [],
    createdAtIso: now,
    updatedAtIso: now
  }
}

export function validate_motion_project_schema (project: unknown): { valid: boolean, errors: string[] } {
  const errors: string[] = []
  if (project === null || typeof project !== 'object') {
    return { valid: false, errors: ['Project root must be an object.'] }
  }
  const candidate = project as Partial<MotionProject>
  if (typeof candidate.schemaVersion !== 'number' || candidate.schemaVersion < 1) {
    errors.push('Missing or invalid schemaVersion.')
  }
  if (typeof candidate.runtimeVersion !== 'string' || candidate.runtimeVersion.length === 0) {
    errors.push('Missing runtimeVersion.')
  }
  if (typeof candidate.projectId !== 'string' || candidate.projectId.length === 0) {
    errors.push('Missing projectId.')
  }
  if (candidate.units?.distanceUnit !== 'meters' || candidate.units?.timeUnit !== 'seconds') {
    errors.push('Units must declare meters and seconds.')
  }
  const requiredArrays: Array<keyof MotionProject> = [
    'assets', 'rigs', 'rigProfiles', 'clips', 'contactTracks',
    'secondaryMotionProfiles', 'attachments', 'combatProfiles', 'scenarios', 'recipes', 'bakes'
  ]
  for (const key of requiredArrays) {
    if (!Array.isArray(candidate[key])) {
      errors.push(`Project array "${String(key)}" is missing or not an array.`)
    }
  }
  return { valid: errors.length === 0, errors }
}

export function migrate_motion_project (raw: unknown): MotionProject {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('Cannot migrate invalid project payload.')
  }
  const obj = raw as Partial<MotionProject>
  const base = create_default_motion_project(typeof obj.name === 'string' ? obj.name : 'Migrated Project')
  const merged: MotionProject = {
    ...base,
    ...obj,
    schemaVersion: MOTION_PROJECT_SCHEMA_VERSION,
    runtimeVersion: typeof obj.runtimeVersion === 'string' ? obj.runtimeVersion : MOTION_RUNTIME_VERSION,
    units: obj.units ?? { ...DEFAULT_UNIT_BASIS },
    assets: Array.isArray(obj.assets) ? obj.assets : [],
    rigs: Array.isArray(obj.rigs) ? obj.rigs : [],
    rigProfiles: Array.isArray(obj.rigProfiles) ? obj.rigProfiles : [],
    clips: Array.isArray(obj.clips) ? obj.clips : [],
    contactTracks: Array.isArray(obj.contactTracks) ? obj.contactTracks : [],
    secondaryMotionProfiles: Array.isArray(obj.secondaryMotionProfiles) ? obj.secondaryMotionProfiles : [],
    attachments: Array.isArray(obj.attachments) ? obj.attachments : [],
    combatProfiles: Array.isArray(obj.combatProfiles) ? obj.combatProfiles : [],
    scenarios: Array.isArray(obj.scenarios) ? obj.scenarios : [],
    recipes: Array.isArray(obj.recipes) ? obj.recipes : [],
    bakes: Array.isArray(obj.bakes) ? obj.bakes : []
  }
  const validation = validate_motion_project_schema(merged)
  if (!validation.valid) {
    throw new Error(`Project validation failed: ${validation.errors.join(' ')}`)
  }
  return merged
}
