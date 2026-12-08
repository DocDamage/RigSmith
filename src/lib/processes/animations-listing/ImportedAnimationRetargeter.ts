import { type AnimationClip, type Bone, type Object3D, Skeleton, type SkinnedMesh, Vector3 } from 'three'
import { BoneAutoMapper } from '../../../retarget/bone-automap/BoneAutoMapper.ts'
import { type TargetBoneMappingType } from '../../../retarget/bone-automap/TargetBoneMappingType.ts'
import { HumanChainConfig } from '../../../retarget/human-retargeting/HumanChainConfig.ts'
import { HumanClipRetargeter } from '../../../retarget/human-retargeting/HumanClipRetargeter.ts'
import { Rig } from '../../../retarget/human-retargeting/Rig.ts'
import { type RetargetContact } from '../../../retarget/human-retargeting/interfaces/HumanClipRetargetOptions'
import { RetargetUtils } from '../../../retarget/RetargetUtils.ts'
import { type BoneRestTransform } from '../../../retarget/interfaces/BoneRestTransform'
import { IncompatibleSkeletonError } from './AnimationImportErrors.ts'
import { calibrate_imported_limb_axes, imported_humanoid_configs } from './ImportedHumanoidChains.ts'
import { measure_joint_hinges, pose_source_like_target } from './SourceRestPose.ts'
import { type SoleSamples } from './FootGrounding.ts'

/**
 * Retargets animations authored on another humanoid rig (Mixamo, Rigify, etc) onto the
 * Mesh2Motion human skeleton the user is animating.
 *
 * This is the retarget page run backwards: there, Mesh2Motion animations drive an
 * uploaded rig. Here, the imported file's rig drives the Mesh2Motion rig. Bone mapping
 * and swing-twist retargeting are shared with the retarget page; only the direction differs.
 */
export class ImportedAnimationRetargeter {
  public static readonly revision = 4
  // chains that have to map completely before a retarget is worth showing. Without
  // these the character would be missing a limb or its hips
  private static readonly REQUIRED_CHAINS: string[] = ['pelvis', 'armL', 'armR', 'legL', 'legR']

  private readonly source_skeleton: Skeleton
  private readonly source_file_pose = new Map<Object3D, BoneRestTransform>()
  private readonly source_config: Record<string, string[]>

  private readonly target_skinned_mesh: SkinnedMesh
  private readonly target_rest_transforms: BoneRestTransform[]
  private readonly target_config: Record<string, string[]>

  public readonly mapping_type: TargetBoneMappingType

  private constructor (
    source_skeleton: Skeleton,
    private readonly source_scene: Object3D,
    source_config: Record<string, string[]>,
    target_skinned_mesh: SkinnedMesh,
    target_config: Record<string, string[]>,
    mapping_type: TargetBoneMappingType,
    private readonly soles?: SoleSamples
  ) {
    this.source_skeleton = source_skeleton
    this.source_config = source_config
    this.target_skinned_mesh = target_skinned_mesh
    this.target_config = target_config
    this.mapping_type = mapping_type

    // the file was just loaded and nothing has played on it, so its bones hold the file's own pose
    for (const bone of source_skeleton.bones) {
      for (let node: Object3D | null = bone; node !== null && !this.source_file_pose.has(node); node = node.parent) {
        this.source_file_pose.set(node, {
          position: node.position.clone(), quaternion: node.quaternion.clone(), scale: node.scale.clone()
        })
        if (node === source_scene) break
      }
    }

    // our skeleton is probably mid-animation, so recover its rest pose from the bind matrices
    this.target_rest_transforms = RetargetUtils.capture_bind_pose_rest_transforms(target_skinned_mesh)
  }

  /**
   * Map the imported file's rig onto the Mesh2Motion skeleton
   * @param source_scene - scene that came with the imported animations, holding their rig
   * @param target_skinned_mesh - any skinned mesh bound to the Mesh2Motion skeleton
   * @throws {IncompatibleSkeletonError} If the file has no rig or it does not map onto a human
   */
  public static create (source_scene: Object3D, target_skinned_mesh: SkinnedMesh, soles?: SoleSamples): ImportedAnimationRetargeter {
    // bones come out parents-first, which Pose relies on
    const source_bones: Bone[] = RetargetUtils.collect_bones(source_scene)
    if (source_bones.length === 0) {
      throw new IncompatibleSkeletonError('The file has no skeleton, so its animations can\'t be retargeted.')
    }

    const target_bones: Bone[] = target_skinned_mesh.skeleton.bones

    // the bone mapper calls the Mesh2Motion rig the source. Ours is the receiving end here,
    // so the file's rig goes in as the mapper's "target"
    const mapping_type: TargetBoneMappingType = BoneAutoMapper.detect_mapping_type(
      target_bones.map(bone => bone.name),
      source_bones.map(bone => bone.name)
    )
    const bone_mapping: Map<string, string> = BoneAutoMapper.map_bones(target_bones, source_bones, mapping_type)

    const { source, target } = imported_humanoid_configs(bone_mapping, source_bones)
    ImportedAnimationRetargeter.validate_required_chains(target)

    source_scene.updateMatrixWorld(true)
    const source_skeleton = new Skeleton(source_bones)

    return new ImportedAnimationRetargeter(
      source_skeleton, source_scene, source, target_skinned_mesh, target, mapping_type, soles)
  }

  /**
   * Bake one clip from the imported rig onto the Mesh2Motion skeleton
   * @param clip - clip authored on the imported rig
   * @param clip_name - name for the baked clip
   * @returns new clip with tracks named after the Mesh2Motion bones. Positions are already
   *          in the final skeleton's space, so skeleton scale must not be applied again
   */
  public retarget (clip: AnimationClip, clip_name: string): AnimationClip {
    // a previous clip leaves the source bones mid-animation
    this.restore_source_pose()

    // baking poses the target skeleton, so work on a detached copy of ours
    const target_skeleton: Skeleton = RetargetUtils.clone_skeleton(
      this.target_skinned_mesh.skeleton, this.target_rest_transforms)
    const target_rig: Rig = new Rig(target_skeleton).fromConfig(this.target_config)

    // the file's pose is usually its first frame. Measure motion from our bind pose instead
    const hinges = measure_joint_hinges(this.source_scene, clip, this.source_skeleton.bones, this.source_config)
    this.restore_source_pose()
    pose_source_like_target(this.source_skeleton.bones, this.source_config, target_skeleton.bones, this.target_config, hinges)
    const source_rig: Rig = new Rig(this.source_skeleton).fromConfig(this.source_config)
    calibrate_imported_limb_axes(source_rig)
    calibrate_imported_limb_axes(target_rig)

    const source_ground = ImportedAnimationRetargeter.measure_ground_reference(source_rig)
    const target_ground = ImportedAnimationRetargeter.measure_ground_reference(target_rig, this.soles)
    const pelvis_ground_reference = source_ground !== undefined && target_ground !== undefined
      ? {
          source_floor_y: source_ground.floor_y,
          target_floor_y: target_ground.floor_y,
          scale: target_ground.standing_hip_height / source_ground.standing_hip_height,
          source_contacts: source_ground.contacts,
          target_contacts: target_ground.contacts,
          contact_tolerance: source_ground.standing_hip_height * 0.08
        }
      : undefined

    // bones the clip never keys stay where the file put them
    this.restore_source_pose()
    return HumanClipRetargeter.retarget(clip, source_rig, target_rig, { clip_name, pelvis_ground_reference, source_root: this.source_scene })
  }

  private restore_source_pose (): void {
    this.source_file_pose.forEach((pose, node) => {
      node.position.copy(pose.position)
      node.quaternion.copy(pose.quaternion)
      node.scale.copy(pose.scale)
    })
    this.source_scene.updateMatrixWorld(true)
  }

  private static measure_ground_reference (rig: Rig, soles: SoleSamples = []): {
    floor_y: number
    standing_hip_height: number
    contacts: RetargetContact[]
  } | undefined {
    const pelvis = rig.tpose.joints[rig.chains.pelvis[0].idx]
    const root = rig.tpose.getJoint(pelvis.pindex)
    const joint_position = (index: number): Vector3 => new Vector3().fromArray(rig.tpose.joints[index].world.pos)
    const pelvis_position = joint_position(pelvis.index)
    // Use anatomical lengths even if the first authored pose is seated or airborne.
    const standing_hip_height = ['legL', 'legR'].reduce((sum, name) => {
      const [thigh, knee, ankle] = rig.chains[name]
      const thigh_position = joint_position(thigh.idx)
      const knee_position = joint_position(knee.idx)
      return sum + pelvis_position.distanceTo(thigh_position) +
        knee_position.distanceTo(thigh_position) + knee_position.distanceTo(joint_position(ankle.idx))
    }, 0) / 2
    const floor_y = root?.name.toLowerCase() === 'root' && root.pindex === -1
      ? root.world.pos[1]
      : rig.tpose.poseOffset.pos[1]
    if (!Number.isFinite(standing_hip_height) || standing_hip_height < 1e-6) return undefined

    const by_name = new Map(rig.skel.bones.map(bone => [bone.name, bone]))
    const actual_contacts = soles.flatMap(contact => {
      const resolved = contact.flatMap(({ name, local_point, weight }) => {
        const bone = by_name.get(name)
        return bone === undefined ? [] : [{ bone, sole: local_point, weight }]
      })
      return resolved.length === contact.length ? [resolved] : []
    })
    const contacts = actual_contacts.length > 0 ? actual_contacts : ['legL', 'legR'].flatMap(name => rig.chains[name].slice(2).map((item, index) => {
      const bone = rig.skel.bones[item.idx]
      const sole = joint_position(item.idx)
      // Estimate sole thickness without treating an elevated foot as planted.
      const max_depth = standing_hip_height * (index === 0 ? 0.14 : 0.06)
      sole.y -= Math.min(Math.max(sole.y - floor_y, 0), max_depth)
      return [{ bone, sole: bone.worldToLocal(sole), weight: 1 }]
    }))
    return { floor_y, standing_hip_height, contacts }
  }

  private static validate_required_chains (mesh2motion_config: Record<string, string[]>): void {
    const missing_bones: string[] = ImportedAnimationRetargeter.REQUIRED_CHAINS
      .flatMap(chain_name => HumanChainConfig.mesh2motion_config[chain_name]
        .filter((_bone_name, index) => mesh2motion_config[chain_name][index] === ''))

    if (missing_bones.length > 0) {
      throw new IncompatibleSkeletonError(
        'We couldn\'t match this animation\'s skeleton to the RigSmith human rig.\n' +
        'RigSmith and Mixamo rigs are supported. Other humanoid rigs work when their bone names are recognizable.\n\n' +
        'No match found for: ' + missing_bones.join(', '))
    }
  }
}
