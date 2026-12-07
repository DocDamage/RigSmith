import {
  AnimationClip,
  AnimationMixer,
  Box3,
  LoopOnce,
  Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  type SkinnedMesh,
  Vector3,
  VectorKeyframeTrack
} from 'three'
import { SkeletonType } from '../../enums/SkeletonType.ts'
import { RigConfig } from '../../RigConfig.ts'
import { RetargetUtils } from '../../../retarget/RetargetUtils.ts'
import { HumanChainConfig } from '../../../retarget/human-retargeting/HumanChainConfig.ts'
import { HumanClipRetargeter } from '../../../retarget/human-retargeting/HumanClipRetargeter.ts'
import { Rig } from '../../../retarget/human-retargeting/Rig.ts'
import { TargetBoneMappingType } from '../../../retarget/bone-automap/TargetBoneMappingType.ts'
import { BoneAutoMapper } from '../../../retarget/bone-automap/BoneAutoMapper.ts'

export interface UniversalRetargetOptions {
  target_skeleton_type: SkeletonType
  /** Map of target_bone_name (Mesh2Motion) -> source_bone_name (uploaded character) */
  bone_mapping: Map<string, string>
  clip_name?: string
  sample_fps?: number
}

/**
 * Retargets an AnimationClip from any source rig (humanoid, quadruped, bird, dragon,
 * spider, snake, fish, or custom creature) onto a Mesh2Motion target skeleton.
 *
 * Uses swing-twist HumanClipRetargeter when targeting Human with full human chains,
 * and world-space rest-pose delta retargeting for non-humanoid or partial rigs so
 * arbitrary bone rest orientations translate cleanly without axis twisting.
 */
export class UniversalClipRetargeter {
  private static readonly HUMAN_REQUIRED_CHAINS: string[] = ['pelvis', 'armL', 'armR', 'legL', 'legR']

  public static retarget (
    source_clip: AnimationClip,
    source_scene: Object3D,
    target_armature: Object3D,
    options: UniversalRetargetOptions
  ): AnimationClip {
    const source_bones = RetargetUtils.collect_bones(source_scene)
    if (source_bones.length === 0) {
      throw new Error('Source character has no skeleton bones to retarget.')
    }

    const source_skeleton = new Skeleton(source_bones)
    const source_rest = RetargetUtils.capture_bone_rest_transforms(source_skeleton)

    // Clone target hierarchy cleanly so we never mutate the live scene skeleton
    const cloned_target = target_armature.clone(true)
    const target_bones = RetargetUtils.collect_bones(cloned_target)
    if (target_bones.length === 0) {
      throw new Error('Target skeleton has no bones.')
    }
    const target_skeleton = new Skeleton(target_bones)
    const target_rest = RetargetUtils.capture_bone_rest_transforms(target_skeleton)

    // Prefer HumanClipRetargeter when targeting Human with complete limb/pelvis chains
    if (options.target_skeleton_type === SkeletonType.Human &&
        this.has_required_human_chains(options.bone_mapping)) {
      const { mesh2motion_config, other_rig_config } = HumanChainConfig.build_mapped_chain_configs(options.bone_mapping)
      const source_rig = new Rig(source_skeleton).fromConfig(other_rig_config)
      const target_rig = new Rig(target_skeleton).fromConfig(mesh2motion_config)

      const clip_name = options.clip_name ?? source_clip.name
      return HumanClipRetargeter.retarget(source_clip, source_rig, target_rig, { clip_name })
    }

    return this.retarget_world_delta(
      source_clip,
      source_scene,
      source_skeleton,
      source_rest,
      cloned_target,
      target_skeleton,
      target_rest,
      options
    )
  }

  /**
   * Auto-maps source bones onto a target Mesh2Motion skeleton, combining
   * BoneAutoMapper with creature-friendly fuzzy token matching (spines, tails,
   * legs, wings, jaws, etc.).
   */
  public static auto_map_bones (
    target_bones: ReturnType<typeof RetargetUtils.collect_bones>,
    source_bones: ReturnType<typeof RetargetUtils.collect_bones>
  ): { mapping: Map<string, string>, mapping_type: TargetBoneMappingType } {
    const mapping_type = BoneAutoMapper.detect_mapping_type(
      target_bones.map(b => b.name),
      source_bones.map(b => b.name)
    )

    const mapping = BoneAutoMapper.map_bones(target_bones, source_bones, mapping_type)

    // Extra pass for creature/non-humanoid naming variants (e.g. tail1 -> tail_01, WingL -> wing_01_l)
    const used_sources = new Set<string>(mapping.values())
    const normalized_sources = source_bones.map(b => ({
      bone: b,
      norm: this.normalize_creature_bone_name(b.name),
      side: this.detect_bone_side(b.name)
    }))

    for (const target_bone of target_bones) {
      if (mapping.has(target_bone.name)) continue
      const target_norm = this.normalize_creature_bone_name(target_bone.name)
      const target_side = this.detect_bone_side(target_bone.name)

      let best_source: string | undefined
      let best_score = 0

      for (const src of normalized_sources) {
        if (used_sources.has(src.bone.name)) continue
        if (target_side !== src.side) continue

        const score = this.creature_name_similarity(target_norm, src.norm)
        if (score > best_score) {
          best_score = score
          best_source = src.bone.name
        }
      }

      if (best_source !== undefined && best_score >= 0.75) {
        mapping.set(target_bone.name, best_source)
        used_sources.add(best_source)
      }
    }

    return { mapping, mapping_type }
  }

  private static retarget_world_delta (
    source_clip: AnimationClip,
    source_scene: Object3D,
    source_skeleton: Skeleton,
    source_rest: ReturnType<typeof RetargetUtils.capture_bone_rest_transforms>,
    target_root: Object3D,
    target_skeleton: Skeleton,
    target_rest: ReturnType<typeof RetargetUtils.capture_bone_rest_transforms>,
    options: UniversalRetargetOptions
  ): AnimationClip {
    const clip_name = options.clip_name ?? source_clip.name
    const fps = options.sample_fps ?? 30
    const duration = Math.max(source_clip.duration, 1 / fps)

    // Restore source bones to captured rest pose & capture rest world transforms
    source_skeleton.bones.forEach((b, i) => {
      b.position.copy(source_rest[i].position)
      b.quaternion.copy(source_rest[i].quaternion)
      b.scale.copy(source_rest[i].scale)
    })
    source_scene.updateMatrixWorld(true)

    const source_rest_world_rot = new Map<string, Quaternion>()
    const source_rest_world_pos = new Map<string, Vector3>()
    for (const b of source_skeleton.bones) {
      source_rest_world_rot.set(b.name, b.getWorldQuaternion(new Quaternion()))
      source_rest_world_pos.set(b.name, b.getWorldPosition(new Vector3()))
    }

    // Restore target bones to rest pose & capture rest world transforms
    target_skeleton.bones.forEach((b, i) => {
      b.position.copy(target_rest[i].position)
      b.quaternion.copy(target_rest[i].quaternion)
      b.scale.copy(target_rest[i].scale)
    })
    target_root.updateMatrixWorld(true)

    const target_rest_world_rot = new Map<string, Quaternion>()
    const target_rest_world_pos = new Map<string, Vector3>()
    for (const b of target_skeleton.bones) {
      target_rest_world_rot.set(b.name, b.getWorldQuaternion(new Quaternion()))
      target_rest_world_pos.set(b.name, b.getWorldPosition(new Vector3()))
    }

    // Estimate height/scale ratio between source and target skeletons for root translation scaling
    const source_height = this.estimate_skeleton_span(source_rest_world_pos)
    const target_height = this.estimate_skeleton_span(target_rest_world_pos)
    const pos_scale = source_height > 1e-4 ? (target_height / source_height) : 1.0

    // Determine which mapped target bones are present (in parents-first order)
    const ordered_target_bones = this.collect_parents_first(target_skeleton.bones)
    const mapped_target_bones = ordered_target_bones.filter(b => options.bone_mapping.has(b.name))

    const tracking_bone_name = RigConfig.by_skeleton_type(options.target_skeleton_type)?.position_tracking_bone_name
    const tracking_bone = mapped_target_bones.find(b => b.name === tracking_bone_name) ??
      mapped_target_bones[0]

    // Prepare sample timestamps
    const sample_times: number[] = []
    const step = 1 / fps
    const frame_count = Math.max(2, Math.floor(duration * fps + 1e-6) + 1)
    for (let i = 0; i < frame_count; i++) {
      sample_times.push(Math.min(duration, i * step))
    }
    if (duration - sample_times[sample_times.length - 1] > 1e-4) {
      sample_times.push(duration)
    }

    const quat_values = new Map<string, number[]>()
    mapped_target_bones.forEach(b => { quat_values.set(b.name, []) })
    const tracking_pos_values: number[] = []

    const source_mixer = new AnimationMixer(source_scene)
    const action = source_mixer.clipAction(source_clip)
    action.setLoop(LoopOnce, 1)
    action.clampWhenFinished = true
    action.play()

    const q_src_world = new Quaternion()
    const q_delta_world = new Quaternion()
    const q_tgt_world = new Quaternion()
    const q_parent_world = new Quaternion()
    const q_tgt_local = new Quaternion()
    const p_src_world = new Vector3()

    try {
      for (let f = 0; f < sample_times.length; f++) {
        const t = sample_times[f]
        source_mixer.setTime(t)
        source_scene.updateMatrixWorld(true)

        // Reset target to rest before evaluating top-down
        target_skeleton.bones.forEach((b, i) => {
          b.position.copy(target_rest[i].position)
          b.quaternion.copy(target_rest[i].quaternion)
        })
        target_root.updateMatrixWorld(true)

        for (const tb of mapped_target_bones) {
          const src_name = options.bone_mapping.get(tb.name)
          if (src_name === undefined) continue
          const sb = source_skeleton.bones.find(b => b.name === src_name)
          if (sb === undefined) continue

          const sb_rest_rot = source_rest_world_rot.get(sb.name)
          const tb_rest_rot = target_rest_world_rot.get(tb.name)
          if (sb_rest_rot === undefined || tb_rest_rot === undefined) continue

          // Position tracking on root/pelvis/hips bone
          if (tracking_bone !== undefined && tb.name === tracking_bone.name) {
            sb.getWorldPosition(p_src_world)
            const sb_rest_pos = source_rest_world_pos.get(sb.name)
            const tb_rest_pos = target_rest_world_pos.get(tb.name)
            if (sb_rest_pos !== undefined && tb_rest_pos !== undefined) {
              const delta_world = p_src_world.clone().sub(sb_rest_pos).multiplyScalar(pos_scale)
              const target_world_pos = tb_rest_pos.clone().add(delta_world)
              const local_pos = tb.parent !== null
                ? tb.parent.worldToLocal(target_world_pos.clone())
                : target_world_pos
              tb.position.copy(local_pos)
              tracking_pos_values.push(local_pos.x, local_pos.y, local_pos.z)
            }
          }

          sb.getWorldQuaternion(q_src_world)
          q_delta_world.copy(q_src_world).multiply(sb_rest_rot.clone().invert())
          q_tgt_world.copy(q_delta_world).multiply(tb_rest_rot)

          if (tb.parent !== null) {
            tb.parent.getWorldQuaternion(q_parent_world)
            q_tgt_local.copy(q_parent_world.invert()).multiply(q_tgt_world)
          } else {
            q_tgt_local.copy(q_tgt_world)
          }

          q_tgt_local.normalize()
          tb.quaternion.copy(q_tgt_local)
          tb.updateMatrixWorld(true)

          const arr = quat_values.get(tb.name)!
          arr.push(q_tgt_local.x, q_tgt_local.y, q_tgt_local.z, q_tgt_local.w)
        }
      }
    } finally {
      action.stop()
      source_mixer.stopAllAction()
      source_skeleton.bones.forEach((b, i) => {
        b.position.copy(source_rest[i].position)
        b.quaternion.copy(source_rest[i].quaternion)
        b.scale.copy(source_rest[i].scale)
      })
      source_scene.updateMatrixWorld(true)
    }

    const tracks: Array<QuaternionKeyframeTrack | VectorKeyframeTrack> = []
    if (tracking_bone !== undefined && tracking_pos_values.length === sample_times.length * 3) {
      tracks.push(new VectorKeyframeTrack(`${tracking_bone.name}.position`, sample_times, tracking_pos_values))
    }

    for (const tb of mapped_target_bones) {
      const vals = quat_values.get(tb.name)
      if (vals !== undefined && vals.length === sample_times.length * 4) {
        tracks.push(new QuaternionKeyframeTrack(`${tb.name}.quaternion`, sample_times, vals))
      }
    }

    return new AnimationClip(clip_name, duration, tracks)
  }

  private static has_required_human_chains (bone_mapping: Map<string, string>): boolean {
    const { mesh2motion_config } = HumanChainConfig.build_mapped_chain_configs(bone_mapping)
    return this.HUMAN_REQUIRED_CHAINS.every(chain =>
      HumanChainConfig.mesh2motion_config[chain].every((_, idx) => mesh2motion_config[chain][idx] !== '')
    )
  }

  private static collect_parents_first (bones: ReturnType<typeof RetargetUtils.collect_bones>): typeof bones {
    const bone_set = new Set(bones)
    const roots = bones.filter(b => b.parent === null || !bone_set.has(b.parent as typeof b))
    const ordered: typeof bones = []
    const visited = new Set<typeof bones[number]>()
    const visit = (b: typeof bones[number]): void => {
      if (visited.has(b)) return
      visited.add(b)
      ordered.push(b)
      b.children.forEach((c) => {
        if ((c as typeof b).isBone && bone_set.has(c as typeof b)) {
          visit(c as typeof b)
        }
      })
    }
    roots.forEach(visit)
    for (const b of bones) {
      if (!visited.has(b)) ordered.push(b)
    }
    return ordered
  }

  private static estimate_skeleton_span (world_positions: Map<string, Vector3>): number {
    const box = new Box3()
    world_positions.forEach(p => { box.expandByPoint(p) })
    if (box.isEmpty()) return 1.0
    const size = box.getSize(new Vector3())
    return Math.max(size.y, size.x, size.z, 0.1)
  }

  private static detect_bone_side (name: string): 'l' | 'r' | 'c' {
    const lower = name.toLowerCase()
    if (/(^|[._-])(left|l)([._-]|$|\d)/.test(lower) || /(left|l)$/.test(lower.replace(/\d+$/, ''))) {
      if (!lower.includes('pelvis') && !lower.includes('tail') && !lower.includes('collar') && !lower.includes('clavicle') && !lower.includes('leg') && !lower.includes('calf') && !lower.includes('ball')) {
        return 'l'
      }
      if (/(^|[._-])(left|l)([._-]|$)/.test(lower) || /_l$|\.l$|-l$/.test(lower)) {
        return 'l'
      }
    }
    if (/(^|[._-])(right|r)([._-]|$|\d)/.test(lower) || /_r$|\.r$|-r$/.test(lower)) {
      return 'r'
    }
    return 'c'
  }

  private static normalize_creature_bone_name (name: string): string {
    return name
      .toLowerCase()
      .replace(/^(mixamorig|bip01|bip001|rig|def|bn|jnt|joint|bone)[_.:-]?/g, '')
      .replace(/(^|[._-])(left|right|l|r)([._-]|$)/g, '$1$3')
      .replace(/0+(\d+)/g, '$1')
      .replace(/hips?/g, 'pelvis')
      .replace(/chest/g, 'spine3')
      .replace(/[^a-z0-9]/g, '')
  }

  private static creature_name_similarity (a: string, b: string): number {
    if (a === '' || b === '') return 0
    if (a === b) return 1.0
    if (a.includes(b) || b.includes(a)) {
      return Math.min(a.length, b.length) / Math.max(a.length, b.length)
    }
    return 0
  }

  /** Helper used by tests or callers that have SkinnedMesh[] instead of Group. */
  public static find_first_skinned_mesh (root: Object3D): SkinnedMesh | null {
    let found: SkinnedMesh | null = null
    root.traverse((obj) => {
      if (found === null && obj.type === 'SkinnedMesh') {
        found = obj as SkinnedMesh
      }
    })
    return found
  }
}
