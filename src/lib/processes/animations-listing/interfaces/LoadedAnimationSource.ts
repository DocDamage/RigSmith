import { type AnimationClip, type Object3D } from 'three'

export interface LoadedAnimationSource {
  animations: AnimationClip[]
  clip_paths?: ReadonlyMap<string, string>
  // scene the animations came with. Holds the rig they were authored on
  scene: Object3D
}
