import { AnimationClip, NumberKeyframeTrack, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack, type KeyframeTrack } from 'three'
import type { TransformedAnimationClipPair } from './interfaces/TransformedAnimationClipPair'
import { RigConfig } from '../../RigConfig'

export class AnimationUtility {
  // when we scaled the skeleton itself near the beginning, we kept track of that
  // this scaling will affect position keyframes since they expect the original skeleton scale
  // this will fix any issues with position keyframes not matching the current skeleton scale
  static apply_skeleton_scale_to_position_keyframes (animation_clips: AnimationClip[], scaleAmount: number): void {
    animation_clips.forEach((animation_clip: AnimationClip) => {
      animation_clip.tracks.forEach((track: KeyframeTrack) => {
        if (track.name.includes('.position')) {
          const values = track.values
          for (let i = 0; i < values.length; i += 3) {
            values[i] *= scaleAmount
            values[i + 1] *= scaleAmount
            values[i + 2] *= scaleAmount
          }
        }
      })
    })
  }

  // Scales the position keyframes of the rig's position tracking bone (e.g. pelvis/hips).
  // The authored keyframes assume the height of the base rig model, so taller model
  // variations need their hips raised to keep the feet from sinking below the ground.
  static apply_position_tracking_bone_scale (animation_clips: TransformedAnimationClipPair[],
    position_tracking_bone_name: string | undefined, scale_amount: number): void {
    if (position_tracking_bone_name === undefined || scale_amount === 1.0) {
      return
    }

    const track_name_to_match: string = `${position_tracking_bone_name.toLowerCase()}.position`

    animation_clips.forEach((clip_pair: TransformedAnimationClipPair) => {
      clip_pair.display_animation_clip.tracks.forEach((track: KeyframeTrack) => {
        if (!track.name.toLowerCase().includes(track_name_to_match)) {
          return
        }

        const values = track.values
        for (let i = 0; i < values.length; i++) {
          values[i] *= scale_amount
        }
      })
    })
  }

  /**
   * Locks horizontal (X and Z) translation on the root/position-tracking bone so
   * locomotion clips play in place while preserving vertical bounce.
   */
  static apply_in_place (
    animation_clips: TransformedAnimationClipPair[],
    position_tracking_bone_name: string | undefined
  ): void {
    const tracking_suffix = position_tracking_bone_name !== undefined
      ? `${position_tracking_bone_name.toLowerCase()}.position`
      : null

    animation_clips.forEach((clip_pair: TransformedAnimationClipPair) => {
      clip_pair.display_animation_clip.tracks.forEach((track: KeyframeTrack) => {
        const lower_name = track.name.toLowerCase()
        const is_root_pos = lower_name.endsWith('root.position') || lower_name === '.position'
        const is_tracking_pos = tracking_suffix !== null && lower_name.includes(tracking_suffix)
        if (!is_root_pos && !is_tracking_pos) {
          return
        }

        const values = track.values
        if (values.length < 3) {
          return
        }

        const anchor_x = values[0]
        const anchor_z = values[2]
        for (let i = 0; i < values.length; i += 3) {
          values[i] = anchor_x
          values[i + 2] = anchor_z
        }
      })
    })
  }

  static deep_clone_animation_clip (clip: AnimationClip): AnimationClip {
    const tracks = clip.tracks.map((track: KeyframeTrack) => track.clone())
    return new AnimationClip(clip.name, clip.duration, tracks)
  }

  static deep_clone_animation_clips (animation_clips: AnimationClip[]): AnimationClip[] {
    return animation_clips.map((clip: AnimationClip) => {
      return this.deep_clone_animation_clip(clip)
    })
  }

  static create_mirrored_clip (source_clip: AnimationClip): AnimationClip {
    const mirrored_clip = AnimationUtility.deep_clone_animation_clip(source_clip)
    mirrored_clip.name = `${mirrored_clip.name}_mirror`

    AnimationUtility.apply_animation_mirroring([
      {
        original_animation_clip: AnimationUtility.deep_clone_animation_clip(mirrored_clip),
        display_animation_clip: mirrored_clip,
        metadata: { source_type: 'default-library', tags: [] }
      }
    ])

    return mirrored_clip
  }

  /**
   * Trims an AnimationClip to [start_time, end_time], interpolating exact
   * boundary keyframes and shifting times so the trimmed clip starts at 0.
   */
  static trim_clip (source_clip: AnimationClip, start_time: number, end_time: number): AnimationClip {
    const duration = Math.max(source_clip.duration, 0)
    const start = Math.max(0, Math.min(start_time, duration))
    const end = Math.max(start, Math.min(end_time, duration))
    const new_duration = end - start

    if (new_duration <= 1e-5 || (start <= 1e-5 && Math.abs(end - duration) <= 1e-5)) {
      return AnimationUtility.deep_clone_animation_clip(source_clip)
    }

    const new_tracks: KeyframeTrack[] = []
    for (const track of source_clip.tracks) {
      if (track.times.length === 0) continue

      const value_size = track.getValueSize()
      const is_quat = track.ValueTypeName === 'quaternion' && value_size === 4
      const sampled_times: number[] = [0]
      const sampled_values: number[] = []

      const push_sample = (t_abs: number): void => {
        const vals = AnimationUtility.sample_track_value(track, t_abs, is_quat)
        sampled_values.push(...vals)
      }

      push_sample(start)

      for (let i = 0; i < track.times.length; i++) {
        const t = track.times[i]
        if (t > start + 1e-5 && t < end - 1e-5) {
          sampled_times.push(t - start)
          for (let c = 0; c < value_size; c++) {
            sampled_values.push(track.values[i * value_size + c])
          }
        }
      }

      sampled_times.push(new_duration)
      push_sample(end)

      const times_arr = new Float32Array(sampled_times)
      const values_arr = new Float32Array(sampled_values)

      if (is_quat) {
        new_tracks.push(new QuaternionKeyframeTrack(track.name, times_arr, values_arr))
      } else if (value_size === 1) {
        new_tracks.push(new NumberKeyframeTrack(track.name, times_arr, values_arr))
      } else {
        new_tracks.push(new VectorKeyframeTrack(track.name, times_arr, values_arr))
      }
    }

    return new AnimationClip(source_clip.name, new_duration, new_tracks)
  }

  private static sample_track_value (track: KeyframeTrack, t: number, is_quaternion: boolean): number[] {
    const times = track.times
    const values = track.values
    const value_size = track.getValueSize()
    const last = times.length - 1

    if (t <= times[0]) {
      return Array.from(values.slice(0, value_size))
    }
    if (t >= times[last]) {
      return Array.from(values.slice(last * value_size, (last + 1) * value_size))
    }

    let low = 0
    let high = last
    while (low + 1 < high) {
      const mid = (low + high) >> 1
      if (times[mid] <= t) low = mid
      else high = mid
    }

    const span = times[high] - times[low]
    const alpha = span > 1e-7 ? (t - times[low]) / span : 0

    if (is_quaternion) {
      const q0 = new Quaternion(values[low * 4], values[low * 4 + 1], values[low * 4 + 2], values[low * 4 + 3])
      const q1 = new Quaternion(values[high * 4], values[high * 4 + 1], values[high * 4 + 2], values[high * 4 + 3])
      const q = new Quaternion().slerpQuaternions(q0, q1, alpha)
      return [q.x, q.y, q.z, q.w]
    }

    const out: number[] = []
    for (let c = 0; c < value_size; c++) {
      const v0 = values[low * value_size + c]
      const v1 = values[high * value_size + c]
      out.push(v0 + (v1 - v0) * alpha)
    }
    return out
  }

  /// Removes position tracks from animation clips, keeping only rotation tracks.
  /// @param animation_clips - The animation clips to modify.
  /// @param preserve_root_position - Whether to keep the root position track.
  static clean_track_data (animation_clips: AnimationClip[], position_tracking_bone_name: string | undefined): void {
  
    animation_clips.forEach((animation_clip: AnimationClip) => {
      
      // does the animation clip name include "RM". This indicates a root motion clip and we can keep the root position track
      const preserve_root_position: boolean = animation_clip.name.toLowerCase().endsWith('rm')
      
      // remove all position nodes except root and the position tracking bone (e.g. pelvis for human)
      animation_clip.tracks = animation_clip.tracks.filter((track: KeyframeTrack) =>
        AnimationUtility.is_rotation_or_position_tracking_track(track, position_tracking_bone_name) ||
        (preserve_root_position && track.name.toLowerCase().includes('root.position')))
    })
  }

  private static is_rotation_or_position_tracking_track (track: KeyframeTrack,
    position_tracking_bone_name: string | undefined): boolean {
    return track.name.includes('quaternion') ||
      track.name.toLowerCase().includes(position_tracking_bone_name + '.position')
  }

  static apply_arm_extension_warp (animation_clips: TransformedAnimationClipPair[], percentage: number): void {
    // loop through each animation clip to update the tracks
    animation_clips.forEach((warped_clip: TransformedAnimationClipPair) => {
      warped_clip.display_animation_clip.tracks.forEach((track: KeyframeTrack) => {
        // if our name does not contain 'quaternion', we need to exit
        // since we are only modifying the quaternion tracks (e.g. L_Arm.quaternion )
        if (!track.name.includes('quaternion')) {
          return
        }

        const quaterion_track: QuaternionKeyframeTrack = track

        // if the track is an upper arm bone, then modify that
        const is_right_arm_track_match: boolean = quaterion_track.name.includes('upperarm_l')
        const is_left_arm_track_match: boolean = quaterion_track.name.includes('upperarm_r')

        if (is_right_arm_track_match || is_left_arm_track_match) {
          const new_track_values: Float32Array = quaterion_track.values.slice() // clone array

          const track_count: number = quaterion_track.times.length
          for (let i = 0; i < track_count; i++) {
            // get correct value since it is a quaternion
            const units_in_quaternions: number = 4
            const quaternion: Quaternion = new Quaternion()

            // rotate the upper arms in opposite directions to rise/lower arms
            if (is_right_arm_track_match) {
              quaternion.setFromAxisAngle(new Vector3(0, 0, -1), percentage / 100)
            }
            if (is_left_arm_track_match) {
              quaternion.setFromAxisAngle(new Vector3(0, 0, 1), percentage / 100)
            }

            // get the existing quaternion
            const existing_quaternion: Quaternion = new Quaternion(
              new_track_values[i * units_in_quaternions + 0],
              new_track_values[i * units_in_quaternions + 1],
              new_track_values[i * units_in_quaternions + 2],
              new_track_values[i * units_in_quaternions + 3]
            )

            // multiply the existing quaternion by the new quaternion
            existing_quaternion.multiply(quaternion)

            // this should change the first quaternion component of the track
            new_track_values[i * units_in_quaternions + 0] = existing_quaternion.x
            new_track_values[i * units_in_quaternions + 1] = existing_quaternion.y
            new_track_values[i * units_in_quaternions + 2] = existing_quaternion.z
            new_track_values[i * units_in_quaternions + 3] = existing_quaternion.w
          }

          track.values = new_track_values
        }
      })
    })
  }

  /**
   * Mirrors animations by swapping left and right bone tracks.
   * This swaps tracks that end with 'L' or 'R' to create mirrored animations.
   */
  static apply_animation_mirroring (animation_clips: TransformedAnimationClipPair[]): void {
    // do the swapping of the left/right tracks since we have all mirrored tracks exist now
    animation_clips.forEach((warped_clip: TransformedAnimationClipPair) => {
      const tracks = warped_clip.display_animation_clip.tracks
      const clip_name: string = warped_clip.display_animation_clip.name
      const track_swaps: Array<{ leftIndex: number, rightIndex: number, clipDetails: string }> = []

      // Find pairs of L/R tracks to swap
      for (let i = 0; i < tracks.length; i++) {
        const track = tracks[i]
        const track_name = track.name

        // Check if this is a left track that we haven't already processed
        if (track_name.toLowerCase().endsWith('_l.quaternion')) {
          // Find the corresponding right track
          const right_track_name = track_name.replace(/_l\.quaternion$/, '_r.quaternion')
          const right_track_index = tracks.findIndex(t => t.name.toLowerCase() === right_track_name)

          if (right_track_index !== -1) {
            track_swaps.push({ leftIndex: i, rightIndex: right_track_index, clipDetails: clip_name + ':' + track_name })
          }
        }
      }
 
      // Perform the swaps with quaternion mirroring
      track_swaps.forEach(({ leftIndex, rightIndex, clipDetails }) => {
        const left_track = tracks[leftIndex]
        const right_track = tracks[rightIndex]

        // Clone the times and values to avoid reference issues
        const left_values = left_track.values.slice()
        const right_values = right_track.values.slice()
        const left_times = left_track.times.slice()
        const right_times = right_track.times.slice()

        // Mirror the quaternions before swapping
        const mirrored_left_values = this.mirror_quaternion_track_values(left_values)
        const mirrored_right_values = this.mirror_quaternion_track_values(right_values)

        // Swap the mirrored track values and times
        left_track.values = mirrored_right_values
        left_track.times = right_times
        right_track.values = mirrored_left_values
        right_track.times = left_times
      })
    })

    this.apply_center_bone_mirroring(animation_clips)
    this.apply_hips_position_mirroring(animation_clips)
  }

  /**
   * Mirrors quaternion values by inverting X and W components for proper reflection.
   * This creates the mathematical mirror of the rotation.
   */
  private static mirror_quaternion_track_values (values: Float32Array): Float32Array {
    const mirrored_values = values.slice() // clone the array
    const units_in_quaternions = 4

    // Process each quaternion keyframe
    for (let i = 0; i < values.length; i += units_in_quaternions) {
      const quat = new Quaternion(
        values[i], // x
        values[i + 1], // y
        values[i + 2], // z
        values[i + 3] // w
      )

      // For mirroring left/right bone rotations, we invert X and W components
      // This creates the proper mirror reflection of the rotation
      quat.x = -quat.x
      quat.w = -quat.w

      // Write back the mirrored quaternion
      mirrored_values[i] = quat.x
      mirrored_values[i + 1] = quat.y
      mirrored_values[i + 2] = quat.z
      mirrored_values[i + 3] = quat.w
    }

    return mirrored_values
  }

  /**
   * Mirrors center bone rotations and hips position by inverting specific components.
   * This handles bones like spine, hips, neck, head that don't have L/R pairs.
   */
  private static apply_center_bone_mirroring (animation_clips: TransformedAnimationClipPair[]): void {
    animation_clips.forEach((warped_clip: TransformedAnimationClipPair) => {
      const tracks = warped_clip.display_animation_clip.tracks

      tracks.forEach((track: KeyframeTrack) => {
        const track_name_lower = track.name.toLowerCase()

        // Handle quaternion tracks for center bones
        if (track.name.includes('quaternion')) {
          const is_center_bone = track_name_lower.includes('spine') ||
                                track_name_lower.includes('hips') ||
                                track_name_lower.includes('pelvis') ||
                                track_name_lower.includes('neck') ||
                                track_name_lower.includes('head') ||
                                track_name_lower.includes('torso') ||
                                track_name_lower.includes('chest')

          if (!is_center_bone) { return } // mirror rotations for center aligned bones

          const values = track.values
          const units_in_quaternions = 4

          // Process each quaternion keyframe
          for (let i = 0; i < values.length; i += units_in_quaternions) {
            const quat = new Quaternion(
              values[i], // x
              values[i + 1], // y
              values[i + 2], // z
              values[i + 3] // w
            )

            // For mirroring, we need to invert the Y and Z components
            // This creates the mirror effect for center bone rotations
            quat.y = -quat.y
            quat.z = -quat.z

            // Write back the modified quaternion
            values[i] = quat.x
            values[i + 1] = quat.y
            values[i + 2] = quat.z
            values[i + 3] = quat.w
          }
        }
      })
    })
  }

  /**
   * Mirrors hips position tracks by inverting the X component.
   * This handles the hips bone position for locomotion and falling animations.
   */
  private static apply_hips_position_mirroring (animation_clips: TransformedAnimationClipPair[]): void {
    animation_clips.forEach((warped_clip: TransformedAnimationClipPair) => {
      const tracks = warped_clip.display_animation_clip.tracks

      tracks.forEach((track: KeyframeTrack) => {
        const track_name_lower = track.name.toLowerCase()

        // Handle position tracks specifically for hips
        if (track.name.includes('position') &&
        (track_name_lower.includes('hips') || track_name_lower.includes('pelvis'))) {
          const values = track.values
          const units_in_position = 3 // x, y, z

          // Process each position keyframe
          for (let i = 0; i < values.length; i += units_in_position) {
            // For mirroring hips position, we need to invert the X component
            // This creates the mirror effect for hips movement (left/right movement)
            // Y (up/down) and Z (forward/back) remain unchanged
            values[i] = -values[i] // invert X position
            // values[i + 1] unchanged (Y - up/down)
            // values[i + 2] unchanged (Z - forward/back)
          }
        }
      })
    })
  }
}
