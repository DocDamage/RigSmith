import { describe, it, expect } from 'vitest'
import { AnimationClip, Bone, Object3D, Quaternion, QuaternionKeyframeTrack, Vector3 } from 'three'
import { UniversalClipRetargeter } from './UniversalClipRetargeter'
import { SkeletonType } from '../../enums/SkeletonType'

function make_bone (name: string, parent?: Object3D, pos: [number, number, number] = [0, 0, 0], rot_euler_y: number = 0): Bone {
  const b = new Bone()
  b.name = name
  b.position.set(...pos)
  if (rot_euler_y !== 0) {
    b.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), rot_euler_y)
  }
  parent?.add(b)
  return b
}

describe('UniversalClipRetargeter', () => {
  it('auto-maps non-humanoid creature bones such as tail, hips, and left/right limbs', () => {
    const target_root = new Object3D()
    const t_hips = make_bone('hips', target_root)
    const t_tail1 = make_bone('tail_01', t_hips)
    const t_tail2 = make_bone('tail_02', t_tail1)
    const t_wing_l = make_bone('wing_01_l', t_hips)
    const t_wing_r = make_bone('wing_01_r', t_hips)

    const source_root = new Object3D()
    const s_pelvis = make_bone('Pelvis', source_root)
    const s_tail1 = make_bone('Tail1', s_pelvis)
    const s_tail2 = make_bone('Tail2', s_tail1)
    const s_wing_l = make_bone('Wing1_Left', s_pelvis)
    const s_wing_r = make_bone('Wing1_Right', s_pelvis)

    const { mapping } = UniversalClipRetargeter.auto_map_bones(
      [t_hips, t_tail1, t_tail2, t_wing_l, t_wing_r],
      [s_pelvis, s_tail1, s_tail2, s_wing_l, s_wing_r]
    )

    expect(mapping.get('hips')).toBe('Pelvis')
    expect(mapping.get('tail_01')).toBe('Tail1')
    expect(mapping.get('tail_02')).toBe('Tail2')
    expect(mapping.get('wing_01_l')).toBe('Wing1_Left')
    expect(mapping.get('wing_01_r')).toBe('Wing1_Right')
  })

  it('retargets creature clips via world-space rest-pose delta even with differing rest orientations', () => {
    // Source quadruped rig rotated +90 deg around Y in rest pose
    const source_scene = new Object3D()
    const s_hips = make_bone('Hips', source_scene, [0, 1, 0], Math.PI / 2)
    make_bone('Tail', s_hips, [0, 0, -0.5])
    source_scene.updateMatrixWorld(true)

    // Target quadruped rig with identity rest orientation
    const target_armature = new Object3D()
    const t_hips = make_bone('hips', target_armature, [0, 1, 0], 0)
    const t_tail = make_bone('tail_01', t_hips, [0, 0, -0.5])
    target_armature.updateMatrixWorld(true)

    // Animate source tail rotating 45 deg around world X (pitch up/down)
    // In source's +90Y parent frame, local rotation around Z produces world X rotation
    const q_rest = new Quaternion()
    const q_pitch_world = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 4)
    const s_hips_world_q = s_hips.getWorldQuaternion(new Quaternion())
    const q_local_delta = s_hips_world_q.clone().invert().multiply(q_pitch_world).multiply(s_hips_world_q)

    const clip = new AnimationClip('tail_wag', 0.5, [
      new QuaternionKeyframeTrack('Tail.quaternion', [0, 0.5], [
        q_rest.x, q_rest.y, q_rest.z, q_rest.w,
        q_local_delta.x, q_local_delta.y, q_local_delta.z, q_local_delta.w
      ])
    ])

    const mapping = new Map<string, string>([
      ['hips', 'Hips'],
      ['tail_01', 'Tail']
    ])

    const retargeted = UniversalClipRetargeter.retarget(clip, source_scene, target_armature, {
      target_skeleton_type: SkeletonType.Fox,
      bone_mapping: mapping,
      clip_name: 'Fox_Tail_Wag',
      sample_fps: 30
    })

    expect(retargeted.name).toBe('Fox_Tail_Wag')
    const tail_track = retargeted.tracks.find(t => t.name === 'tail_01.quaternion')
    expect(tail_track).toBeDefined()

    // Last keyframe on target tail (identity rest) should match ~45 deg around world X
    const vals = tail_track!.values
    const last_offset = vals.length - 4
    const final_q = new Quaternion(vals[last_offset], vals[last_offset + 1], vals[last_offset + 2], vals[last_offset + 3])
    const expected_q = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 4)
    expect(Math.abs(final_q.dot(expected_q))).toBeGreaterThan(0.995)

    // Silence unused variable lint
    expect(t_tail.name).toBe('tail_01')
  })
})
