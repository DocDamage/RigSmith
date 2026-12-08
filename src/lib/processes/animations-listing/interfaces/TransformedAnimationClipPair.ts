import { type AnimationClip } from 'three'
import { type HumanoidAnimationFit } from '../HumanoidAnimationFit.ts'
import { type ImportedMotionSource } from '../ImportedMotionSource.ts'

export type AnimationSourceType = 'default-library' | 'custom-import' | 'saved-native'

export interface AnimationClipMetadata {
  source_type: AnimationSourceType
  tags: string[]
  pack?: string
  saved_id?: string
  preview_frames?: string[]
}

export interface TransformedAnimationClipPair {
  /**
   * The original version of the animation clip, without any transformations
   * applied to it.
   *
   * This allows for simple non-destructive modification of the animation,
   * since we can always reset to the original.
   */
  original_animation_clip: AnimationClip
  /**
   * The warped version of the animation clip, which is what will be displayed
   * and downloaded by the user.
   */
  display_animation_clip: AnimationClip

  /**
   * Extendable metadata for this animation clip.
   */
  metadata: AnimationClipMetadata
  /** Authored rest pose of a built-in human clip, when available. */
  source_pose?: HumanoidAnimationFit
  imported_motion?: ImportedMotionSource
}
