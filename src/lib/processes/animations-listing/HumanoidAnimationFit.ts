import { type AnimationClip, type Bone, PropertyBinding, Quaternion, Vector3 } from 'three'
import { FootGrounding, type SoleSamples } from './FootGrounding.ts'

interface BonePose {
  position: Vector3
  world_rotation: Quaternion
  parent_world_rotation: Quaternion
}

/** Rest transforms for a human rig with the library's bone names. */
export class HumanoidAnimationFit {
  private readonly bones = new Map<string, BonePose>()
  private readonly pelvis_height: number
  private readonly feet: FootGrounding

  constructor (bones: Bone[], position_scale = 1, floor_y = 0, soles?: SoleSamples) {
    for (const bone of bones) {
      this.bones.set(bone.name, {
        position: bone.position.clone().multiplyScalar(position_scale),
        world_rotation: bone.getWorldQuaternion(new Quaternion()),
        parent_world_rotation: bone.parent?.getWorldQuaternion(new Quaternion()) ?? new Quaternion()
      })
    }

    const root_y = bones.find(bone => bone.name === 'root')?.getWorldPosition(new Vector3()).y ?? 0
    const pelvis_y = bones.find(bone => bone.name === 'pelvis')?.getWorldPosition(new Vector3()).y ?? root_y
    this.pelvis_height = (pelvis_y - root_y) * position_scale
    this.feet = new FootGrounding(bones, position_scale, floor_y, soles)
  }

  /** Transport library motion from the authored rest axes to the fitted bind pose. */
  public apply (clip: AnimationClip, source_pose: HumanoidAnimationFit, original: AnimationClip): void {
    const scale = source_pose.pelvis_height > 1e-4 && this.pelvis_height > 1e-4
      ? this.pelvis_height / source_pose.pelvis_height
      : 1
    const position = new Vector3()
    const rotation = new Quaternion()
    let height_track: { name: string, values: Float32Array } | undefined

    for (const track of clip.tracks) {
      const binding = PropertyBinding.parseTrackName(track.name)
      const name = binding.objectName === 'bones' ? binding.objectIndex : binding.nodeName
      const source = source_pose.bones.get(name)
      const target = this.bones.get(name)
      if (source === undefined || target === undefined) continue

      const parent_basis = target.parent_world_rotation.clone().invert().multiply(source.parent_world_rotation)
      if (binding.propertyName === 'position' && (name === 'pelvis' || name === 'root')) {
        if (name === 'root' || height_track === undefined) height_track = { name, values: track.values }
        for (let i = 0; i < track.values.length; i += 3) {
          position.fromArray(track.values, i).sub(source.position).multiplyScalar(scale)
            .applyQuaternion(parent_basis).add(target.position).toArray(track.values, i)
        }
      } else if (binding.propertyName === 'quaternion') {
        // The parent's animated delta cancels when expressing the rest-space motion locally.
        const bone_basis = source.world_rotation.clone().invert().multiply(target.world_rotation)
        for (let i = 0; i < track.values.length; i += 4) {
          rotation.fromArray(track.values, i).premultiply(parent_basis).multiply(bone_basis)
            .normalize().toArray(track.values, i)
        }
      }
    }

    if (height_track !== undefined) {
      const rest = this.bones.get(height_track.name)
      const authored_clearance = source_pose.feet.lowest_sole(original) * scale
      const intended_clearance = Math.abs(authored_clearance) <= this.pelvis_height * 0.06 ? 0 : authored_clearance
      const offset = intended_clearance - this.feet.lowest_sole(clip)
      if (rest !== undefined && Number.isFinite(offset) && Math.abs(offset) > 1e-5) {
        FootGrounding.offset_height(height_track.values, offset, rest.parent_world_rotation)
      }
    }
  }
}
