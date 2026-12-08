import { type SkinnedMesh } from 'three'
import { type SkeletonType } from '../../../enums/SkeletonType'
import { type SoleSamples } from '../FootGrounding'

export interface AnimationImportContext {
  skinned_meshes_to_animate: SkinnedMesh[]
  skeleton_scale: number
  skeleton_type: SkeletonType
  soles?: SoleSamples
}
