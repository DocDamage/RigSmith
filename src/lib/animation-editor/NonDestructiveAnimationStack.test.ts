import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  VectorKeyframeTrack
} from 'three'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { NonDestructiveAnimationStack } from './NonDestructiveAnimationStack.ts'

function create_simple_character (): {
  skeleton: Skeleton
  registry: RigIdentityRegistry
  walkClip: AnimationClip
  attackClip: AnimationClip
} {
  const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1, 0)
  const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, 0, 0); pelvis.add(thighL)
  const spine = new Bone(); spine.name = 'spine_01'; spine.position.set(0, 0.3, 0); pelvis.add(spine)
  const armR = new Bone(); armR.name = 'upperarm_r'; armR.position.set(-0.2, 0.2, 0); spine.add(armR)
  pelvis.updateMatrixWorld(true)

  const skeleton = new Skeleton([pelvis, thighL, spine, armR])
  const registry = new RigIdentityRegistry('rig_anim_edit', 'human')
  registry.register_skeleton(skeleton)

  const qIdentity = [0, 0, 0, 1]
  const qLegSwing = new Quaternion().setFromAxisAngle({ x: 1, y: 0, z: 0 } as never, 0.5).toArray()
  const qArmSwing = new Quaternion().setFromAxisAngle({ x: 1, y: 0, z: 0 } as never, -1.0).toArray()

  const walkClip = new AnimationClip('walk', 1.0, [
    new QuaternionKeyframeTrack('thigh_l.quaternion', [0, 0.5, 1.0], [...qIdentity, ...qLegSwing, ...qIdentity]),
    new QuaternionKeyframeTrack('upperarm_r.quaternion', [0, 0.5, 1.0], [...qIdentity, ...qIdentity, ...qIdentity]),
    new VectorKeyframeTrack('pelvis.position', [0, 0.5, 1.0], [0, 1, 0, 0, 1.05, 0, 0, 1, 0])
  ])

  const attackClip = new AnimationClip('sword_attack', 0.8, [
    new QuaternionKeyframeTrack('upperarm_r.quaternion', [0, 0.4, 0.8], [...qIdentity, ...qArmSwing, ...qIdentity]),
    new QuaternionKeyframeTrack('thigh_l.quaternion', [0, 0.4, 0.8], [...qIdentity, ...qIdentity, ...qIdentity])
  ])

  return { skeleton, registry, walkClip, attackClip }
}

describe('Priority 2: Non-destructive Animation Editor', () => {
  it('layers an upper-body attack over a base walk via bone masks without mutating source clips', () => {
    const { skeleton, registry, walkClip, attackClip } = create_simple_character()
    const restPose = PoseAdapter.capture_rest_pose(skeleton, registry)
    const clips = new Map<string, AnimationClip>([
      ['walk', walkClip],
      ['sword_attack', attackClip]
    ])

    const stack = new NonDestructiveAnimationStack('walk')
    const upperMaskIds = NonDestructiveAnimationStack.build_region_mask_ids(skeleton, registry, 'upper-body')
    const attackLayer = stack.add_layer({
      label: 'Upper Body Sword Attack',
      kind: 'override',
      sourceClipId: 'sword_attack',
      boneMask: { mode: 'include', boneIds: upperMaskIds },
      weight: 1.0
    })

    const poseAtMid = stack.evaluate_pose_at({
      time: 0.4,
      clips,
      restPose,
      skeleton,
      registry
    })

    const thighId = registry.get_bone_id(skeleton.bones[1])!
    const armId = registry.get_bone_id(skeleton.bones[3])!

    // Lower body keeps base walk rotation; upper body arm gets sword_attack rotation
    expect(Math.abs(poseAtMid.get(thighId)!.rotation[0])).toBeGreaterThan(0.15)
    expect(poseAtMid.get(armId)!.rotation[0]).toBeLessThan(-0.35)

    // Disabling layer non-destructively reverts arm to base walk without altering source clips
    stack.set_layer_enabled(attackLayer.layerId, false)
    const revertedPose = stack.evaluate_pose_at({ time: 0.4, clips, restPose, skeleton, registry })
    expect(Math.abs(revertedPose.get(armId)!.rotation[0])).toBeLessThan(1e-4)

    // Undo re-enables layer
    expect(stack.undo()).toBe(true)
    const afterUndo = stack.evaluate_pose_at({ time: 0.4, clips, restPose, skeleton, registry })
    expect(afterUndo.get(armId)!.rotation[0]).toBeLessThan(-0.35)

    // Bake combined result without altering original walkClip
    const origWalkTrackCount = walkClip.tracks.length
    const baked = stack.bake_to_clip({ outputName: 'walk_slash_baked', fps: 30, clips, restPose, skeleton, registry })
    expect(baked.duration).toBeGreaterThan(0.5)
    expect(baked.tracks.length).toBe(skeleton.bones.length * 2)
    expect(walkClip.tracks.length).toBe(origWalkTrackCount)
  })

  it('supports keyframe curve edits, trim/retime, pose copy/paste, and full undo/redo', () => {
    const { skeleton, registry, walkClip } = create_simple_character()
    const restPose = PoseAdapter.capture_rest_pose(skeleton, registry)
    const clips = new Map([['walk', walkClip]])
    const stack = new NonDestructiveAnimationStack('walk')

    const editLayer = stack.add_layer({ label: 'Keyframe Polish', kind: 'keyframe-edit', weight: 1 })
    const pelvisId = registry.get_bone_id(skeleton.bones[0])!
    const kf = stack.set_keyframe(editLayer.layerId, {
      boneId: pelvisId,
      property: 'position',
      time: 0.25,
      value: [0, 1.4, 0],
      interpolation: 'bezier',
      outTangent: [0, 0.2, 0]
    })
    stack.set_keyframe(editLayer.layerId, {
      boneId: pelvisId,
      property: 'position',
      time: 0.75,
      value: [0, 1.0, 0],
      interpolation: 'bezier'
    })

    const poseAt25 = stack.evaluate_pose_at({ time: 0.25, clips, restPose, skeleton, registry })
    expect(poseAt25.get(pelvisId)!.position[1]).toBeCloseTo(1.4, 3)

    // Verify trim/retime duration on base clip before adding later keyframe
    stack.set_layer_timing('layer_base', { trimStart: 0.1, trimEnd: 0.9, timeScale: 1.5, loopMode: 'pingpong' })
    stack.set_layer_enabled(editLayer.layerId, false)
    expect(stack.compute_effective_duration(clips)).toBeCloseTo(0.8 / 1.5, 2)
    stack.set_layer_enabled(editLayer.layerId, true)

    // Copy & paste pose at t=0.9
    const copied = stack.copy_pose(poseAt25, 0.25)
    const pastedCount = stack.paste_pose(editLayer.layerId, 0.9, copied)
    expect(pastedCount).toBe(skeleton.bones.length)

    // Move keyframe
    expect(stack.move_keyframe(editLayer.layerId, kf.keyId, 0.3)).toBe(true)

    expect(stack.undo()).toBe(true)
    expect(stack.redo()).toBe(true)
  })
})
