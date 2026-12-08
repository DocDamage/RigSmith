import { MathUtils, Vector3, type Bone, type BufferGeometry } from 'three'

import { Utility } from '../Utilities.js'
import { SkeletonType } from '../enums/SkeletonType.js'

interface HipBlend {
  left: number
  right: number
  spine: number
  upper_thigh_y: number
  lower_thigh_y: number
  lower_spine_y: number
  upper_spine_y: number
  side_blend: number
}

/**
 * Handles the core bone-to-vertex weight calculation logic.
 * Determines which bone each vertex is closest to using midpoint-to-child distances,
 * with special handling for hip/pelvis regions.
 */
export class WeightCalculator {
  private readonly bones: Bone[]
  private readonly geometry: BufferGeometry
  private readonly skeleton_type: SkeletonType | null

  private cached_median_child_bone_positions: Vector3[] = []
  private readonly bone_object_to_index = new Map<Bone, number>()
  private pelvis_index = -1
  private pelvis_min_y = -Infinity
  private hip_blend: HipBlend | null = null

  // each index will be a bone index. the value will be a list of vertex indices that belong to that bone
  private readonly bones_vertex_segmentation: number[][] = []

  // bone indices that should never receive vertex weights: the root (global
  // transform only) and leaf/orientation bones (finger/toe/tail tips, etc.)
  private readonly skipped_bone_indices = new Set<number>()

  constructor (bones: Bone[], geometry: BufferGeometry, skeleton_type: SkeletonType | null) {
    this.bones = bones
    this.geometry = geometry
    this.skeleton_type = skeleton_type
  }

  /**
   * Pre-computes cached values needed for weight calculations.
   * Must be called before calculate_median_bone_weights.
   */
  public initialize_caches (): void {
    this.cached_median_child_bone_positions = this.bones.map(b => Utility.bone_midpoint_to_child(b))
    this.bones.forEach((b, idx) => this.bone_object_to_index.set(b, idx))

    // The root bone is only for global transform changes, and leaf/orientation
    // bones exist only to orient their parent — neither should be assigned any
    // vertices. Compute the skip set once instead of checking names per vertex.
    this.bones.forEach((b, idx) => {
      if (b.name === 'root' || Utility.is_leaf_bone(b)) {
        this.skipped_bone_indices.add(idx)
      }
    })

    if (this.skeleton_type === SkeletonType.Human) this.cache_pelvis_boundary()
  }

  public get_cached_median_child_bone_positions (): Vector3[] {
    return this.cached_median_child_bone_positions
  }

  /**
   * Assigns the closest bone to each vertex.
   * Modifies the skin_indices and skin_weights arrays in place.
   */
  public calculate_median_bone_weights (skin_indices: number[], skin_weights: number[]): void {
    const vertex_count = this.geometry.attributes.position.array.length / 3

    for (let i = 0; i < vertex_count; i++) {
      const vertex_position: Vector3 = new Vector3().fromBufferAttribute(this.geometry.attributes.position, i)
      let closest_bone_distance: number = 1000 // arbitrary large number to start with
      let closest_bone_index: number = 0

      this.bones.forEach((_, idx) => {
        // Skip the root bone (global transform only) and leaf/orientation bones.
        // See skipped_bone_indices, computed once in initialize_caches.
        if (this.skipped_bone_indices.has(idx)) {
          return
        }

        if (idx === this.pelvis_index && vertex_position.y < this.pelvis_min_y) return

        const distance: number = this.cached_median_child_bone_positions[idx].distanceTo(vertex_position)
        if (distance < closest_bone_distance) {
          closest_bone_distance = distance
          closest_bone_index = idx
        }
      })

      this.bones_vertex_segmentation[closest_bone_index] ??= [] // Initialize the array if it doesn't exist
      this.bones_vertex_segmentation[closest_bone_index].push(i)

      if (this.blend_hips(vertex_position, closest_bone_index, skin_indices, skin_weights)) continue

      // assign to final weights. closest bone is always 100% weight
      skin_indices.push(closest_bone_index, 0, 0, 0)
      skin_weights.push(1.0, 0, 0, 0)
    }
  }

  private cache_pelvis_boundary (): void {
    this.pelvis_index = this.bones.findIndex(bone => bone.name === 'pelvis')
    if (this.pelvis_index === -1) return

    const left = this.bones.find(bone => bone.name === 'thigh_l')
    const right = this.bones.find(bone => bone.name === 'thigh_r')
    if (left === undefined || right === undefined) return

    const left_hip = left.getWorldPosition(new Vector3())
    const right_hip = right.getWorldPosition(new Vector3())
    const left_knee = Utility.primary_child_bone(left)?.getWorldPosition(new Vector3())
    const right_knee = Utility.primary_child_bone(right)?.getWorldPosition(new Vector3())
    // The body and separate clothing meshes use the same fitted joints.
    this.pelvis_min_y = (MathUtils.lerp(left_hip.y, left_knee?.y ?? left_hip.y, 0.2) +
      MathUtils.lerp(right_hip.y, right_knee?.y ?? right_hip.y, 0.2)) / 2

    const spine = this.bones.find(bone => bone.name === 'spine_01')
    if (spine === undefined || left_knee === undefined || right_knee === undefined) return
    const thigh_length = (left_hip.distanceTo(left_knee) + right_hip.distanceTo(right_knee)) / 2
    const hip_y = (left_hip.y + right_hip.y) / 2
    const pelvis_y = this.bones[this.pelvis_index].getWorldPosition(new Vector3()).y
    const spine_y = spine.getWorldPosition(new Vector3()).y
    const waist_height = spine_y - pelvis_y
    const hip_width = left_hip.distanceTo(right_hip)
    const lower_thigh_y = hip_y - thigh_length * 0.5
    const upper_thigh_y = Math.min(pelvis_y, hip_y + thigh_length * 0.16)
    if (waist_height <= 0 || hip_width <= 0 || upper_thigh_y <= lower_thigh_y) return

    this.hip_blend = {
      left: this.bone_object_to_index.get(left)!,
      right: this.bone_object_to_index.get(right)!,
      spine: this.bone_object_to_index.get(spine)!,
      lower_thigh_y,
      upper_thigh_y,
      lower_spine_y: pelvis_y + waist_height * 0.25,
      upper_spine_y: spine_y + waist_height * 0.25,
      side_blend: hip_width * 0.45
    }
  }

  private blend_hips (vertex: Vector3, closest: number, indices: number[], weights: number[]): boolean {
    const blend = this.hip_blend
    if (blend === null || vertex.y <= blend.lower_thigh_y || vertex.y >= blend.upper_spine_y) return false
    if (closest !== this.pelvis_index && closest !== blend.left && closest !== blend.right && closest !== blend.spine) return false

    // Blend over anatomical distances so a densely triangulated waist gets the same
    // transition as a coarse mesh. The two thighs can share influence at the inseam.
    const pelvis_from_legs = MathUtils.smoothstep(vertex.y, blend.lower_thigh_y, blend.upper_thigh_y)
    const spine_weight = MathUtils.smoothstep(vertex.y, blend.lower_spine_y, blend.upper_spine_y)
    const thigh_weight = 1 - pelvis_from_legs
    const right_distance = vertex.distanceTo(this.cached_median_child_bone_positions[blend.right])
    const left_distance = vertex.distanceTo(this.cached_median_child_bone_positions[blend.left])
    const side_range = blend.side_blend * pelvis_from_legs
    const left_share = MathUtils.smoothstep(right_distance - left_distance, -side_range, side_range)

    const influences = [
      { bone: this.pelvis_index, weight: pelvis_from_legs - spine_weight },
      { bone: blend.left, weight: thigh_weight * left_share },
      { bone: blend.right, weight: thigh_weight * (1 - left_share) },
      { bone: blend.spine, weight: spine_weight }
    ].sort((a, b) => b.weight - a.weight)
    for (const { bone, weight } of influences) {
      indices.push(weight > 0 ? bone : 0)
      weights.push(weight)
    }
    return true
  }
}
