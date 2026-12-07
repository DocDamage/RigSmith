import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3
} from 'three'
import { EquipmentManager } from './EquipmentManager.ts'
import { MotionRuntime } from '../motion-runtime/MotionRuntime.ts'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { PlaytestRunner, create_default_test_obstacles } from '../playtest/PlaytestRunner.ts'
import { type CombatProfile, type TestScenario } from '../project/ProjectSchema.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { WorldCollisionBackend } from '../world/WorldCollisionBackend.ts'

function create_combat_rig (rigId: string, team: 'player' | 'enemy'): {
  skeleton: Skeleton
  registry: RigIdentityRegistry
  equipment: EquipmentManager
  combatProfile: CombatProfile
  clips: Map<string, AnimationClip>
} {
  const root = new Bone(); root.name = 'root'
  const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.0, 0); root.add(pelvis)
  const handR = new Bone(); handR.name = 'hand_r'; handR.position.set(0, 0.2, 0.2); pelvis.add(handR)
  root.updateMatrixWorld(true)

  const skeleton = new Skeleton([root, pelvis, handR])
  const registry = new RigIdentityRegistry(rigId, 'human')
  registry.register_skeleton(skeleton)

  const handId = registry.get_bone_id(handR)!
  const pelvisId = registry.get_bone_id(pelvis)!

  const grip = EquipmentManager.create_anchor({
    anchorId: `anc_grip_${rigId}`,
    label: 'Grip',
    parentBoneId: handId,
    exportBoneName: 'hand_r',
    semanticRole: 'main-hand',
    position: [0, 0, 0]
  })
  const tip = EquipmentManager.create_anchor({
    anchorId: `anc_tip_${rigId}`,
    label: 'Tip',
    parentBoneId: handId,
    exportBoneName: 'hand_r',
    semanticRole: 'weapon-tip',
    position: [0, 0, 1.1]
  })
  const equipment = new EquipmentManager()
  equipment.set_anchors([grip, tip])

  // Fast sweeping swing across front arc in [0, 0.3]s
  const qStart = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -1.1)
  const qMid = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0)
  const qEnd = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 1.1)
  const swingClip = new AnimationClip('SlashClip', 0.4, [
    new QuaternionKeyframeTrack('pelvis.quaternion', [0, 0.15, 0.3, 0.4], [
      qStart.x, qStart.y, qStart.z, qStart.w,
      qMid.x, qMid.y, qMid.z, qMid.w,
      qEnd.x, qEnd.y, qEnd.z, qEnd.w,
      qEnd.x, qEnd.y, qEnd.z, qEnd.w
    ])
  ])

  const idleClip = new AnimationClip('IdleClip', 0.4, [])
  const clips = new Map<string, AnimationClip>([
    ['idle', idleClip],
    ['slash', swingClip]
  ])

  const combatProfile: CombatProfile = {
    profileId: `cp_${rigId}`,
    rigId,
    defaultActionId: 'slash1',
    actions: [
      {
        actionId: 'slash1',
        label: 'Slash 1',
        clipId: 'slash',
        playbackRate: 1,
        startupDuration: 0.02,
        totalDuration: 0.4,
        movementPolicy: 'locked',
        interruptionPriority: 2,
        staminaCost: 10,
        damage: 25,
        hitstunDuration: 0.3,
        knockbackImpulse: [0, 0, 1.5],
        activeTraceWindows: [
          // Short sub-frame-capable window + sweeping arc
          { windowId: 'w1', startTime: 0.04, endTime: 0.25, traceId: 'sword_trace', strikeGroupId: 'sg_1' }
        ],
        transitionWindows: [
          { windowId: 'tw1', startTime: 0.18, endTime: 0.38, targetActionIds: ['slash2'], consumeBufferedInput: true, cancelPriority: 1 }
        ],
        invulnerabilityWindows: []
      },
      {
        actionId: 'slash2',
        label: 'Slash 2',
        clipId: 'slash',
        playbackRate: 1,
        startupDuration: 0.02,
        totalDuration: 0.4,
        movementPolicy: 'locked',
        interruptionPriority: 3,
        staminaCost: 10,
        damage: 35,
        hitstunDuration: 0.3,
        knockbackImpulse: [0, 0, 2],
        activeTraceWindows: [
          { windowId: 'w2', startTime: 0.04, endTime: 0.25, traceId: 'sword_trace', strikeGroupId: 'sg_2' }
        ],
        transitionWindows: [],
        invulnerabilityWindows: []
      }
    ],
    traces: [
      {
        traceId: 'sword_trace',
        label: 'Sword',
        startAnchorId: grip.anchorId,
        endAnchorId: tip.anchorId,
        shapeType: 'swept-sphere',
        radiusMeters: 0.15,
        spatialSamples: 6,
        maxTemporalSubsteps: 8,
        maxArcAngleRadians: 0.2,
        repeatPolicy: 'once-per-strike',
        rearmIntervalSeconds: 0.25,
        respectEnvironmentOcclusion: false
      }
    ],
    hurtboxes: [
      {
        hurtboxId: `hb_${rigId}`,
        label: 'Torso',
        ownerId: rigId,
        boneId: pelvisId,
        shape: 'capsule',
        localOffset: [0, -0.3, 0],
        localEndOffset: [0, 0.5, 0],
        radiusMeters: 0.35,
        hitGroup: 'body',
        damageMultiplier: 1,
        defenseRouting: 'standard'
      }
    ],
    maxHealth: 100,
    maxStamina: 100,
    staminaRegenPerSecond: 10,
    simultaneousTradePolicy: 'allow-trade'
  }

  void team
  return { skeleton, registry, equipment, combatProfile, clips }
}

function create_two_actor_runner (): PlaytestRunner {
  const world = new WorldCollisionBackend(create_default_test_obstacles())
  const runtime = new MotionRuntime(world)
  const runner = new PlaytestRunner(runtime)

  const p = create_combat_rig('rig_p', 'player')
  const e = create_combat_rig('rig_e', 'enemy')

  const scenario: TestScenario = {
    scenarioId: 'scn_combat',
    label: 'Combat Test',
    seed: 1,
    fixedTickHz: 60,
    obstacles: create_default_test_obstacles(),
    actors: [
      {
        actorId: 'player',
        label: 'Player',
        team: 'player',
        rigId: 'rig_p',
        combatProfileId: p.combatProfile.profileId,
        position: [0, 0, 0],
        yawRadians: 0,
        behavior: 'player-controlled',
        moveSpeedMps: 3
      },
      {
        actorId: 'enemy',
        label: 'Enemy',
        team: 'enemy',
        rigId: 'rig_e',
        combatProfileId: e.combatProfile.profileId,
        position: [0, 0, 1.0],
        yawRadians: Math.PI,
        behavior: 'stationary',
        moveSpeedMps: 2
      }
    ]
  }

  runner.setup_scenario(scenario, [
    {
      actorId: 'player',
      team: 'player',
      position: new Vector3(0, 0, 0),
      yawRadians: 0,
      moveSpeedMps: 3,
      skeleton: p.skeleton,
      registry: p.registry,
      restPose: PoseAdapter.capture_rest_pose(p.skeleton, p.registry),
      rigProfile: RigCapabilityMapper.build_profile(p.skeleton, p.registry),
      combatProfile: p.combatProfile,
      secondaryProfile: { profileId: 's1', solverVersion: 'kawaii-ts/1.0.0', units: 'meters', space: 'world', chains: [] },
      equipment: p.equipment,
      clips: p.clips,
      contactTracks: new Map(),
      defaultClipId: 'idle'
    },
    {
      actorId: 'enemy',
      team: 'enemy',
      position: new Vector3(0, 0, 1.0),
      yawRadians: Math.PI,
      moveSpeedMps: 2,
      skeleton: e.skeleton,
      registry: e.registry,
      restPose: PoseAdapter.capture_rest_pose(e.skeleton, e.registry),
      rigProfile: RigCapabilityMapper.build_profile(e.skeleton, e.registry),
      combatProfile: e.combatProfile,
      secondaryProfile: { profileId: 's2', solverVersion: 'kawaii-ts/1.0.0', units: 'meters', space: 'world', chains: [] },
      equipment: e.equipment,
      clips: e.clips,
      contactTracks: new Map(),
      defaultClipId: 'idle'
    }
  ])

  return runner
}

describe('MeleeTraceEvaluator, ActionStateMachine, CombatResolver, and PlaytestRunner', () => {
  it('applies damage once per strike group despite multiple spatial samples and supports combo buffering + replay', () => {
    const runner = create_two_actor_runner()
    runner.start_recording()

    // Trigger slash1 on tick 1
    runner.submit_player_input({
      actorId: 'player',
      moveInput: [0, 0],
      turnInput: 0,
      actionTriggerId: 'slash1',
      blocking: false,
      parryPressed: false
    })

    for (let t = 0; t < 15; t++) {
      if (t === 11) {
        // Buffer combo slash2 inside transition window [0.18, 0.38]
        runner.submit_player_input({
          actorId: 'player',
          moveInput: [0, 0],
          turnInput: 0,
          actionTriggerId: 'slash2',
          blocking: false,
          parryPressed: false
        })
      }
      runner.step_once()
    }

    // Enemy hit once by slash1 (25 dmg) -> HP = 75
    const enemyAfterSlash1 = runner.runtime.get_actor('enemy')!
    expect(enemyAfterSlash1.combatState.health).toBe(75)

    // Advance through combo slash2
    for (let t = 0; t < 18; t++) {
      runner.step_once()
    }

    // Enemy hit once more by slash2 (35 dmg) -> HP = 40
    expect(enemyAfterSlash1.combatState.health).toBe(40)
    const recordedFrames = runner.stop_recording()

    // Reset and replay deterministically -> identical final HP
    runner.start_replay(recordedFrames)
    const totalTicks = runner.runtime.clock.tick
    runner.reset_scenario()
    runner.start_replay(recordedFrames)
    for (let t = 0; t < 33; t++) {
      runner.step_once()
    }
    expect(runner.runtime.get_actor('enemy')!.combatState.health).toBe(40)
    void totalTicks
  })

  it('handles timed parry interrupting attacker and causes zero damage in Inspect mode', () => {
    const runner = create_two_actor_runner()

    // Inspect mode scrubbing must NEVER apply combat damage
    runner.runtime.inspect_at_time(0.15)
    expect(runner.runtime.get_actor('enemy')!.combatState.health).toBe(100)

    // Reset to playtest and have enemy timed-parry player's slash1
    runner.reset_scenario()
    runner.submit_player_input({
      actorId: 'player',
      moveInput: [0, 0],
      turnInput: 0,
      actionTriggerId: 'slash1',
      blocking: false,
      parryPressed: false
    })
    runner.runtime.submit_input({
      tick: 1,
      actorId: 'enemy',
      moveInput: [0, 0],
      turnInput: 0,
      actionTriggerId: null,
      blocking: true,
      parryPressed: true
    })

    for (let t = 0; t < 15; t++) {
      runner.step_once()
    }

    const parryEvent = runner.recentCombatEvents.find((e) => e.outcome === 'parried')
    expect(parryEvent).toBeDefined()
    expect(runner.runtime.get_actor('enemy')!.combatState.health).toBe(100)
    expect(runner.runtime.get_actor('player')!.combatState.hitstunRemaining).toBeGreaterThan(0)
  })
})
