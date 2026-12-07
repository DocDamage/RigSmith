import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack
} from 'three'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { WorldCollisionBackend } from '../world/WorldCollisionBackend.ts'
import { LocomotionSystem } from './LocomotionSystem.ts'

function create_biped_walk_rig () {
  const root = new Bone(); root.name = 'root'
  const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.0, 0); root.add(pelvis)
  const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, -0.05, 0); pelvis.add(thighL)
  const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45, 0); thighL.add(shinL)
  const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45, 0); shinL.add(footL)
  const thighR = new Bone(); thighR.name = 'thigh_r'; thighR.position.set(-0.15, -0.05, 0); pelvis.add(thighR)
  const shinR = new Bone(); shinR.name = 'shin_r'; shinR.position.set(0, -0.45, 0); thighR.add(shinR)
  const footR = new Bone(); footR.name = 'foot_r'; footR.position.set(0, -0.45, 0); shinR.add(footR)
  root.updateMatrixWorld(true)

  const skeleton = new Skeleton([root, pelvis, thighL, shinL, footL, thighR, shinR, footR])
  const registry = new RigIdentityRegistry('rig_loco', 'human')
  registry.register_skeleton(skeleton)
  const profile = RigCapabilityMapper.build_profile(skeleton, registry)

  const clip = new AnimationClip('walk_cycle', 1.0, [
    new VectorKeyframeTrack('pelvis.position', [0, 0.5, 1.0], [0, 1.0, 0, 0, 1.04, 0.7, 0, 1.0, 1.4]),
    new QuaternionKeyframeTrack('thigh_l.quaternion', [0, 0.5, 1.0], [0, 0, 0, 1, 0.2, 0, 0, 0.98, 0, 0, 0, 1])
  ])

  return { skeleton, registry, profile, clip }
}

describe('Priority 3: Advanced Foot IK and Procedural Locomotion', () => {
  it('classifies walk/sprint/crouch/climb/jump/land states and scales stride cleanly', () => {
    expect(LocomotionSystem.classify_locomotion_state({
      horizontalSpeedMps: 0.05, verticalVelocityMps: 0, grounded: true, wasGrounded: true
    })).toBe('idle')
    expect(LocomotionSystem.classify_locomotion_state({
      horizontalSpeedMps: 1.6, verticalVelocityMps: 0, grounded: true, wasGrounded: true
    })).toBe('walk')
    expect(LocomotionSystem.classify_locomotion_state({
      horizontalSpeedMps: 5.2, verticalVelocityMps: 0, grounded: true, wasGrounded: true
    })).toBe('sprint')
    expect(LocomotionSystem.classify_locomotion_state({
      horizontalSpeedMps: 1.2, verticalVelocityMps: 0, grounded: true, wasGrounded: true, crouching: true
    })).toBe('crouch')
    expect(LocomotionSystem.classify_locomotion_state({
      horizontalSpeedMps: 0.5, verticalVelocityMps: 1.2, grounded: true, wasGrounded: true, climbing: true
    })).toBe('climb')
    expect(LocomotionSystem.classify_locomotion_state({
      horizontalSpeedMps: 2.0, verticalVelocityMps: 3.0, grounded: false, wasGrounded: true
    })).toBe('jump')
    expect(LocomotionSystem.classify_locomotion_state({
      horizontalSpeedMps: 2.0, verticalVelocityMps: -2.0, grounded: true, wasGrounded: false
    })).toBe('land')

    const adj = LocomotionSystem.compute_stride_adjustment(2.8, 1.4)
    expect(adj.strideScale).toBeGreaterThan(1)
    expect(adj.playbackRateScale).toBeGreaterThan(1)
  })

  it('evaluates foot roll, toe pivot, predictive placement, quadruped gaits, and automatic movement calibration', () => {
    const { skeleton, registry, profile, clip } = create_biped_walk_rig()
    const world = new WorldCollisionBackend([
      {
        obstacleId: 'floor',
        label: 'Floor',
        kind: 'ground-plane',
        position: [0, 0, 0],
        size: [20, 0.2, 20],
        rotationEulerRad: [0, 0, 0]
      },
      {
        obstacleId: 'step_ahead',
        label: 'Step',
        kind: 'step',
        position: [0.15, 0.12, 0.6],
        size: [1.0, 0.24, 1.0],
        rotationEulerRad: [0, 0, 0]
      }
    ])

    // Foot roll & toe pivot during late stance
    const roll = LocomotionSystem.evaluate_foot_roll({
      limb: profile.supportLimbs[0],
      heelWorld: new Vector3(0.15, 0.02, -0.06),
      soleWorld: new Vector3(0.15, 0.02, 0),
      toeWorld: new Vector3(0.15, 0.02, 0.12),
      world,
      plantedProgress: 0.85,
      planted: true
    })
    expect(roll.toePivotRad).toBeGreaterThan(0.1)
    expect(roll.supportWeight).toBeGreaterThan(0.8)

    // Predictive placement ahead onto elevated step
    const predicted = LocomotionSystem.predict_foot_placement({
      limb: profile.supportLimbs[0],
      currentFootWorld: new Vector3(0.15, 0.0, 0.1),
      hipWorld: new Vector3(0.15, 0.95, 0.1),
      actorVelocity: new Vector3(0, 0, 2.5),
      yawRateRadPerSec: 0,
      world,
      lookaheadSeconds: 0.2
    })
    expect(predicted.predictedWorld.y).toBeGreaterThan(0.15)
    expect(predicted.reachable).toBe(true)

    // Quadruped gait intervals
    const quadProfile = {
      ...profile,
      supportLimbs: [
        { ...profile.supportLimbs[0], limbId: 'rl', exportAlias: 'contact_l' },
        { ...profile.supportLimbs[1], limbId: 'rr', exportAlias: 'contact_r' },
        { ...profile.supportLimbs[0], limbId: 'fl', exportAlias: 'contact_fl' },
        { ...profile.supportLimbs[1], limbId: 'fr', exportAlias: 'contact_fr' }
      ]
    }
    const trot = LocomotionSystem.generate_gait_contact_intervals(quadProfile, 'quad-trot-diagonal', 1.0)
    expect(trot.rl[0].startTime).toBe(trot.fr[0].startTime)
    expect(trot.rr[0].startTime).toBe(trot.fl[0].startTime)

    // Automatic Movement Calibration
    const restPose = PoseAdapter.capture_rest_pose(skeleton, registry)
    const cal = LocomotionSystem.calibrate_movement({
      clip,
      clipId: 'walk_cycle',
      skeleton,
      registry,
      restPose,
      profile,
      targetTravelSpeedMps: 1.8
    })
    expect(cal.calibratedTracks.length).toBe(2)
    expect(cal.remainingSlideMeters).toBeLessThanOrEqual(cal.beforeSlideMeters)
    expect(cal.recommendedPlaybackRate).toBeGreaterThan(0.5)
  })
})
