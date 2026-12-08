import { AnimationClip, InterpolateDiscrete, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack } from 'three'
import { describe, expect, it } from 'vitest'
import { simplify_animation_curves } from './AnimationCurveSimplifier.ts'

describe('animation curve simplification', () => {
  it('preserves endpoints, authored peaks, and discrete keys without mutating the source', () => {
    const times = [0, 0.125, 0.5, 0.75, 1]
    const position = new VectorKeyframeTrack('hip.position', times, [
      0, 0, 0, 0.125, 0, 0, 0.5, 0, 0, 0.75, 0.1, 0, 1, 0, 0
    ])
    const discrete = new VectorKeyframeTrack('hand.position', times, position.values, InterpolateDiscrete)
    const clip = new AnimationClip('Walk', 1, [position, discrete])
    const { clip: result, changedTracks, originalKeys, simplifiedKeys } = simplify_animation_curves(clip, {
      positionMeters: 0.002, rotationDegrees: 0.5
    })
    expect(changedTracks).toBe(1)
    expect(originalKeys - simplifiedKeys).toBe(1)
    expect([...result.tracks[0].times]).toEqual([0, 0.5, 0.75, 1])
    expect([...position.times]).toEqual(times)
    expect([...result.tracks[1].times]).toEqual(times)
    expect(result.duration).toBe(1)
  })

  it('keeps rotation error within the explicit tolerance at original sample times', () => {
    const axis = new Vector3(0, 1, 0)
    const rotations = [0, 0.24, 0.5, 0.76, 1].flatMap((angle) =>
      new Quaternion().setFromAxisAngle(axis, angle).toArray())
    const source = new QuaternionKeyframeTrack('hip.quaternion', [0, 0.25, 0.5, 0.75, 1], rotations)
    const clip = new AnimationClip('Turn', 1, [source])
    const { clip: result } = simplify_animation_curves(clip, { positionMeters: 0.01, rotationDegrees: 0.75 })
    expect(result.tracks[0].times.length).toBe(2)
    const keys = result.tracks[0].values
    const first = new Quaternion().fromArray(keys, 0)
    const last = new Quaternion().fromArray(keys, 4)
    source.times.forEach((time, index) => {
      const expected = new Quaternion().fromArray(source.values, index * 4).normalize()
      const actual = first.clone().slerp(last, time).normalize()
      expect(expected.angleTo(actual) * 180 / Math.PI).toBeLessThanOrEqual(0.75)
    })
  })
})
