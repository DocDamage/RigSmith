import { type AnimationClip, type KeyframeTrack, type Object3D, PropertyBinding, Quaternion } from 'three'
import { KeyframeReduction } from './DownloadSettings.ts'

/**
 * Cleans animation clips right before they are handed to an exporter.
 *
 * The animation library is authored against the full skeleton, but the user can delete
 * joints (fingers, tail, ...) before exporting. Tracks that target a deleted joint have
 * nothing to bind to, so they are stripped here instead of relying on every exporter to
 * quietly skip them.
 *
 * Keyframe times also need to be strictly increasing. Times are parsed as float64 but
 * KeyframeTrack stores them as float32, so two times that were distinct in the source
 * file can collapse into the same float32 value. glTF validators reject that with
 * ACCESSOR_ANIMATION_INPUT_NON_INCREASING, so duplicated times are dropped here.
 */
export class ExportAnimationCleanupService {
  /**
   * Cleans the clips in place: removes tracks that do not resolve to a node inside the
   * export hierarchy, optionally resamples to a target FPS and applies keyframe reduction,
   * and drops non-increasing float32 keyframe times.
   */
  public static clean_clips_for_export (
    animation_clips: AnimationClip[],
    export_roots: Object3D[],
    options?: { fps?: number, keyframe_reduction?: KeyframeReduction }
  ): void {
    animation_clips.forEach((animation_clip) => {
      animation_clip.tracks = animation_clip.tracks.filter((track) => {
        const is_bound = this.track_binds_to_export_hierarchy(track, export_roots)

        if (!is_bound) {
          console.log(`Export cleanup: removing animation track "${track.name}" because its joint is not part of the exported skeleton`)
        }

        return is_bound
      })

      animation_clip.tracks.forEach((track) => { this.remove_non_increasing_keyframes(track) })

      if (options?.fps !== undefined && options.fps > 0) {
        this.resample_clip_to_fps(animation_clip, options.fps)
      }

      if (options?.keyframe_reduction !== undefined && options.keyframe_reduction !== KeyframeReduction.None) {
        this.reduce_clip_keyframes(animation_clip, options.keyframe_reduction)
      }

      animation_clip.tracks.forEach((track) => { this.remove_non_increasing_keyframes(track) })
    })
  }

  /**
   * Resamples every track in the clip to a uniform frame rate (e.g., 24, 30, 60 FPS).
   */
  public static resample_clip_to_fps (clip: AnimationClip, fps: number): void {
    if (fps <= 0 || clip.duration <= 0) {
      return
    }

    const step = 1 / fps
    const sample_times: number[] = []
    const approx_frames = Math.floor(clip.duration * fps + 1e-6)
    for (let i = 0; i <= approx_frames; i++) {
      sample_times.push(Math.min(clip.duration, i * step))
    }

    const last_time = sample_times[sample_times.length - 1]
    if (clip.duration - last_time > 1e-4) {
      sample_times.push(clip.duration)
    }

    if (sample_times.length < 2) {
      return
    }

    clip.tracks.forEach((track) => {
      if (track.times.length < 2) {
        return
      }

      const value_size = track.getValueSize()
      const is_quaternion = track.ValueTypeName === 'quaternion' && value_size === 4
      const new_times = new Float32Array(sample_times.length)
      const new_values = new Float32Array(sample_times.length * value_size)

      for (let s = 0; s < sample_times.length; s++) {
        const t = sample_times[s]
        new_times[s] = t
        this.sample_track_at_time(track, t, is_quaternion, new_values, s * value_size)
      }

      track.times = new_times
      track.values = new_values
    })
  }

  /**
   * Reduces redundant keyframes on every track while preserving endpoints.
   */
  public static reduce_clip_keyframes (clip: AnimationClip, mode: KeyframeReduction): void {
    if (mode === KeyframeReduction.None) {
      return
    }

    clip.tracks.forEach((track) => {
      const n = track.times.length
      if (n <= 2) {
        return
      }

      const value_size = track.getValueSize()
      const is_quaternion = track.ValueTypeName === 'quaternion' && value_size === 4
      const kept_indices: number[] = [0]

      if (mode === KeyframeReduction.Uniform) {
        for (let i = 2; i < n - 1; i += 2) {
          kept_indices.push(i)
        }
        kept_indices.push(n - 1)
      } else {
        // KeyframeReduction.Keyframes: keep keys whose deviation from linear/slerp interpolation
        // between the last kept key and the next key exceeds threshold.
        const vector_tolerance = 0.002
        const quat_dot_tolerance = 0.99992 // ~0.72 deg

        let anchor = 0
        for (let i = 1; i < n - 1; i++) {
          const t0 = track.times[anchor]
          const t1 = track.times[i + 1]
          const span = t1 - t0
          const alpha = span > 1e-6 ? (track.times[i] - t0) / span : 0

          let exceeds_tolerance = false
          if (is_quaternion) {
            const q0 = new Quaternion(
              track.values[anchor * 4],
              track.values[anchor * 4 + 1],
              track.values[anchor * 4 + 2],
              track.values[anchor * 4 + 3]
            )
            const q1 = new Quaternion(
              track.values[(i + 1) * 4],
              track.values[(i + 1) * 4 + 1],
              track.values[(i + 1) * 4 + 2],
              track.values[(i + 1) * 4 + 3]
            )
            const interp = new Quaternion().slerpQuaternions(q0, q1, alpha)
            const actual = new Quaternion(
              track.values[i * 4],
              track.values[i * 4 + 1],
              track.values[i * 4 + 2],
              track.values[i * 4 + 3]
            )
            if (Math.abs(interp.dot(actual)) < quat_dot_tolerance) {
              exceeds_tolerance = true
            }
          } else {
            for (let c = 0; c < value_size; c++) {
              const v0 = track.values[anchor * value_size + c]
              const v1 = track.values[(i + 1) * value_size + c]
              const interp = v0 + (v1 - v0) * alpha
              const actual = track.values[i * value_size + c]
              if (Math.abs(interp - actual) > vector_tolerance) {
                exceeds_tolerance = true
                break
              }
            }
          }

          if (exceeds_tolerance) {
            kept_indices.push(i)
            anchor = i
          }
        }
        kept_indices.push(n - 1)
      }

      if (kept_indices.length === n) {
        return
      }

      const reduced_times = new Float32Array(kept_indices.length)
      const reduced_values = new Float32Array(kept_indices.length * value_size)
      kept_indices.forEach((src_idx, dst_idx) => {
        reduced_times[dst_idx] = track.times[src_idx]
        for (let c = 0; c < value_size; c++) {
          reduced_values[dst_idx * value_size + c] = track.values[src_idx * value_size + c]
        }
      })

      track.times = reduced_times
      track.values = reduced_values
    })
  }

  private static sample_track_at_time (
    track: KeyframeTrack,
    t: number,
    is_quaternion: boolean,
    out: Float32Array,
    out_offset: number
  ): void {
    const times = track.times
    const values = track.values
    const value_size = track.getValueSize()
    const last = times.length - 1

    if (t <= times[0]) {
      for (let c = 0; c < value_size; c++) {
        out[out_offset + c] = values[c]
      }
      return
    }

    if (t >= times[last]) {
      for (let c = 0; c < value_size; c++) {
        out[out_offset + c] = values[last * value_size + c]
      }
      return
    }

    // Binary search for bracketing interval
    let low = 0
    let high = last
    while (low + 1 < high) {
      const mid = (low + high) >> 1
      if (times[mid] <= t) {
        low = mid
      } else {
        high = mid
      }
    }

    const t0 = times[low]
    const t1 = times[high]
    const span = t1 - t0
    const alpha = span > 1e-7 ? (t - t0) / span : 0

    if (is_quaternion) {
      const q0 = new Quaternion(values[low * 4], values[low * 4 + 1], values[low * 4 + 2], values[low * 4 + 3])
      const q1 = new Quaternion(values[high * 4], values[high * 4 + 1], values[high * 4 + 2], values[high * 4 + 3])
      const q = new Quaternion().slerpQuaternions(q0, q1, alpha)
      out[out_offset] = q.x
      out[out_offset + 1] = q.y
      out[out_offset + 2] = q.z
      out[out_offset + 3] = q.w
    } else {
      for (let c = 0; c < value_size; c++) {
        const v0 = values[low * value_size + c]
        const v1 = values[high * value_size + c]
        out[out_offset + c] = v0 + (v1 - v0) * alpha
      }
    }
  }

  private static track_binds_to_export_hierarchy (track: KeyframeTrack, export_roots: Object3D[]): boolean {
    const node_name: string | undefined = PropertyBinding.parseTrackName(track.name).nodeName

    return export_roots.some((export_root) => {
      return PropertyBinding.findNode(export_root, node_name) !== null
    })
  }

  private static remove_non_increasing_keyframes (track: KeyframeTrack): void {
    const times = track.times
    const value_size = track.getValueSize()
    const kept_indices: number[] = []

    for (let i = 0; i < times.length; i++) {
      if (kept_indices.length === 0 || times[i] > times[kept_indices[kept_indices.length - 1]]) {
        kept_indices.push(i)
      }
    }

    if (kept_indices.length === times.length) {
      return // already strictly increasing
    }

    const cleaned_times = new Float32Array(kept_indices.length)
    const cleaned_values = new Float32Array(kept_indices.length * value_size)

    kept_indices.forEach((source_index, kept_index) => {
      cleaned_times[kept_index] = times[source_index]

      for (let component = 0; component < value_size; component++) {
        cleaned_values[kept_index * value_size + component] = track.values[source_index * value_size + component]
      }
    })

    track.times = cleaned_times
    track.values = cleaned_values
  }
}
