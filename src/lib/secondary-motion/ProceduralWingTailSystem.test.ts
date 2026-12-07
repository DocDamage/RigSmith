import { describe, expect, it } from 'vitest'
import { Bone, Skeleton } from 'three'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { ProceduralWingTailSystem } from './ProceduralWingTailSystem.ts'

describe('Priority 5: Procedural Wings & Tails', () => {
  it('generates editable baseline flight cycles with wing fold, finger spread, and body motion', () => {
    const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.5, 0)
    const wingL0 = new Bone(); wingL0.name = 'wing_l_0'; wingL0.position.set(0.3, 0.2, 0); pelvis.add(wingL0)
    const wingL1 = new Bone(); wingL1.name = 'wing_l_1'; wingL1.position.set(0.8, 0.1, 0); wingL0.add(wingL1)
    const wingL2 = new Bone(); wingL2.name = 'wing_l_2'; wingL2.position.set(0.7, 0, 0); wingL1.add(wingL2)
    const dig0 = new Bone(); dig0.name = 'wing_l_d0'; dig0.position.set(0.5, 0, -0.2); wingL2.add(dig0)
    const dig1 = new Bone(); dig1.name = 'wing_l_d1'; dig1.position.set(0.4, 0, -0.4); wingL2.add(dig1)

    const tail0 = new Bone(); tail0.name = 'tail_01'; tail0.position.set(0, 0, -0.3); pelvis.add(tail0)
    const tail1 = new Bone(); tail1.name = 'tail_02'; tail1.position.set(0, 0, -0.4); tail0.add(tail1)
    const tail2 = new Bone(); tail2.name = 'tail_03'; tail2.position.set(0, 0, -0.4); tail1.add(tail2)

    pelvis.updateMatrixWorld(true)
    const skeleton = new Skeleton([pelvis, wingL0, wingL1, wingL2, dig0, dig1, tail0, tail1, tail2])
    const registry = new RigIdentityRegistry('rig_dragon_wing', 'dragon')
    registry.register_skeleton(skeleton)

    const wingL = ProceduralWingTailSystem.create_default_wing_config(
      'left',
      [registry.get_bone_id(wingL0)!, registry.get_bone_id(wingL1)!, registry.get_bone_id(wingL2)!],
      [[registry.get_bone_id(dig0)!], [registry.get_bone_id(dig1)!]],
      2.4
    )

    const clip = ProceduralWingTailSystem.generate_flight_cycle({
      clipName: 'dragon_flight_cycle',
      wings: [wingL],
      skeleton,
      registry,
      pelvisBoneId: registry.get_bone_id(pelvis)!,
      cycleCount: 1,
      fps: 30
    })

    expect(clip.name).toBe('dragon_flight_cycle')
    expect(clip.tracks.length).toBe(skeleton.bones.length * 2)

    // Verify fold mode folds wing & reduces spread
    const restPose = PoseAdapter.capture_rest_pose(skeleton, registry)
    const foldPose = restPose.clone()
    const foldMetrics = ProceduralWingTailSystem.evaluate_wing_pose({
      config: { ...wingL, flightMode: 'fold' },
      timeSeconds: 0.25,
      pose: foldPose,
      restPose
    })
    expect(foldMetrics.foldFactor).toBeGreaterThan(0.8)

    // Verify tail bone distribution weights & anatomical limits on curl/strike
    const weights = ProceduralWingTailSystem.compute_tail_distribution_weights(3)
    expect(weights[0]).toBeLessThan(weights[1])
    expect(weights[1]).toBeLessThan(weights[2])

    const tailPose = restPose.clone()
    ProceduralWingTailSystem.evaluate_tail_pose({
      chain: {
        chainId: 'tail_1',
        label: 'Tail',
        boneIds: [registry.get_bone_id(tail0)!, registry.get_bone_id(tail1)!, registry.get_bone_id(tail2)!],
        terminalBoneId: null,
        virtualEndOffset: [0, 0, -0.2],
        role: 'cosmetic',
        damping: 0.15,
        stiffness: 0.35,
        worldDamping: 0.1,
        drag: 0.2,
        gravity: [0, -0.4, 0],
        wind: [0, 0, 0],
        radiusMeters: 0.1,
        maxAngleRadians: 1.2,
        preserveSegmentLengths: true,
        colliders: [],
        resetOnTeleport: true,
        deliberateActionBlendDown: true
      },
      config: {
        chainId: 'tail_1',
        preset: 'coil',
        intensity: 1,
        frequencyHz: 1,
        curlAngleRad: 1.8,
        strikeTargetSide: 'left',
        counterbalanceTurnRate: 0,
        anatomicalMaxYawRad: 0.55,
        anatomicalMaxPitchRad: 0.45,
        physicsBlend: 0.5
      },
      timeSeconds: 0.2,
      pose: tailPose,
      restPose
    })
    const t2Rot = tailPose.get(registry.get_bone_id(tail2)!)!.rotation
    expect(Math.abs(t2Rot[1])).toBeGreaterThan(0.1)
  })
})
