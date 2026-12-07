import { type AnimationClip, Matrix4, Quaternion, type Skeleton, Vector3 } from 'three'
import { ActionStateMachine, type ActionTransitionEvent, type CombatActorState } from '../combat/ActionStateMachine.ts'
import { CombatResolver, type CombatActorHandle, type ResolvedCombatEvent } from '../combat/CombatResolver.ts'
import { EquipmentManager } from '../combat/EquipmentManager.ts'
import { MeleeTraceEvaluator, type TraceActorView } from '../combat/MeleeTraceEvaluator.ts'
import { GroundingSolver } from '../contacts/GroundingSolver.ts'
import { MotionMatchingEngine, type MotionTrajectorySample } from '../motion-matching/MotionMatchingEngine.ts'
import {
  MOTION_PROJECT_SCHEMA_VERSION,
  MOTION_RUNTIME_VERSION,
  type CombatProfile,
  type ContactTrack,
  type ReplayInputFrame,
  type ReplaySnapshot,
  type RigCapabilityProfile,
  type SecondaryMotionProfile
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { KawaiiChainSolver } from '../secondary-motion/KawaiiChainSolver.ts'
import { type WorldQueryProvider } from '../world/WorldCollisionBackend.ts'
import { MotionClock, type TimelineMode } from './MotionClock.ts'
import { PoseAdapter, type PoseBuffer, update_skeleton_world_matrices } from './PoseBuffer.ts'

export interface RuntimeActorConfig {
  actorId: string
  team: 'player' | 'enemy'
  position: Vector3
  yawRadians: number
  moveSpeedMps: number
  skeleton: Skeleton
  registry: RigIdentityRegistry
  restPose: PoseBuffer
  rigProfile: RigCapabilityProfile
  combatProfile: CombatProfile
  secondaryProfile: SecondaryMotionProfile
  equipment: EquipmentManager
  clips: Map<string, AnimationClip>
  contactTracks: Map<string, ContactTrack>
  defaultClipId: string
  locomotionMode?: 'clip' | 'motion-matching'
  motionMatching?: MotionMatchingEngine
}

export interface RuntimeActorInstance {
  actorId: string
  config: RuntimeActorConfig
  position: Vector3
  yawRadians: number
  velocity: Vector3
  grounded: boolean
  combatState: CombatActorState
  groundingSolver: GroundingSolver
  chainSolver: KawaiiChainSolver
  locomotionMode: 'clip' | 'motion-matching'
  motionMatching: MotionMatchingEngine | null
  lastMotionMatchClipId: string | null
  sourcePose: PoseBuffer
  authoritativePose: PoseBuffer
  displayPose: PoseBuffer
  rootMatrix: Matrix4
  lastInput: ReplayInputFrame
}

export interface RuntimeTickSummary {
  tick: number
  simulationTime: number
  mode: TimelineMode
  actionTransitions: ActionTransitionEvent[]
  combatEvents: ResolvedCombatEvent[]
  overloaded: boolean
}

/**
 * Single authoritative scheduler implementing the 10-step simulation order (Section 9)
 * across Inspect, Playtest, Replay, and Bake modes.
 */
export class MotionRuntime {
  public readonly clock = new MotionClock()
  public readonly world: WorldQueryProvider
  public readonly traceEvaluator = new MeleeTraceEvaluator()
  private readonly actors = new Map<string, RuntimeActorInstance>()
  private readonly pendingInputs = new Map<string, ReplayInputFrame>()

  public enableGrounding: boolean = true
  public enableSecondaryMotion: boolean = true

  constructor (world: WorldQueryProvider) {
    this.world = world
  }

  public add_actor (config: RuntimeActorConfig): RuntimeActorInstance {
    const combatState = ActionStateMachine.create_initial_state(config.actorId, config.combatProfile)
    const rootMatrix = new Matrix4().compose(
      config.position.clone(),
      new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), config.yawRadians),
      new Vector3(1, 1, 1)
    )
    const instance: RuntimeActorInstance = {
      actorId: config.actorId,
      config,
      position: config.position.clone(),
      yawRadians: config.yawRadians,
      velocity: new Vector3(),
      grounded: true,
      combatState,
      groundingSolver: new GroundingSolver(),
      chainSolver: new KawaiiChainSolver(),
      locomotionMode: config.locomotionMode ?? 'clip',
      motionMatching: config.motionMatching ?? null,
      lastMotionMatchClipId: null,
      sourcePose: config.restPose.clone(),
      authoritativePose: config.restPose.clone(),
      displayPose: config.restPose.clone(),
      rootMatrix,
      lastInput: {
        tick: 0,
        actorId: config.actorId,
        moveInput: [0, 0],
        turnInput: 0,
        actionTriggerId: null,
        blocking: false,
        parryPressed: false
      }
    }
    this.actors.set(config.actorId, instance)
    return instance
  }

  public get_actor (actorId: string): RuntimeActorInstance | undefined {
    return this.actors.get(actorId)
  }

  public set_actor_locomotion_mode (
    actorId: string,
    mode: 'clip' | 'motion-matching',
    engine?: MotionMatchingEngine
  ): boolean {
    const actor = this.actors.get(actorId)
    if (actor === undefined) return false
    actor.locomotionMode = mode
    if (engine !== undefined) {
      actor.motionMatching = engine
    }
    return true
  }

  public list_actors (): RuntimeActorInstance[] {
    return Array.from(this.actors.values())
  }

  public clear_actors (): void {
    this.actors.clear()
    this.pendingInputs.clear()
    this.traceEvaluator.reset_history()
  }

  public submit_input (input: ReplayInputFrame): void {
    this.pendingInputs.set(input.actorId, input)
  }

  public has_pending_input (actorId: string): boolean {
    return this.pendingInputs.has(actorId)
  }

  public notify_discontinuity (actorId?: string): void {
    this.traceEvaluator.reset_history(actorId)
    if (actorId !== undefined) {
      const actor = this.actors.get(actorId)
      actor?.groundingSolver.reset()
      actor?.chainSolver.reset()
    } else {
      for (const actor of this.actors.values()) {
        actor.groundingSolver.reset()
        actor.chainSolver.reset()
      }
    }
  }

  public inspect_at_time (sourceClipTime: number): void {
    this.clock.seek_inspect(sourceClipTime)
    this.notify_discontinuity()

    // Inspect evaluates pose, grounding, and cosmetic chains without advancing combat/damage
    for (const actor of this.actors.values()) {
      const clip = actor.config.clips.get(actor.config.defaultClipId)
      if (clip !== undefined) {
        actor.sourcePose = PoseAdapter.sample_clip_to_pose(
          clip,
          sourceClipTime,
          true,
          actor.config.restPose,
          actor.config.skeleton,
          actor.config.registry
        )
      } else {
        actor.sourcePose = actor.config.restPose.clone()
      }
      PoseAdapter.apply_pose_to_skeleton(actor.sourcePose, actor.config.skeleton, actor.config.registry)
      this.sync_actor_root_matrix(actor)

      actor.groundingSolver.solve({
        skeleton: actor.config.skeleton,
        registry: actor.config.registry,
        profile: actor.config.rigProfile,
        contactTracks: actor.config.contactTracks,
        world: this.world,
        prevClipTime: sourceClipTime,
        nextClipTime: sourceClipTime,
        loopDuration: clip?.duration,
        enabled: this.enableGrounding,
        actorRootMatrix: actor.rootMatrix
      })
      this.sync_actor_root_matrix(actor)
      actor.authoritativePose = PoseAdapter.capture_rest_pose(actor.config.skeleton, actor.config.registry)
      actor.displayPose = actor.authoritativePose.clone()
    }
  }

  public advance_live (realDeltaSeconds: number): RuntimeTickSummary[] {
    if (this.clock.mode === 'inspect') {
      return []
    }
    const summaries: RuntimeTickSummary[] = []
    const res = this.clock.advance_live(realDeltaSeconds, (dt) => {
      summaries.push(this.execute_fixed_tick(dt))
    })
    if (res.overloaded && summaries.length > 0) {
      summaries[summaries.length - 1].overloaded = true
    }
    return summaries
  }

  public step_fixed_tick (): RuntimeTickSummary {
    let summary: RuntimeTickSummary | null = null
    this.clock.step_once((dt) => {
      summary = this.execute_fixed_tick(dt)
    })
    return summary!
  }

  private execute_fixed_tick (dt: number): RuntimeTickSummary {
    const actionTransitions: ActionTransitionEvent[] = []
    const actorHandles = new Map<string, CombatActorHandle>()

    this.world.step(dt)

    // Steps 1-6 per actor
    for (const actor of this.actors.values()) {
      const input = this.pendingInputs.get(actor.actorId) ?? {
        tick: this.clock.tick,
        actorId: actor.actorId,
        moveInput: [0, 0],
        turnInput: 0,
        actionTriggerId: null,
        blocking: false,
        parryPressed: false
      }
      actor.lastInput = input
      this.pendingInputs.delete(actor.actorId)

      // 1. Consume inputs & evaluate allowed action transitions
      const transitions = ActionStateMachine.step_actor(
        actor.combatState,
        actor.config.combatProfile,
        {
          triggerActionId: input.actionTriggerId,
          blocking: input.blocking,
          parryPressed: input.parryPressed
        },
        dt
      )
      actionTransitions.push(...transitions)

      // 2. Sample complete base animation (or live Motion Matching pose) into isolated sourcePose
      const activeAction = actor.combatState.currentActionId !== null
        ? actor.config.combatProfile.actions.find((a) => a.actionId === actor.combatState.currentActionId)
        : undefined
      let clipId = actor.combatState.reactionClipId ?? activeAction?.clipId ?? actor.config.defaultClipId
      let clip = actor.config.clips.get(clipId) ?? actor.config.clips.get(actor.config.defaultClipId)
      let clipTime = activeAction !== undefined ? actor.combatState.actionTime : this.clock.sourceClipTime
      let prevClipTime = activeAction !== undefined ? actor.combatState.prevActionTime : Math.max(0, clipTime - dt)
      const isLoop = activeAction === undefined && actor.combatState.reactionClipId === null

      const moveAllowed = activeAction === undefined || activeAction.movementPolicy === 'input-steered'
      const moveX = moveAllowed ? input.moveInput[0] * actor.config.moveSpeedMps : 0
      const moveZ = moveAllowed ? input.moveInput[1] * actor.config.moveSpeedMps : 0
      const turnRate = input.turnInput * 2.8

      if (
        isLoop &&
        actor.locomotionMode === 'motion-matching' &&
        actor.motionMatching !== null &&
        actor.motionMatching.get_database().frames.length > 0
      ) {
        const desiredTrajectory: MotionTrajectorySample[] = [0.2, 0.4, 0.6].map((h) => {
          const predYaw = turnRate * h
          const cosY = Math.cos(predYaw)
          const sinY = Math.sin(predYaw)
          const vx = moveX * cosY - moveZ * sinY
          const vz = moveX * sinY + moveZ * cosY
          return {
            dtSeconds: h,
            localPosXZ: [vx * h, vz * h],
            localYawRad: predYaw
          }
        })

        const pelvisBone = actor.config.registry.get_bone_by_id(actor.config.rigProfile.pelvisBoneId) ?? actor.config.skeleton.bones[0]
        const pelvisPos = pelvisBone !== undefined ? pelvisBone.getWorldPosition(new Vector3()) : new Vector3()
        const currentFootPositionsLocal: Array<[number, number, number]> = actor.config.rigProfile.supportLimbs
          .slice(0, 2)
          .map((l) => {
            const footBone = actor.config.registry.get_bone_by_id(l.orderedBoneIds[l.orderedBoneIds.length - 1])
            if (footBone === undefined) return [0, 0, 0]
            const rel = footBone.getWorldPosition(new Vector3()).sub(pelvisPos)
            return [rel.x, rel.y, rel.z]
          })

        const mmRes = actor.motionMatching.step_and_evaluate({
          dtSeconds: dt,
          query: {
            desiredVelocity: [moveX, 0, moveZ],
            desiredTrajectory,
            currentFootPositionsLocal
          },
          clips: actor.config.clips,
          restPose: actor.config.restPose,
          skeleton: actor.config.skeleton,
          registry: actor.config.registry
        })
        actor.sourcePose = mmRes.pose
        actor.lastMotionMatchClipId = mmRes.selection.selected.frame.clipId
        clipId = mmRes.selection.selected.frame.clipId
        clip = actor.config.clips.get(clipId) ?? clip
        clipTime = mmRes.selection.selected.frame.timeSeconds
        prevClipTime = Math.max(0, clipTime - dt)
      } else {
        actor.sourcePose = clip !== undefined
          ? PoseAdapter.sample_clip_to_pose(
            clip,
            clipTime,
            isLoop,
            actor.config.restPose,
            actor.config.skeleton,
            actor.config.registry
          )
          : actor.config.restPose.clone()
      }

      // 3. Derive root/controller movement & resolve against world
      actor.yawRadians += turnRate * dt

      // Decay knockback velocity
      actor.velocity.multiplyScalar(Math.max(0, 1 - 10 * dt))
      const desiredDelta = new Vector3(
        (moveX + actor.velocity.x) * dt,
        (actor.grounded ? -0.05 : -9.81 * dt) + actor.velocity.y * dt,
        (moveZ + actor.velocity.z) * dt
      )

      const moveResult = this.world.move_character(actor.position, desiredDelta, 0.35, 1.75, 0.35)
      actor.position.copy(moveResult.position)
      actor.grounded = moveResult.grounded
      if (actor.grounded && actor.velocity.y < 0) actor.velocity.y = 0

      // 4. Build resulting world pose
      PoseAdapter.apply_pose_to_skeleton(actor.sourcePose, actor.config.skeleton, actor.config.registry)
      this.sync_actor_root_matrix(actor)

      // 5. Read authored support intent, probe ground, adjust pelvis, and solve leg IK
      actor.groundingSolver.solve({
        skeleton: actor.config.skeleton,
        registry: actor.config.registry,
        profile: actor.config.rigProfile,
        contactTracks: actor.config.contactTracks,
        world: this.world,
        prevClipTime,
        nextClipTime: clipTime,
        loopDuration: isLoop ? clip?.duration : undefined,
        enabled: this.enableGrounding && actor.combatState.currentActionId === null,
        actorRootMatrix: actor.rootMatrix
      })

      // 6. Solve any secondary chains explicitly designated as gameplay-authoritative
      const authoritativeTailStrike = actor.combatState.activeStrikeWindows.some((w) => w.authoritativeTailPose)
      actor.chainSolver.step_chains({
        chains: actor.config.secondaryProfile.chains,
        roleFilter: 'authoritative',
        skeleton: actor.config.skeleton,
        registry: actor.config.registry,
        dt,
        enabled: this.enableSecondaryMotion,
        deliberateActionActive: authoritativeTailStrike,
        actorRootMatrix: actor.rootMatrix
      })

      this.sync_actor_root_matrix(actor)
      actor.authoritativePose = PoseAdapter.capture_rest_pose(actor.config.skeleton, actor.config.registry)

      const forward = new Vector3(0, 0, 1).applyAxisAngle(new Vector3(0, 1, 0), actor.yawRadians)
      actorHandles.set(actor.actorId, {
        actorId: actor.actorId,
        position: actor.position,
        forward,
        profile: actor.config.combatProfile,
        state: actor.combatState,
        velocity: actor.velocity
      })
    }

    // 7 & 8. Refresh attachments/hurtboxes & sweep active strikes (never in Inspect mode)
    let combatEvents: ResolvedCombatEvent[] = []
    if (this.clock.mode === 'playtest' || this.clock.mode === 'replay') {
      const traceViews: TraceActorView[] = this.list_actors().map((actor) => ({
        actorId: actor.actorId,
        team: actor.config.team,
        position: actor.position,
        forward: new Vector3(0, 0, 1).applyAxisAngle(new Vector3(0, 1, 0), actor.yawRadians),
        skeleton: actor.config.skeleton,
        registry: actor.config.registry,
        equipment: actor.config.equipment,
        hurtboxes: actor.config.combatProfile.hurtboxes,
        traces: actor.config.combatProfile.traces,
        actions: actor.config.combatProfile.actions,
        combatState: actor.combatState,
        rootMatrix: actor.rootMatrix
      }))

      const candidates = this.traceEvaluator.evaluate_traces(traceViews, this.world)
      combatEvents = CombatResolver.resolve_tick(candidates, actorHandles, this.clock.simulationTime)
    }

    // 9. Apply visual-only cosmetic secondary motion to displayPose
    for (const actor of this.actors.values()) {
      const authoritativeTailStrike = actor.combatState.activeStrikeWindows.some((w) => w.authoritativeTailPose)
      actor.chainSolver.step_chains({
        chains: actor.config.secondaryProfile.chains,
        roleFilter: 'cosmetic',
        skeleton: actor.config.skeleton,
        registry: actor.config.registry,
        dt,
        enabled: this.enableSecondaryMotion,
        deliberateActionActive: authoritativeTailStrike,
        actorRootMatrix: actor.rootMatrix
      })
      this.sync_actor_root_matrix(actor)
      actor.displayPose = PoseAdapter.capture_rest_pose(actor.config.skeleton, actor.config.registry)
    }

    return {
      tick: this.clock.tick,
      simulationTime: this.clock.simulationTime,
      mode: this.clock.mode,
      actionTransitions,
      combatEvents,
      overloaded: false
    }
  }

  public capture_snapshot (): ReplaySnapshot {
    return {
      runtimeVersion: MOTION_RUNTIME_VERSION,
      schemaVersion: MOTION_PROJECT_SCHEMA_VERSION,
      tick: this.clock.tick,
      simulationTime: this.clock.simulationTime,
      actors: this.list_actors().map((actor) => {
        const hitLedgerObj: Record<string, number> = {}
        for (const [k, v] of actor.combatState.hitLedger.entries()) {
          hitLedgerObj[k] = v
        }
        return {
          actorId: actor.actorId,
          position: [actor.position.x, actor.position.y, actor.position.z],
          yawRadians: actor.yawRadians,
          velocity: [actor.velocity.x, actor.velocity.y, actor.velocity.z],
          health: actor.combatState.health,
          stamina: actor.combatState.stamina,
          hitstunRemaining: actor.combatState.hitstunRemaining,
          currentActionId: actor.combatState.currentActionId,
          actionTime: actor.combatState.actionTime,
          bufferedActionId: actor.combatState.bufferedActionId,
          invulnerableRemaining: actor.combatState.invulnerableRemaining,
          blocking: actor.combatState.blocking,
          parryingRemaining: actor.combatState.parryingRemaining,
          plantedAnchors: actor.groundingSolver.export_anchor_snapshots(),
          chainStates: actor.chainSolver.export_state(),
          hitLedger: hitLedgerObj
        }
      })
    }
  }

  public restore_snapshot (snapshot: ReplaySnapshot): void {
    this.world.reset_obstacles()
    this.traceEvaluator.reset_history()
    this.clock.tick = snapshot.tick
    this.clock.simulationTime = snapshot.simulationTime
    this.clock.sourceClipTime = snapshot.simulationTime

    for (const snap of snapshot.actors) {
      const actor = this.actors.get(snap.actorId)
      if (actor === undefined) continue
      actor.position.set(...snap.position)
      actor.yawRadians = snap.yawRadians
      actor.velocity.set(...snap.velocity)
      actor.combatState.health = snap.health
      actor.combatState.stamina = snap.stamina
      actor.combatState.hitstunRemaining = snap.hitstunRemaining
      actor.combatState.currentActionId = snap.currentActionId
      actor.combatState.actionTime = snap.actionTime
      actor.combatState.prevActionTime = snap.actionTime
      actor.combatState.bufferedActionId = snap.bufferedActionId
      actor.combatState.invulnerableRemaining = snap.invulnerableRemaining
      actor.combatState.blocking = snap.blocking
      actor.combatState.parryingRemaining = snap.parryingRemaining
      actor.combatState.activeStrikeWindows = []
      actor.combatState.hitLedger = new Map(Object.entries(snap.hitLedger))
      actor.groundingSolver.import_anchor_snapshots(snap.plantedAnchors, this.world)
      actor.chainSolver.import_state(snap.chainStates)
      this.sync_actor_root_matrix(actor)
    }
  }

  private sync_actor_root_matrix (actor: RuntimeActorInstance): void {
    actor.rootMatrix.compose(
      actor.position,
      new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), actor.yawRadians),
      new Vector3(1, 1, 1)
    )
    update_skeleton_world_matrices(actor.config.skeleton, actor.rootMatrix)
  }
}
