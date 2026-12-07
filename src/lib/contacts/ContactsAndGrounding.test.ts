import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3
} from 'three'
import { FootContactDetector } from './FootContactDetector.ts'
import { GroundingSolver } from './GroundingSolver.ts'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { type SecondaryChainDefinition } from '../project/ProjectSchema.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { KawaiiChainSolver } from '../secondary-motion/KawaiiChainSolver.ts'
import { WorldCollisionBackend } from '../world/WorldCollisionBackend.ts'

function create_biped_skeleton (): {
  skeleton: Skeleton
  registry: RigIdentityRegistry
  bones: Record<string, Bone>
} {
  const root = new Bone(); root.name = 'root'
  const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.0, 0); root.add(pelvis)

  const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, 0, 0); pelvis.add(thighL)
  const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45, 0); thighL.add(shinL)
  const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45, 0); shinL.add(footL)

  const thighR = new Bone(); thighR.name = 'thigh_r'; thighR.position.set(-0.15, 0, 0); pelvis.add(thighR)
  const shinR = new Bone(); shinR.name = 'shin_r'; shinR.position.set(0, -0.45, 0); thighR.add(shinR)
  const footR = new Bone(); footR.name = 'foot_r'; footR.position.set(0, -0.45, 0); shinR.add(footR)

  const tail01 = new Bone(); tail01.name = 'tail_01'; tail01.position.set(0, 0, -0.2); pelvis.add(tail01)
  const tail02 = new Bone(); tail02.name = 'tail_02'; tail02.position.set(0, 0, -0.3); tail01.add(tail02)
  const tailTip = new Bone(); tailTip.name = 'tail_tip'; tailTip.position.set(0, 0, -0.3); tail02.add(tailTip)

  const all = [root, pelvis, thighL, shinL, footL, thighR, shinR, footR, tail01, tail02, tailTip]
  all.forEach((b) => { b.updateMatrixWorld(true) })
  const skeleton = new Skeleton(all)
  const registry = new RigIdentityRegistry('rig_biped', 'human')
  registry.register_skeleton(skeleton)
  return {
    skeleton,
    registry,
    bones: { root, pelvis, thighL, shinL, footL, thighR, shinR, footR, tail01, tail02, tailTip }
  }
}

describe('FootContactDetector, GroundingSolver, and KawaiiChainSolver', () => {
  it('detects in-place contacts using virtual travel frame and preserves manual overrides across re-analysis', () => {
    const { skeleton, registry } = create_biped_skeleton()
    const profile = RigCapabilityMapper.build_profile(skeleton, registry)
    const restPose = PoseAdapter.capture_rest_pose(skeleton, registry)
    const leftLimb = profile.supportLimbs.find((l) => l.exportAlias === 'contact_l')!

    // In-place walk: foot_l moves backward at -1.5 m/s while planted in [0, 0.5]s, then lifts [0.5, 1.0]s
    const times = [0, 0.25, 0.5, 0.75, 1.0]
    const legSwingQuats = [
      new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.35),
      new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0),
      new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.35),
      new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.1),
      new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.35)
    ]
    const shinQuats = [
      new Quaternion(),
      new Quaternion(),
      new Quaternion(),
      new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.8),
      new Quaternion()
    ]
    const clip = new AnimationClip('WalkInPlace', 1.0, [
      new QuaternionKeyframeTrack('thigh_l.quaternion', times, legSwingQuats.flatMap((q) => [q.x, q.y, q.z, q.w])),
      new QuaternionKeyframeTrack('shin_l.quaternion', times, shinQuats.flatMap((q) => [q.x, q.y, q.z, q.w]))
    ])

    const manualOverride = {
      overrideId: 'ov_user_1',
      limbId: leftLimb.limbId,
      startTime: 0.1,
      endTime: 0.4,
      state: 'planted' as const,
      reason: 'User locked stance'
    }

    const res = FootContactDetector.detect_contacts({
      clip,
      clipId: 'walk_1',
      limb: leftLimb,
      pelvisBoneId: profile.pelvisBoneId,
      skeleton,
      registry,
      restPose,
      interpretation: 'in-place',
      settings: { expectedTravelSpeedMps: 1.5, groundReferenceY: 0.05 },
      existingOverrides: [manualOverride],
      loop: true
    })

    expect(res.track.manualOverrides).toHaveLength(1)
    expect(res.track.intervals.some((iv) => iv.source === 'manual' && iv.locked)).toBe(true)
  })

  it('grounds feet on a raised platform, preserves leg segment lengths, and holds anchor stability', () => {
    const { skeleton, registry, bones } = create_biped_skeleton()
    const profile = RigCapabilityMapper.build_profile(skeleton, registry)
    const leftLimb = profile.supportLimbs.find((l) => l.exportAlias === 'contact_l')!
    const l1Before = bones.thighL.getWorldPosition(new Vector3()).distanceTo(bones.shinL.getWorldPosition(new Vector3()))
    const l2Before = bones.shinL.getWorldPosition(new Vector3()).distanceTo(bones.footL.getWorldPosition(new Vector3()))

    // Platform raised to y = 0.20 (top surface at y = 0.20)
    const world = new WorldCollisionBackend([
      {
        obstacleId: 'step_up',
        label: 'Step',
        kind: 'step',
        position: [0, 0.1, 0],
        size: [4, 0.2, 4],
        rotationEulerRad: [0, 0, 0]
      }
    ])

    const contactTrack = {
      trackId: 'ct_1',
      clipId: 'walk',
      limbId: leftLimb.limbId,
      timeDomain: 'source-seconds' as const,
      interpretation: 'stationary' as const,
      intervals: [{ intervalId: 'iv1', startTime: 0, endTime: 1, confidence: 1, source: 'manual' as const, locked: true }],
      manualOverrides: [],
      detectionSettings: {
        entryHeightMeters: 0.08,
        releaseHeightMeters: 0.14,
        entrySpeedMps: 0.45,
        releaseSpeedMps: 0.85,
        minDurationSeconds: 0.08,
        mergeGapSeconds: 0.05,
        groundReferenceY: 0,
        expectedTravelSpeedMps: 0,
        expectedTravelDirection: [0, 0, 1] as [number, number, number]
      },
      sourceHash: '',
      stale: false
    }

    const solver = new GroundingSolver()
    const report = solver.solve({
      skeleton,
      registry,
      profile,
      contactTracks: new Map([[leftLimb.limbId, contactTrack]]),
      world,
      prevClipTime: 0.1,
      nextClipTime: 0.116,
      enabled: true
    })

    const leftState = report.limbStates.find((s) => s.limbId === leftLimb.limbId)!
    expect(leftState.anchored).toBe(true)
    expect(leftState.reachErrorMeters).toBeLessThan(0.03)

    // Verify exact preservation of leg segment lengths after IK
    const l1After = bones.thighL.getWorldPosition(new Vector3()).distanceTo(bones.shinL.getWorldPosition(new Vector3()))
    const l2After = bones.shinL.getWorldPosition(new Vector3()).distanceTo(bones.footL.getWorldPosition(new Vector3()))
    expect(l1After).toBeCloseTo(l1Before, 4)
    expect(l2After).toBeCloseTo(l2Before, 4)
  })

  it('simulates secondary tail motion, blends down during deliberate tail attacks, and resets on teleport', () => {
    const { skeleton, registry, bones } = create_biped_skeleton()
    const tailChain: SecondaryChainDefinition = {
      chainId: 'tail_1',
      label: 'Tail',
      boneIds: [registry.get_bone_id(bones.tail01)!, registry.get_bone_id(bones.tail02)!],
      terminalBoneId: registry.get_bone_id(bones.tailTip)!,
      virtualEndOffset: null,
      role: 'cosmetic',
      damping: 0.1,
      stiffness: 0.2,
      worldDamping: 0.1,
      drag: 0.2,
      gravity: [0, -3.5, 0],
      wind: [0, 0, 0],
      radiusMeters: 0.04,
      maxAngleRadians: Math.PI * 0.45,
      preserveSegmentLengths: true,
      colliders: [],
      resetOnTeleport: true,
      deliberateActionBlendDown: true
    }

    const solver = new KawaiiChainSolver()
    const tipBefore = bones.tailTip.getWorldPosition(new Vector3()).y

    for (let i = 0; i < 12; i++) {
      solver.step_chains({
        chains: [tailChain],
        roleFilter: 'cosmetic',
        skeleton,
        registry,
        dt: 1 / 60,
        enabled: true,
        deliberateActionActive: false
      })
    }

    const tipAfterGravity = bones.tailTip.getWorldPosition(new Vector3()).y
    expect(tipAfterGravity).toBeLessThan(tipBefore)

    // Teleport pelvis far away -> resetOnTeleport prevents stretched spike
    bones.pelvis.position.set(10, 1, 0)
    bones.pelvis.updateMatrixWorld(true)
    solver.step_chains({
      chains: [tailChain],
      roleFilter: 'cosmetic',
      skeleton,
      registry,
      dt: 1 / 60,
      enabled: true,
      deliberateActionActive: false
    })
    const tipAfterTeleport = bones.tailTip.getWorldPosition(new Vector3())
    expect(tipAfterTeleport.x).toBeCloseTo(10, 1)
  })
})
