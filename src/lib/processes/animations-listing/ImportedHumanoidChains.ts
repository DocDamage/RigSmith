import { type Bone, type Object3D, Vector3 } from 'three'
import { HumanChainConfig } from '../../../retarget/human-retargeting/HumanChainConfig'
import { RetargetUtils } from '../../../retarget/RetargetUtils'
import { type Rig } from '../../../retarget/human-retargeting/Rig'
import { type RigItem } from '../../../retarget/human-retargeting/RigItem'
import { type Joint } from '../../../retarget/human-retargeting/Joint'
import Vec3 from '../../../retarget/human-retargeting/Vec3'

export function imported_humanoid_configs (mapping: Map<string, string>, source_bones: Bone[]): {
  source: Record<string, string[]>
  target: Record<string, string[]>
} {
  const { mesh2motion_config, other_rig_config } = HumanChainConfig.build_mapped_chain_configs(mapping)
  const by_name = new Map(source_bones.map(bone => [bone.name, bone]))
  const source_for = RetargetUtils.reverse_bone_mapping_one_to_one(mapping)
  const source: Record<string, string[]> = {}
  const target: Record<string, string[]> = {}
  for (const [chain, target_names] of Object.entries(mesh2motion_config)) {
    const source_names = other_rig_config[chain]
    const side = chain.endsWith('L') ? 'l' : 'r'
    if (chain.startsWith('arm')) {
      const clavicle = `clavicle_${side}`
      const source_clavicle = source_for.get(clavicle)
      if (source_clavicle !== undefined) {
        const shoulder = 'shoulder' + side.toUpperCase()
        source[shoulder] = [source_clavicle]
        target[shoulder] = [clavicle]
      }
    }
    if (chain.startsWith('leg')) {
      const toe = `ball_${side}`
      const source_toe = source_for.get(toe)
      if (source_toe !== undefined) {
        source_names.push(source_toe)
        target_names.push(toe)
      }
    }
    // Keep source and target indices aligned. Some rigs insert a metacarpal before the
    // first phalanx. It cannot stand in for the fingertip after the third phalanx.
    if (chain.startsWith('fingers') && !descends_from(by_name.get(source_names[3]), source_names[2])) {
      source_names[3] = ''
      target_names[3] = ''
    }
    source[chain] = source_names
    target[chain] = target_names
  }
  const spine: string[] = []
  const first = source.spine[0]
  const neck = by_name.get(source.head[0])
  for (let joint = neck?.parent; joint?.type === 'Bone'; joint = joint.parent) {
    spine.unshift(joint.name)
    if (joint.name === first) break
  }
  if (spine[0] === first && spine.length > source.spine.length && target.spine.every(Boolean)) {
    // Preserve both ends of the chest even when the source has more spine joints.
    source.spine = source.spine.map((_, index) => spine[Math.round(index * (spine.length - 1) / (source.spine.length - 1))])
  }
  return { source, target }
}

function descends_from (bone: Bone | undefined, ancestor_name: string): boolean {
  for (let parent: Object3D | null = bone?.parent ?? null; parent?.type === 'Bone'; parent = parent.parent) {
    if (parent.name === ancestor_name) return true
  }
  return false
}

/** Use the bind skeleton's actual segment axes when converting between A-poses and T-poses. */
export function calibrate_imported_limb_axes (rig: Rig): void {
  for (const side of ['L', 'R']) {
    const arm = rig.chains['arm' + side]
    const shoulder = rig.chains['shoulder' + side]?.[0]
    if (shoulder !== undefined && arm?.[0] !== undefined) {
      set_segment_axes(shoulder, rig.tpose.joints[shoulder.idx], rig.tpose.joints[arm[0].idx], new Vector3(0, 0, -1))
    }

    for (const [chain_name, chain] of Object.entries(rig.chains)) {
      if (!chain_name.endsWith(side)) continue
      if (chain_name.startsWith('arm') || chain_name.startsWith('leg') || chain_name.startsWith('fingers')) {
        for (let i = 0; i < chain.length - 1; i++) {
          const joint = rig.tpose.joints[chain[i].idx]
          const next = rig.tpose.joints[chain[i + 1].idx]
          const reference = new Vector3(0, 0, chain_name.startsWith('leg') ? 1 : -1)
          set_segment_axes(chain[i], joint, next, reference)
        }
      }
    }

    const hand = arm?.[2]
    const middle = rig.chains['fingersMiddle' + side]?.[0]
    if (hand === undefined || middle === undefined) continue
    const index = rig.chains['fingersIndex' + side]?.[0]
    const pinky = rig.chains['fingersPinky' + side]?.[0]
    const across_palm = index !== undefined && pinky !== undefined
      ? new Vector3().fromArray(rig.tpose.joints[index.idx].world.pos).sub(new Vector3().fromArray(rig.tpose.joints[pinky.idx].world.pos))
      : new Vector3(0, 0, -1)
    set_segment_axes(hand, rig.tpose.joints[hand.idx], rig.tpose.joints[middle.idx], across_palm)
  }
}

function set_segment_axes (item: RigItem, joint: Joint, next: Joint, reference: Vector3): void {
  const direction = new Vector3().fromArray(next.world.pos).sub(new Vector3().fromArray(joint.world.pos))
  if (direction.lengthSq() < 1e-10) return
  direction.normalize()
  const twist = reference.clone().addScaledVector(direction, -reference.dot(direction))
  if (twist.lengthSq() < 1e-6) {
    // Pick a secondary axis that is far from parallel to the bone.
    twist.set(Math.abs(direction.x) < 0.75 ? 1 : 0, Math.abs(direction.x) < 0.75 ? 0 : 1, 0)
    twist.addScaledVector(direction, -twist.dot(direction))
  }
  twist.normalize()
  item.fromJoint(joint, new Vec3(direction.x, direction.y, direction.z), new Vec3(twist.x, twist.y, twist.z))
}
