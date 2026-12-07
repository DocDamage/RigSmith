import { describe, it, expect } from 'vitest'
import { AnimationClip, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack } from 'three'
import { AnimationUtility } from './AnimationUtility'

describe('AnimationUtility.trim_clip', () => {
  it('trims vector and quaternion tracks to [start, end] and shifts times to start at 0', () => {
    const q0 = new Quaternion()
    const q1 = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2)
    const clip = new AnimationClip('walk', 2.0, [
      new VectorKeyframeTrack('pelvis.position', [0, 2.0], [0, 0, 0, 20, 0, 0]),
      new QuaternionKeyframeTrack('spine.quaternion', [0, 2.0], [
        q0.x, q0.y, q0.z, q0.w,
        q1.x, q1.y, q1.z, q1.w
      ])
    ])

    const trimmed = AnimationUtility.trim_clip(clip, 0.5, 1.5)
    expect(trimmed.duration).toBeCloseTo(1.0, 5)

    const pos = trimmed.tracks[0]
    expect(pos.times[0]).toBeCloseTo(0, 5)
    expect(pos.times[pos.times.length - 1]).toBeCloseTo(1.0, 5)
    // At t=0.5s (quarter of 2s), X=5; at t=1.5s (3/4 of 2s), X=15
    expect(pos.values[0]).toBeCloseTo(5, 4)
    expect(pos.values[3]).toBeCloseTo(15, 4)

    const rot = trimmed.tracks[1]
    const q_start = new Quaternion(rot.values[0], rot.values[1], rot.values[2], rot.values[3])
    const expected_start = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 8)
    expect(Math.abs(q_start.dot(expected_start))).toBeGreaterThan(0.999)
  })
})
