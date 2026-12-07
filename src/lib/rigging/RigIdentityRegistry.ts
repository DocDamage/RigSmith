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

  public register_skeleton (
    skeleton: Skeleton,
    skinnedMeshes: SkinnedMesh[] = [],
    savedRigData?: RigIdentityData
  ): RigIdentityData {
    const weightedBoneSet = this.collect_weighted_bones(skinnedMeshes)
    const boneSet = new Set<Bone>(skeleton.bones)

    const savedById = new Map<string, BoneIdentityRecord>(
      (savedRigData?.bones ?? []).map((b) => [b.boneId, b])
    )
    const claimedSavedIds = new Set<string>()
    for (const bone of skeleton.bones) {
      const existingId = typeof bone.userData?.[BONE_ID_USERDATA_KEY] === 'string'
        ? bone.userData[BONE_ID_USERDATA_KEY] as string
        : this.boneToId.get(bone)
      if (existingId !== undefined && savedById.has(existingId)) {
        claimedSavedIds.add(existingId)
      }
    }

    const resolve_saved_match = (bone: Bone): BoneIdentityRecord | undefined => {
      if (savedRigData === undefined) return undefined
      const parentBone = bone.parent !== null && boneSet.has(bone.parent as Bone) ? (bone.parent as Bone) : null
      const parentName = parentBone?.name ?? null

      // Pass 1: Match by exportNameMap / saved exportName / saved name (preferring matching parent name)
      const nameMatches = savedRigData.bones.filter((rec) => {
        if (claimedSavedIds.has(rec.boneId)) return false
        const mappedExport = savedRigData.exportNameMap?.[rec.boneId] ?? rec.exportName ?? rec.name
        return mappedExport === bone.name || rec.name === bone.name
      })
      if (nameMatches.length > 0) {
        const withParent = nameMatches.find((rec) => {
          const savedParent = rec.parentBoneId !== null ? savedById.get(rec.parentBoneId) : undefined
          return (savedParent?.name ?? null) === parentName
        })
        return withParent ?? nameMatches[0]
      }

      // Pass 2: Topology + rest-local position fallback for bones renamed in reimported GLBs
      const parentId = parentBone !== null ? (this.boneToId.get(parentBone) ?? null) : null
      let bestRec: BoneIdentityRecord | undefined
      let bestDist = 1e-3
      for (const rec of savedRigData.bones) {
        if (claimedSavedIds.has(rec.boneId)) continue
        if (parentId !== null && rec.parentBoneId !== parentId) continue
        const dx = rec.restLocalTransform.position[0] - bone.position.x
        const dy = rec.restLocalTransform.position[1] - bone.position.y
        const dz = rec.restLocalTransform.position[2] - bone.position.z
        const dist = Math.hypot(dx, dy, dz)
        if (dist < bestDist) {
          bestDist = dist
          bestRec = rec
        }
      }
      return bestRec
    }

    // Process bones in parent-before-child order so Pass 2 can always resolve parentId
    const orderedForRegistration = [...skeleton.bones].sort((a, b) => {
      const depth = (node: Bone): number => {
        let d = 0
        let p = node.parent
        while (p !== null && boneSet.has(p as Bone) && d < 64) {
          d++
          p = p.parent
        }
        return d
      }
      return depth(a) - depth(b)
    })

    // Assign stable IDs first so parentBoneId lookups always succeed
    orderedForRegistration.forEach((bone) => {
      const index = skeleton.bones.indexOf(bone)
      let boneId = typeof bone.userData?.[BONE_ID_USERDATA_KEY] === 'string'
        ? bone.userData[BONE_ID_USERDATA_KEY] as string
        : this.boneToId.get(bone)

      if (boneId === undefined) {
        const matched = resolve_saved_match(bone)
        if (matched !== undefined) {
          boneId = matched.boneId
          claimedSavedIds.add(boneId)
          if (bone.userData?.[BONE_ROLE_USERDATA_KEY] === undefined && matched.role !== 'deforming') {
            bone.userData[BONE_ROLE_USERDATA_KEY] = matched.role
          }
        } else {
          boneId = this.create_stable_bone_id(bone.name, index)
        }
      }

      bone.userData[BONE_ID_USERDATA_KEY] = boneId
      this.boneToId.set(bone, boneId)
      this.idToBone.set(boneId, bone)

      const savedExport = savedRigData?.exportNameMap?.[boneId]
      if (!this.exportNameMap.has(boneId)) {
        this.exportNameMap.set(boneId, savedExport ?? bone.name)
      }
    })

    // Record per-mesh skin bindings independently (preserving each mesh's joint ordering)
    this.skinBindings.clear()
    skinnedMeshes.forEach((mesh, meshIdx) => {
      const savedSkin = savedRigData?.skins?.[meshIdx]
      const skinId = typeof mesh.userData?.m2mSkinId === 'string'
        ? mesh.userData.m2mSkinId as string
        : savedSkin?.skinId ?? `skin_${meshIdx}_${mesh.name.replace(/\s+/g, '_') || 'mesh'}`
      mesh.userData.m2mSkinId = skinId

      const jointBoneIds = mesh.skeleton.bones.map((bone, idx) => {
        const directId = this.boneToId.get(bone)
        if (directId !== undefined) {
          return directId
        }
        const byNameOrSaved = resolve_saved_match(bone)
        if (byNameOrSaved !== undefined) {
          claimedSavedIds.add(byNameOrSaved.boneId)
          bone.userData[BONE_ID_USERDATA_KEY] = byNameOrSaved.boneId
          this.boneToId.set(bone, byNameOrSaved.boneId)
          this.idToBone.set(byNameOrSaved.boneId, bone)
          return byNameOrSaved.boneId
        }
        const existingBone = this.find_bone_by_name_or_id(bone.name)
        if (existingBone !== undefined) {
          const existingId = this.boneToId.get(existingBone)!
          bone.userData[BONE_ID_USERDATA_KEY] = existingId
          this.boneToId.set(bone, existingId)
          return existingId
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
