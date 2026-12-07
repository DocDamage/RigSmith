import { type AnimationClip, type Skeleton, type SkinnedMesh, Vector3 } from 'three'
import { EquipmentManager } from '../combat/EquipmentManager.ts'
import { type RuntimeActorConfig } from '../motion-runtime/MotionRuntime.ts'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import {
  type CombatProfile,
  type ContactTrack,
  type RigCapabilityProfile,
  type SecondaryMotionProfile,
  type TargetBehaviorType,
  type TestScenario,
  type TestScenarioObstacle
} from '../project/ProjectSchema.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { PlaytestRunner, create_default_test_obstacles } from './PlaytestRunner.ts'

export type PairedInteractionKind =
  | 'grab'
  | 'throw'
  | 'execution'
  | 'parry-clash'
  | 'synchronized-attack'

export interface PairedInteractionDefinition {
  interactionId: string
  label: string
  kind: PairedInteractionKind
  initiatorActorId: string
  responderActorId: string
  initiatorActionId: string
  responderReactionClipId: string
  relativeOffsetMeters: [number, number, number]
  syncFacing: boolean
  durationSeconds: number
}

export interface StudioCharacterSlot {
  actorId: string
  label: string
  team: 'player' | 'enemy'
  behavior: 'player-controlled' | TargetBehaviorType
  skeleton: Skeleton
  skinnedMeshes: SkinnedMesh[]
  registry: RigIdentityRegistry
  rigProfile: RigCapabilityProfile
  combatProfile: CombatProfile
  secondaryProfile: SecondaryMotionProfile
  equipment: EquipmentManager
  clips: Map<string, AnimationClip>
  contactTracks: Map<string, ContactTrack>
  defaultClipId: string
  spawnPosition: [number, number, number]
  spawnYawRadians: number
  moveSpeedMps: number
  heightMeters: number
  weaponLabel?: string
}

export interface ProportionInteractionReport {
  attackerActorId: string
  defenderActorId: string
  attackerHeightMeters: number
  defenderHeightMeters: number
  weaponReachMeters: number
  defenderHurtboxHeightRange: [number, number]
  strikeAlignmentStatus: 'aligned' | 'overshoots-high' | 'undershoots-low'
  notes: string
}

function measure_skeleton_height (skeleton: Skeleton): number {
  skeleton.bones.forEach((b) => { b.updateMatrixWorld(true) })
  let minY = Infinity
  let maxY = -Infinity
  for (const b of skeleton.bones) {
    const y = b.getWorldPosition(new Vector3()).y
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  return Number.isFinite(minY) ? Math.max(0.4, maxY - minY) : 1.7
}

/**
 * Priority 8: Multi-character Scene Studio.
 * Authoring environment for 2+ distinct character rigs, weapons, proportions,
 * and synchronized paired interactions (grabs, throws, executions, parry clashes).
 */
export class MultiCharacterStudio {
  private readonly slots = new Map<string, StudioCharacterSlot>()
  private readonly interactions = new Map<string, PairedInteractionDefinition>()
  private obstacles: TestScenarioObstacle[] = create_default_test_obstacles()

  public add_or_update_character (input: {
    actorId: string
    label: string
    team: 'player' | 'enemy'
    behavior?: 'player-controlled' | TargetBehaviorType
    skeleton: Skeleton
    skinnedMeshes?: SkinnedMesh[]
    registry?: RigIdentityRegistry
    rigProfile?: RigCapabilityProfile
    combatProfile: CombatProfile
    secondaryProfile?: SecondaryMotionProfile
    equipment?: EquipmentManager
    clips: Map<string, AnimationClip>
    contactTracks?: Map<string, ContactTrack>
    defaultClipId?: string
    spawnPosition?: [number, number, number]
    spawnYawRadians?: number
    moveSpeedMps?: number
    weaponLabel?: string
  }): StudioCharacterSlot {
    const registry = input.registry ?? new RigIdentityRegistry(`rig_${input.actorId}`, 'custom')
    if (input.registry === undefined) {
      registry.register_skeleton(input.skeleton, input.skinnedMeshes ?? [])
    }
    const rigProfile = input.rigProfile ?? RigCapabilityMapper.build_profile(input.skeleton, registry, {
      skinnedMeshes: input.skinnedMeshes
    })
    const defaultClipId = input.defaultClipId ?? Array.from(input.clips.keys())[0] ?? 'idle'
    const slot: StudioCharacterSlot = {
      actorId: input.actorId,
      label: input.label,
      team: input.team,
      behavior: input.behavior ?? (input.team === 'player' ? 'player-controlled' : 'stationary'),
      skeleton: input.skeleton,
      skinnedMeshes: input.skinnedMeshes ?? [],
      registry,
      rigProfile,
      combatProfile: input.combatProfile,
      secondaryProfile: input.secondaryProfile ?? {
        profileId: `sec_${input.actorId}`,
        solverVersion: 'kawaii-ts/1.0.0',
        units: 'meters',
        space: 'world',
        chains: []
      },
      equipment: input.equipment ?? new EquipmentManager(),
      clips: input.clips,
      contactTracks: input.contactTracks ?? new Map(),
      defaultClipId,
      spawnPosition: input.spawnPosition ?? [0, 0, this.slots.size * 1.4],
      spawnYawRadians: input.spawnYawRadians ?? (input.team === 'player' ? 0 : Math.PI),
      moveSpeedMps: input.moveSpeedMps ?? 2.6,
      heightMeters: Number(measure_skeleton_height(input.skeleton).toFixed(3)),
      weaponLabel: input.weaponLabel
    }
    this.slots.set(input.actorId, slot)
    return slot
  }

  public remove_character (actorId: string): boolean {
    return this.slots.delete(actorId)
  }

  public list_characters (): StudioCharacterSlot[] {
    return Array.from(this.slots.values())
  }

  public set_obstacles (obstacles: TestScenarioObstacle[]): void {
    this.obstacles = [...obstacles]
  }

  public add_paired_interaction (def: PairedInteractionDefinition): void {
    this.interactions.set(def.interactionId, { ...def })
  }

  public remove_paired_interaction (interactionId: string): void {
    this.interactions.delete(interactionId)
  }

  public list_paired_interactions (): PairedInteractionDefinition[] {
    return Array.from(this.interactions.values())
  }

  /**
   * Builds a TestScenario + RuntimeActorConfig[] containing all loaded studio characters.
   */
  public build_scenario (scenarioId: string = 'scn_studio', label: string = 'Multi-Character Studio'): {
    scenario: TestScenario
    actorConfigs: RuntimeActorConfig[]
  } {
    const slots = this.list_characters()
    const scenario: TestScenario = {
      scenarioId,
      label,
      seed: 1,
      fixedTickHz: 60,
      obstacles: [...this.obstacles],
      actors: slots.map((s) => ({
        actorId: s.actorId,
        label: s.label,
        team: s.team,
        rigId: s.rigProfile.rigId,
        combatProfileId: s.combatProfile.profileId,
        position: [...s.spawnPosition],
        yawRadians: s.spawnYawRadians,
        behavior: s.behavior,
        moveSpeedMps: s.moveSpeedMps
      }))
    }

    const actorConfigs: RuntimeActorConfig[] = slots.map((s) => ({
      actorId: s.actorId,
      team: s.team,
      position: new Vector3(...s.spawnPosition),
      yawRadians: s.spawnYawRadians,
      moveSpeedMps: s.moveSpeedMps,
      skeleton: s.skeleton,
      registry: s.registry,
      restPose: PoseAdapter.capture_rest_pose(s.skeleton, s.registry),
      rigProfile: s.rigProfile,
      combatProfile: s.combatProfile,
      secondaryProfile: s.secondaryProfile,
      equipment: s.equipment,
      clips: s.clips,
      contactTracks: s.contactTracks,
      defaultClipId: s.defaultClipId
    }))

    return { scenario, actorConfigs }
  }

  /**
   * Aligns initiator & responder in the live PlaytestRunner and executes a paired interaction
   * (grab, throw, execution, parry clash, or synchronized attack).
   */
  public trigger_paired_interaction (interactionId: string, playtest: PlaytestRunner): boolean {
    const def = this.interactions.get(interactionId)
    if (def === undefined) return false

    const runtime = playtest.runtime
    const initiator = runtime.get_actor(def.initiatorActorId)
    const responder = runtime.get_actor(def.responderActorId)
    if (initiator === undefined || responder === undefined) return false

    const offset = new Vector3(...def.relativeOffsetMeters).applyAxisAngle(new Vector3(0, 1, 0), initiator.yawRadians)
    responder.position.copy(initiator.position).add(offset)
    if (def.syncFacing) {
      responder.yawRadians = initiator.yawRadians + Math.PI
    }
    runtime.notify_discontinuity(responder.actorId)

    runtime.submit_input({
      tick: runtime.clock.tick,
      actorId: initiator.actorId,
      moveInput: [0, 0],
      turnInput: 0,
      actionTriggerId: def.initiatorActionId,
      blocking: false,
      parryPressed: false
    })
    responder.combatState.reactionClipId = def.responderReactionClipId
    responder.combatState.hitstunRemaining = def.durationSeconds
    return true
  }

  /**
   * Evaluates height & reach alignment between two differently proportioned characters.
   */
  public evaluate_proportion_interaction (attackerActorId: string, defenderActorId: string): ProportionInteractionReport | null {
    const attacker = this.slots.get(attackerActorId)
    const defender = this.slots.get(defenderActorId)
    if (attacker === undefined || defender === undefined) return null

    const trace = attacker.combatProfile.traces[0]
    let reach = attacker.heightMeters * 0.6
    if (trace !== undefined) {
      const startA = attacker.equipment.get_anchor(trace.startAnchorId)
      const endA = attacker.equipment.get_anchor(trace.endAnchorId)
      if (startA !== undefined && endA !== undefined) {
        const len = new Vector3(...startA.localTransform.position).distanceTo(new Vector3(...endA.localTransform.position))
        reach = len + trace.radiusMeters + attacker.heightMeters * 0.35
      }
    }

    const defMinY = 0
    const defMaxY = defender.heightMeters
    const strikeY = attacker.heightMeters * 0.58

    let status: ProportionInteractionReport['strikeAlignmentStatus'] = 'aligned'
    let notes = `Strike height (${strikeY.toFixed(2)}m) cleanly intersects "${defender.label}" hurtbox range [0.00m .. ${defMaxY.toFixed(2)}m].`
    if (strikeY > defMaxY * 0.95) {
      status = 'overshoots-high'
      notes = `Attacker strike plane (${strikeY.toFixed(2)}m) may overshoot short target "${defender.label}" (${defMaxY.toFixed(2)}m); consider downward pitch or low hurtbox trace.`
    } else if (strikeY < defMinY + 0.15 && defender.heightMeters > attacker.heightMeters * 1.6) {
      status = 'undershoots-low'
      notes = `Attacker (${attacker.heightMeters.toFixed(2)}m) strikes low against tall target "${defender.label}" (${defMaxY.toFixed(2)}m).`
    }

    return {
      attackerActorId,
      defenderActorId,
      attackerHeightMeters: attacker.heightMeters,
      defenderHeightMeters: defender.heightMeters,
      weaponReachMeters: Number(reach.toFixed(3)),
      defenderHurtboxHeightRange: [defMinY, Number(defMaxY.toFixed(3))],
      strikeAlignmentStatus: status,
      notes
    }
  }
}
