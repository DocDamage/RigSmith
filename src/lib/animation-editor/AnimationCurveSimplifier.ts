import { type AnimationClip, InterpolateLinear, type KeyframeTrack, Quaternion, Vector3 } from 'three'

export interface SimplificationTolerance {
  positionMeters: number
  rotationDegrees: number
}

/** Reduces transform tracks against the original samples, measuring error in local joint space. */
export function simplify_animation_curves (source: AnimationClip, tolerance: SimplificationTolerance) {
  const clip = source.clone()
  clip.name = `${source.name} (simplified)`
  let originalKeys = 0
  let simplifiedKeys = 0
  let changedTracks = 0
  for (const track of clip.tracks) {
    originalKeys += track.times.length
    if (simplify_track(track, tolerance)) changedTracks++
    simplifiedKeys += track.times.length
  }
  return { clip, originalKeys, simplifiedKeys, changedTracks }
}

function simplify_track (track: KeyframeTrack, tolerance: SimplificationTolerance): boolean {
  const size = track.getValueSize()
  const rotation = track.ValueTypeName === 'quaternion' && size === 4
  const position = track.name.endsWith('.position') && size === 3
  const { times, values } = track
  const end = times.length - 1
  if ((!rotation && !position) || end < 2 || track.getInterpolation() !== InterpolateLinear) return false
  const limit = rotation ? tolerance.rotationDegrees * Math.PI / 180 : tolerance.positionMeters
  if (!Number.isFinite(limit) || limit <= 0) return false

  const keep = new Uint8Array(times.length)
  keep[0] = keep[end] = 1
  const ranges: Array<[number, number]> = [[0, end]]
  const a = new Vector3()
  const b = new Vector3()
  const point = new Vector3()
  const actual = new Vector3()
  const qa = new Quaternion()
  const qb = new Quaternion()
  const sample = new Quaternion()
  const predicted = new Quaternion()
  while (ranges.length > 0) {
    const [first, last] = ranges.pop()!
    const duration = times[last] - times[first]
    if (!(duration > 0)) return false
    if (rotation) {
      qa.fromArray(values, first * size).normalize()
      qb.fromArray(values, last * size).normalize()
    } else {
      a.fromArray(values, first * size)
      b.fromArray(values, last * size)
    }
    let largest = limit
    let split = -1
    for (let i = first + 1; i < last; i++) {
      const alpha = (times[i] - times[first]) / duration
      const offset = i * size
      const error = rotation
        ? predicted.slerpQuaternions(qa, qb, alpha).angleTo(sample.fromArray(values, offset).normalize())
        : point.lerpVectors(a, b, alpha).distanceTo(actual.fromArray(values, offset))
      if (!Number.isFinite(error)) return false
      if (error > largest) {
        largest = error
        split = i
      }
    }
    if (split >= 0) {
      keep[split] = 1
      if (split - first > 1) ranges.push([first, split])
      if (last - split > 1) ranges.push([split, last])
    }
  }

  const count = keep.reduce((sum, value) => sum + value, 0)
  if (count === times.length) return false
  const nextTimes = new Float32Array(count)
  const nextValues = new Float32Array(count * size)
  for (let source = 0, target = 0; source < times.length; source++) {
    if (keep[source] === 0) continue
    nextTimes[target] = times[source]
    nextValues.set(values.subarray(source * size, (source + 1) * size), target * size)
    target++
  }
  track.times = nextTimes
  track.values = nextValues
  return true
}
