import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  VectorKeyframeTrack
} from 'three'
import { EquipmentManager } from '../combat/EquipmentManager.ts'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { MotionRuntime } from '../motion-runtime/MotionRuntime.ts'
import { create_default_test_obstacles } from '../playtest/PlaytestRunner.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { WorldCollisionBackend } from '../world/WorldCollisionBackend.ts'
import { AnimationLayerBlender, MotionMatchingEngine } from './MotionMatchingEngine.ts'

describe('Priority 9: Animation Layers & Motion Matching', () => {
  it('preprocesses a motion database, selects turning vs straight run clips by trajectory cost, and blends layers', async () => {
    const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1, 0)
    const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, -0.05, 0); pelvis.add(thighL)
    const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45, 0); thighL.add(shinL)
    const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45, 0); shinL.add(footL)
    pelvis.updateMatrixWorld(true)

    const skeleton = new Skeleton([pelvis, thighL, shinL, footL])
    const registry = new RigIdentityRegistry('rig_mm', 'human')
    registry.register_skeleton(skeleton)
    const profile = RigCapabilityMapper.build_profile(skeleton, registry)
    const restPose = PoseAdapter.capture_rest_pose(skeleton, registry)

    // Clip 1: Straight forward run (+Z)
    const runStraight = new AnimationClip('run_straight', 0.8, [
      new VectorKeyframeTrack('pelvis.position', [0, 0.4, 0.8], [0, 1, 0, 0, 1, 1.6, 0, 1, 3.2])
    ])

    // Clip 2: Sharp right turn run (+X curve + yaw)
    const qTurn = new Quaternion().setFromAxisAngle({ x: 0, y: 1, z: 0 } as never, 1.2)
    const runTurnRight = new AnimationClip('run_turn_right', 0.8, [
      new VectorKeyframeTrack('pelvis.position', [0, 0.4, 0.8], [0, 1, 0, 0.8, 1, 0.8, 2.2, 1, 0.8]),
      new QuaternionKeyframeTrack('pelvis.quaternion', [0, 0.4, 0.8], [0, 0, 0, 1, qTurn.x, qTurn.y, qTurn.z, qTurn.w, qTurn.x, qTurn.y, qTurn.z, qTurn.w])
    ])

    const clips = new Map([
      ['run_straight', runStraight],
      ['run_turn_right', runTurnRight]
    ])

    const mm = new MotionMatchingEngine()
    const db = mm.build_database({ clips, skeleton, registry, restPose, profile, sampleRateHz: 15 })
    expect(db.frames.length).toBeGreaterThan(15)

    // Query sharp right turn trajectory -> should select `run_turn_right`
    const res = mm.step_and_evaluate({
      dtSeconds: 0.2,
      query: {
        desiredVelocity: [3.0, 0, 0.5],
        desiredTrajectory: [
          { dtSeconds: 0.2, localPosXZ: [0.5, 0.2], localYawRad: 0.5 },
          { dtSeconds: 0.4, localPosXZ: [1.1, 0.3], localYawRad: 1.0 },
          { dtSeconds: 0.6, localPosXZ: [1.9, 0.3], localYawRad: 1.2 }
        ]
      },
      clips,
      restPose,
      skeleton,
      registry
    })

    expect(res.selection.selected.frame.clipId).toBe('run_turn_right')
    expect(res.selection.alternatives.length).toBeGreaterThan(0)

    // Verify layered pose blending
    const blended = AnimationLayerBlender.blend_layers(restPose, restPose, [
      { pose: res.pose, weight: 0.5, blendMode: 'override' }
    ])
    const pelvisId = registry.get_bone_id(pelvis)!
    expect(blended.get(pelvisId)).toBeDefined()

    // Verify MotionRuntime executes motion matching directly during live movement ticks
    const runtime = new MotionRuntime(new WorldCollisionBackend(create_default_test_obstacles()))
    runtime.clock.mode = 'playtest'
    runtime.add_actor({
      actorId: 'mm_actor',
      team: 'player',
      position: new (await import('three')).Vector3(0, 0, 0),
      yawRadians: 0,
      moveSpeedMps: 3.0,
      skeleton,
      registry,
      restPose,
      rigProfile: profile,
      combatProfile: {
        profileId: 'c_mm',
        rigId: profile.rigId,
        defaultActionId: 'idle',
        actions: [],
        traces: [],
        hurtboxes: [],
        maxHealth: 100,
        maxStamina: 100,
        staminaRegenPerSecond: 10,
        simultaneousTradePolicy: 'allow-trade'
      },
      secondaryProfile: {
        profileId: 's_mm',
        solverVersion: 'kawaii-ts/1.0.0',
        units: 'meters',
        space: 'world',
        chains: []
      },
      equipment: new EquipmentManager(),
      clips,
      contactTracks: new Map(),
      defaultClipId: 'run_straight',
      locomotionMode: 'motion-matching',
      motionMatching: mm
    })
    runtime.submit_input({
      tick: 0,
      actorId: 'mm_actor',
      moveInput: [1.0, 0.1],
      turnInput: 0.7,
      actionTriggerId: null,
      blocking: false,
      parryPressed: false
    })
    runtime.step_fixed_tick()
    const actor = runtime.get_actor('mm_actor')!
    expect(actor.lastMotionMatchClipId).toBe('run_turn_right')
    expect(actor.position.x).toBeGreaterThan(0.02)
  })
})
