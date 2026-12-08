import { describe, it, expect } from 'vitest'
import { Bone, Box3, Skeleton, Vector3 } from 'three'
import { MixamoMarkerRigSolver } from './MixamoMarkerRigSolver'

function make_bone (name: string, world_pos: [number, number, number], parent?: Bone): Bone {
  const bone = new Bone()
  bone.name = name
  if (parent !== undefined) {
    parent.add(bone)
    parent.updateWorldMatrix(true, true)
    const local = new Vector3(...world_pos)
    parent.worldToLocal(local)
    bone.position.copy(local)
  } else {
    bone.position.set(...world_pos)
  }
  bone.updateWorldMatrix(true, true)
  return bone
}

function build_human_test_skeleton (): Skeleton {
  const root = make_bone('root', [0, 0, 0])
  const pelvis = make_bone('pelvis', [0, 0.92, 0], root)
  const spine_01 = make_bone('spine_01', [0, 1.02, 0], pelvis)
  const spine_02 = make_bone('spine_02', [0, 1.15, 0], spine_01)
  const spine_03 = make_bone('spine_03', [0, 1.30, 0], spine_02)
  const neck_01 = make_bone('neck_01', [0, 1.46, 0], spine_03)
  const head = make_bone('head', [0, 1.58, 0], neck_01)
  const head_leaf = make_bone('head_leaf', [0, 1.72, 0], head)

  const clavicle_l = make_bone('clavicle_l', [0.06, 1.40, 0], spine_03)
  const upperarm_l = make_bone('upperarm_l', [0.18, 1.40, 0], clavicle_l)
  const lowerarm_l = make_bone('lowerarm_l', [0.43, 1.40, 0], upperarm_l)
  const hand_l = make_bone('hand_l', [0.68, 1.40, 0], lowerarm_l)
  const index_01_l = make_bone('index_01_l', [0.75, 1.40, 0.02], hand_l)
  const index_02_l = make_bone('index_02_l', [0.80, 1.40, 0.02], index_01_l)

  const clavicle_r = make_bone('clavicle_r', [-0.06, 1.40, 0], spine_03)
  const upperarm_r = make_bone('upperarm_r', [-0.18, 1.40, 0], clavicle_r)
  const lowerarm_r = make_bone('lowerarm_r', [-0.43, 1.40, 0], upperarm_r)
  const hand_r = make_bone('hand_r', [-0.68, 1.40, 0], lowerarm_r)
  const index_01_r = make_bone('index_01_r', [-0.75, 1.40, 0.02], hand_r)
  const index_02_r = make_bone('index_02_r', [-0.80, 1.40, 0.02], index_01_r)

  const thigh_l = make_bone('thigh_l', [0.09, 0.90, 0], pelvis)
  const calf_l = make_bone('calf_l', [0.09, 0.48, 0], thigh_l)
  const foot_l = make_bone('foot_l', [0.09, 0.07, 0], calf_l)
  const ball_l = make_bone('ball_l', [0.09, 0.02, 0.14], foot_l)
  const ball_leaf_l = make_bone('ball_leaf_l', [0.09, 0.02, 0.22], ball_l)

  const thigh_r = make_bone('thigh_r', [-0.09, 0.90, 0], pelvis)
  const calf_r = make_bone('calf_r', [-0.09, 0.48, 0], thigh_r)
  const foot_r = make_bone('foot_r', [-0.09, 0.07, 0], calf_r)
  const ball_r = make_bone('ball_r', [-0.09, 0.02, 0.14], foot_r)
  const ball_leaf_r = make_bone('ball_leaf_r', [-0.09, 0.02, 0.22], ball_r)

  return new Skeleton([
    root, pelvis, spine_01, spine_02, spine_03, neck_01, head, head_leaf,
    clavicle_l, upperarm_l, lowerarm_l, hand_l, index_01_l, index_02_l,
    clavicle_r, upperarm_r, lowerarm_r, hand_r, index_01_r, index_02_r,
    thigh_l, calf_l, foot_l, ball_l, ball_leaf_l,
    thigh_r, calf_r, foot_r, ball_r, ball_leaf_r
  ])
}

describe('MixamoMarkerRigSolver', () => {
  it('generates symmetric default markers inside the character bounds', () => {
    const bounds = new Box3(new Vector3(-0.8, 0, -0.2), new Vector3(0.8, 2.0, 0.2))
    const markers = MixamoMarkerRigSolver.default_markers_from_bounds(bounds)

    expect(markers.chin.y).toBeGreaterThan(markers.groin.y)
    expect(markers.elbow_l.x).toBeCloseTo(-markers.elbow_r.x, 5)
    expect(markers.wrist_l.x).toBeCloseTo(-markers.wrist_r.x, 5)
    expect(markers.knee_l.x).toBeCloseTo(-markers.knee_r.x, 5)
    expect(markers.knee_l.y).toBeLessThan(markers.groin.y)
    expect(markers.ankle_l.x).toBeCloseTo(-markers.ankle_r.x, 5)
    expect(markers.ankle_l.y).toBeLessThan(markers.knee_l.y)
    expect(bounds.containsPoint(markers.ankle_l)).toBe(true)
  })

  it('positions elbows, wrists, knees, ankles and fingers to match placed A-pose markers', () => {
    const skeleton = build_human_test_skeleton()
    const bounds = new Box3(new Vector3(-0.7, 0, -0.2), new Vector3(0.7, 2.2, 0.2))
    const markers = {
      chin: new Vector3(0, 1.82, 0.02),
      groin: new Vector3(0, 1.05, 0),
      elbow_l: new Vector3(0.38, 1.38, -0.02),
      elbow_r: new Vector3(-0.38, 1.38, -0.02),
      wrist_l: new Vector3(0.58, 1.08, 0.04),
      wrist_r: new Vector3(-0.58, 1.08, 0.04),
      knee_l: new Vector3(0.14, 0.56, 0.02),
      knee_r: new Vector3(-0.14, 0.56, 0.02),
      ankle_l: new Vector3(0.20, 0.14, -0.04),
      ankle_r: new Vector3(-0.18, 0.09, 0.08)
    }

    MixamoMarkerRigSolver.apply_markers_to_skeleton(skeleton, markers, bounds)

    const world_pos = (name: string): Vector3 => {
      const bone = skeleton.bones.find(b => b.name === name)
      expect(bone).toBeDefined()
      return new Vector3().setFromMatrixPosition(bone!.matrixWorld)
    }

    expect(world_pos('lowerarm_l').distanceTo(markers.elbow_l)).toBeLessThan(0.01)
    expect(world_pos('hand_l').distanceTo(markers.wrist_l)).toBeLessThan(0.01)
    expect(world_pos('lowerarm_r').distanceTo(markers.elbow_r)).toBeLessThan(0.01)
    expect(world_pos('hand_r').distanceTo(markers.wrist_r)).toBeLessThan(0.01)
    expect(world_pos('calf_l').distanceTo(markers.knee_l)).toBeLessThan(0.01)
    expect(world_pos('calf_r').distanceTo(markers.knee_r)).toBeLessThan(0.01)
    expect(world_pos('foot_l').distanceTo(markers.ankle_l)).toBeLessThan(1e-7)
    expect(world_pos('foot_r').distanceTo(markers.ankle_r)).toBeLessThan(1e-7)
    expect(world_pos('ball_l').x).toBeCloseTo(markers.ankle_l.x)
    expect(world_pos('ball_r').x).toBeCloseTo(markers.ankle_r.x)
    expect(world_pos('ball_l').y - world_pos('ball_r').y).toBeCloseTo(markers.ankle_l.y - markers.ankle_r.y)
    expect(world_pos('head_leaf').y).toBeGreaterThan(2.0)
    const recovered = MixamoMarkerRigSolver.landmarks_from_torso(world_pos('neck_01'), world_pos('pelvis'), bounds)
    expect(recovered.chin.distanceTo(markers.chin)).toBeLessThan(1e-7)
    expect(recovered.groin.distanceTo(markers.groin)).toBeLessThan(1e-7)

    // Finger tip should extend past the wrist along the forearm direction (down & outward for A-pose)
    const hand_l = world_pos('hand_l')
    const index_l = world_pos('index_02_l')
    expect(index_l.x).toBeGreaterThan(hand_l.x)
    expect(index_l.y).toBeLessThan(hand_l.y)
  })

  it('estimates zero arm extension for T-pose and positive spread for tight steep A-pose', () => {
    const bounds = new Box3(new Vector3(-0.7, 0, -0.2), new Vector3(0.7, 2.0, 0.2))
    const t_pose = MixamoMarkerRigSolver.default_markers_from_bounds(bounds)
    expect(MixamoMarkerRigSolver.estimate_arm_extension_offset(t_pose, bounds)).toBe(0)

    const tight_a_pose = {
      ...t_pose,
      wrist_l: new Vector3(0.32, 0.92, 0),
      wrist_r: new Vector3(-0.32, 0.92, 0)
    }
    expect(MixamoMarkerRigSolver.estimate_arm_extension_offset(tight_a_pose, bounds)).toBeGreaterThan(0)
  })
})
