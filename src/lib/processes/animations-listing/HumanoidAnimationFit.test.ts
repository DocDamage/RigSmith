import { AnimationClip, Bone, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack } from 'three'
import { describe, expect, it } from 'vitest'
import { HumanoidAnimationFit } from './HumanoidAnimationFit.ts'

function make_rig (height: number, toe_depth: number): { root: Bone, pelvis: Bone, foot: Bone } {
  const root = new Bone()
  root.name = 'root'
  const pelvis = new Bone()
  pelvis.name = 'pelvis'
  pelvis.position.y = height
  root.add(pelvis)
  const foot = new Bone()
  foot.name = 'foot_l'
  foot.position.set(0, 0.1 - height, toe_depth)
  pelvis.add(foot)
  return { root, pelvis, foot }
}

describe('HumanoidAnimationFit', () => {
  it('maps a library rest key onto the fitted pose and moves the pelvis relative to that pose', () => {
    const source = make_rig(1, 0.2)
    const target = make_rig(1.5, 0.5)
    target.pelvis.rotateX(0.4)
    target.foot.rotateZ(-0.3)
    const original = new AnimationClip('Rise', 1, [
      new VectorKeyframeTrack('pelvis.position', [0, 1], [0, 1, 0, 0, 1.2, 0]),
      new QuaternionKeyframeTrack('pelvis.quaternion', [0], source.pelvis.quaternion.toArray()),
      new QuaternionKeyframeTrack('foot_l.quaternion', [0], source.foot.quaternion.toArray())
    ])
    const fitted = original.clone()
    new HumanoidAnimationFit([target.root, target.pelvis, target.foot])
      .apply(fitted, new HumanoidAnimationFit([source.root, source.pelvis, source.foot]), original)

    expect(fitted.tracks[0].values[1]).toBeCloseTo(1.5)
    expect(fitted.tracks[0].values[4]).toBeCloseTo(1.8)
    expect(new Quaternion().fromArray(fitted.tracks[1].values).angleTo(target.pelvis.quaternion)).toBeLessThan(0.001)
    expect(new Quaternion().fromArray(fitted.tracks[2].values).angleTo(target.foot.quaternion)).toBeLessThan(0.001)
    expect(original.tracks[0].values[1]).toBe(1)
  })

  it('lifts an in-place clip when fitting it to longer feet introduces floor penetration', () => {
    const source = make_rig(1, 0.2)
    const target = make_rig(1.5, 0.5)
    const source_pose = new HumanoidAnimationFit([source.root, source.pelvis, source.foot])
    const fitted_pose = new HumanoidAnimationFit([target.root, target.pelvis, target.foot])
    const lean = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 6)
    const original = new AnimationClip('Lean', 1, [
      new VectorKeyframeTrack('pelvis.position', [0, 1], [0, 1, 0, 0, 1, 0]),
      new QuaternionKeyframeTrack('pelvis.quaternion', [0, 1], [...lean.toArray(), ...lean.toArray()])
    ])
    const fitted = original.clone()
    fitted_pose.apply(fitted, source_pose, original)
    const required_height = 1.5 * Math.cos(Math.PI / 6) + 0.5 * Math.sin(Math.PI / 6)
    expect(fitted.tracks[0].values[1]).toBeCloseTo(required_height, 5)
    expect(fitted.tracks[0].values[4]).toBeCloseTo(required_height, 5)

    const root_motion = new VectorKeyframeTrack('root.position', [0, 1], [0, 0, 0, 0, 0.2, 1])
    const moving = new AnimationClip('LeanRM', 1, [...original.clone().tracks, root_motion])
    fitted_pose.apply(moving, source_pose, moving.clone())
    expect(moving.tracks[0].values[1]).toBeCloseTo(1.5)
    expect(root_motion.values[1]).toBeCloseTo(required_height - 1.5)
    expect(root_motion.values[4] - root_motion.values[1]).toBeCloseTo(0.3)
    expect(root_motion.values[5]).toBeCloseTo(1.5)
  })

  it('lowers a floating fit while keeping a deliberately airborne key above the floor', () => {
    const source = make_rig(1, 0.267949)
    const target = make_rig(1.5, 0.2)
    const lean = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 6)
    const original = new AnimationClip('Lean and leap', 1, [
      new VectorKeyframeTrack('pelvis.position', [0, 1], [0, 1, 0, 0, 1.4, 0]),
      new QuaternionKeyframeTrack('pelvis.quaternion', [0], lean.toArray())
    ])
    const baked = original.clone()
    new HumanoidAnimationFit([target.root, target.pelvis, target.foot])
      .apply(baked, new HumanoidAnimationFit([source.root, source.pelvis, source.foot]), original)
    expect(baked.tracks[0].values[1]).toBeCloseTo(1.5 * Math.cos(Math.PI / 6) + 0.1)
    expect(baked.tracks[0].values[4] - baked.tracks[0].values[1]).toBeCloseTo(0.6)
  })
})
