import { type Bone, type Skeleton, type SkinnedMesh } from 'three'
import {
  type BoneIdentityRecord,
  type RigIdentityData,
  type SkinBindingIdentityRecord,
  type TransformData
} from '../project/ProjectSchema.ts'

const BONE_ID_USERDATA_KEY = 'm2mBoneId'
const BONE_ROLE_USERDATA_KEY = 'm2mBoneRole'

function read_bone_transform (bone: Bone): TransformData {
  return {
    position: [bone.position.x, bone.position.y, bone.position.z],
    rotation: [bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w],
    scale: [bone.scale.x, bone.scale.y, bone.scale.z]
  }
}

/**
 * Maintains stable persistent identities for rigs, bones, and per-mesh skin bindings.
 * Runtime Three.js UUIDs and raw joint array indices are never used as persistent IDs.
 */
export class RigIdentityRegistry {
  private readonly rigId: string
  private readonly skeletonType: string
  private readonly boneToId = new Map<Bone, string>()
  private readonly idToBone = new Map<string, Bone>()
  private readonly exportNameMap = new Map<string, string>()
  private readonly skinBindings = new Map<string, SkinBindingIdentityRecord>()

  constructor (rigId: string = `rig_${Math.random().toString(36).slice(2, 10)}`, skeletonType: string = 'custom') {
    this.rigId = rigId
    this.skeletonType = skeletonType
  }

  public get_rig_id (): string {
    return this.rigId
  }

  public register_skeleton (skeleton: Skeleton, skinnedMeshes: SkinnedMesh[] = []): RigIdentityData {
    const weightedBoneSet = this.collect_weighted_bones(skinnedMeshes)
    const boneSet = new Set<Bone>(skeleton.bones)

    // Assign stable IDs first so parentBoneId lookups always succeed
    skeleton.bones.forEach((bone, index) => {
      const existingId = typeof bone.userData?.[BONE_ID_USERDATA_KEY] === 'string'
        ? bone.userData[BONE_ID_USERDATA_KEY] as string
        : this.boneToId.get(bone)

      const boneId = existingId ?? this.create_stable_bone_id(bone.name, index)
      bone.userData[BONE_ID_USERDATA_KEY] = boneId
      this.boneToId.set(bone, boneId)
      this.idToBone.set(boneId, bone)

      if (!this.exportNameMap.has(boneId)) {
        this.exportNameMap.set(boneId, bone.name)
      }
    })

    // Record per-mesh skin bindings independently (preserving each mesh's joint ordering)
    this.skinBindings.clear()
    skinnedMeshes.forEach((mesh, meshIdx) => {
      const skinId = typeof mesh.userData?.m2mSkinId === 'string'
        ? mesh.userData.m2mSkinId as string
        : `skin_${meshIdx}_${mesh.name.replace(/\s+/g, '_') || 'mesh'}`
      mesh.userData.m2mSkinId = skinId

      const jointBoneIds = mesh.skeleton.bones.map((bone, idx) => {
        const id = this.boneToId.get(bone)
        if (id !== undefined) {
          return id
        }
        const assigned = this.create_stable_bone_id(bone.name, idx)
        bone.userData[BONE_ID_USERDATA_KEY] = assigned
        this.boneToId.set(bone, assigned)
        this.idToBone.set(assigned, bone)
        this.exportNameMap.set(assigned, bone.name)
        return assigned
      })

      this.skinBindings.set(skinId, {
        skinId,
        meshName: mesh.name || `SkinnedMesh_${meshIdx}`,
        jointBoneIds,
        inverseBindMatricesCount: mesh.skeleton.boneInverses.length
      })
    })

    const bones: BoneIdentityRecord[] = skeleton.bones.map((bone) => {
      const boneId = this.boneToId.get(bone)!
      const parentBone = bone.parent !== null && boneSet.has(bone.parent as Bone)
        ? bone.parent as Bone
        : null
      const parentBoneId = parentBone !== null ? (this.boneToId.get(parentBone) ?? null) : null
      const role = this.resolve_bone_role(bone, weightedBoneSet.has(bone))

      return {
        boneId,
        name: bone.name,
        parentBoneId,
        role,
        restLocalTransform: read_bone_transform(bone),
        exportName: this.exportNameMap.get(boneId)
      }
    })

    const exportNameObj: Record<string, string> = {}
    for (const [boneId, exportName] of this.exportNameMap.entries()) {
      exportNameObj[boneId] = exportName
    }

    return {
      rigId: this.rigId,
      skeletonType: this.skeletonType,
      bones,
      skins: Array.from(this.skinBindings.values()),
      exportNameMap: exportNameObj
    }
  }

  public get_bone_id (bone: Bone): string | undefined {
    return this.boneToId.get(bone) ?? (bone.userData?.[BONE_ID_USERDATA_KEY] as string | undefined)
  }

  public get_bone_by_id (boneId: string): Bone | undefined {
    return this.idToBone.get(boneId)
  }

  public find_bone_by_name_or_id (query: string): Bone | undefined {
    const byId = this.idToBone.get(query)
    if (byId !== undefined) {
      return byId
    }
    const lower = query.toLowerCase()
    for (const bone of this.idToBone.values()) {
      if (bone.name.toLowerCase() === lower) {
        return bone
      }
    }
    return undefined
  }

  public set_export_name (boneId: string, exportName: string): void {
    this.exportNameMap.set(boneId, exportName)
  }

  public get_export_name (boneId: string): string | undefined {
    return this.exportNameMap.get(boneId)
  }

  /**
   * Remaps a joint index from sourceSkinId to targetSkinId when two SkinnedMeshes
   * share bone objects in differently ordered skeleton.bones arrays.
   */
  public remap_joint_index (
    sourceSkin: Skeleton,
    targetSkin: Skeleton,
    sourceJointIndex: number
  ): number {
    const sourceBone = sourceSkin.bones[sourceJointIndex]
    if (sourceBone === undefined) {
      return -1
    }
    const sourceBoneId = this.get_bone_id(sourceBone)
    if (sourceBoneId !== undefined) {
      const idx = targetSkin.bones.findIndex((b) => this.get_bone_id(b) === sourceBoneId)
      if (idx !== -1) {
        return idx
      }
    }
    return targetSkin.bones.indexOf(sourceBone)
  }

  /**
   * Endpoint role takes precedence over name: a weighted leaf bone named `tip`
   * remains `deforming` rather than being downgraded to an unweighted terminal.
   */
  private resolve_bone_role (bone: Bone, hasSkinWeights: boolean): BoneIdentityRecord['role'] {
    if (hasSkinWeights) {
      return 'deforming'
    }
    const explicitRole = bone.userData?.[BONE_ROLE_USERDATA_KEY]
    if (
      explicitRole === 'deforming' ||
      explicitRole === 'terminal-unweighted' ||
      explicitRole === 'socket' ||
      explicitRole === 'helper'
    ) {
      return explicitRole
    }
    const lower = bone.name.toLowerCase()
    if (lower.includes('socket') || lower.includes('attach')) {
      return 'socket'
    }
    if (bone.children.length === 0 && (lower.endsWith('_tip') || lower.endsWith('tip') || lower.endsWith('_end'))) {
      return 'terminal-unweighted'
    }
    return 'deforming'
  }

  private collect_weighted_bones (skinnedMeshes: SkinnedMesh[]): Set<Bone> {
    const weighted = new Set<Bone>()
    for (const mesh of skinnedMeshes) {
      const skinIndex = mesh.geometry.getAttribute('skinIndex')
      const skinWeight = mesh.geometry.getAttribute('skinWeight')
      if (skinIndex === undefined || skinWeight === undefined) {
        continue
      }
      const bones = mesh.skeleton.bones
      for (let v = 0; v < skinIndex.count; v++) {
        for (let slot = 0; slot < 4; slot++) {
          const w = skinWeight.getComponent(v, slot)
          if (w > 1e-4) {
            const idx = Math.round(skinIndex.getComponent(v, slot))
            const bone = bones[idx]
            if (bone !== undefined) {
              weighted.add(bone)
            }
          }
        }
      }
    }
    return weighted
  }

  private create_stable_bone_id (boneName: string, fallbackIndex: number): string {
    const sanitized = boneName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
    const base = sanitized.length > 0 ? `bone_${sanitized}` : `bone_${fallbackIndex}`
    if (!this.idToBone.has(base)) {
      return base
    }
    let suffix = 1
    while (this.idToBone.has(`${base}_${suffix}`)) {
      suffix++
    }
    return `${base}_${suffix}`
  }
}
