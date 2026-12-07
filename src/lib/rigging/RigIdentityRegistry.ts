import { Bone, type Skeleton, type SkinnedMesh } from 'three'
import {
  type BoneIdentityRecord,
  type RigIdentityData,
  type SkinBindingIdentityRecord,
  type SkinBindSignature,
  type SkinGeometrySignature,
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

type Vec3 = [number, number, number]

export function measure_skin_geometry (mesh: SkinnedMesh): SkinGeometrySignature | undefined {
  const position = mesh.geometry.getAttribute('position')
  if (position === undefined || position.count === 0) return undefined
  const read = (i: number): Vec3 => [position.getX(i), position.getY(i), position.getZ(i)]
  const sum: Vec3 = [0, 0, 0]
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < position.count; i++) {
    read(i).forEach((value, axis) => {
      sum[axis] += value
      min[axis] = Math.min(min[axis], value)
      max[axis] = Math.max(max[axis], value)
    })
  }
  const centroid = sum.map((value) => value / position.count) as Vec3
  const squares: Vec3 = [0, 0, 0]
  for (let i = 0; i < position.count; i++) read(i).forEach((value, axis) => { squares[axis] += (value - centroid[axis]) ** 2 })
  return { vertexCount: position.count, centroid, min, max, spread: squares.map((value) => Math.sqrt(value / position.count)) as Vec3 }
}

export function measure_skin_bind (mesh: SkinnedMesh): SkinBindSignature {
  const inverses = mesh.skeleton.boneInverses
  const meanInverseBind = new Array<number>(16).fill(0)
  for (const matrix of inverses) matrix.elements.forEach((value, i) => { meanInverseBind[i] += value / inverses.length })
  return { bindMatrix: Array.from(mesh.bindMatrix.elements), meanInverseBind }
}

type Evidence = 'match' | 'mismatch' | 'unknown'

/** Tolerant to float32 round trips, but not to a clothing layer offset by a millimetre. */
function compare_geometry (a: SkinGeometrySignature | undefined, b: SkinGeometrySignature | undefined): Evidence {
  if (a === undefined || b === undefined) return 'unknown'
  if (a.vertexCount !== b.vertexCount) return 'mismatch'
  const tolerance = 1e-5 * Math.max(Math.hypot(...a.max.map((value, axis) => value - a.min[axis])), 1e-3)
  const fields = ['centroid', 'min', 'max', 'spread'] as const
  return fields.every((field) => a[field].every((value, axis) => Math.abs(value - b[field][axis]) <= tolerance))
    ? 'match'
    : 'mismatch'
}

function compare_bind (a: SkinBindSignature | undefined, b: SkinBindSignature | undefined): Evidence {
  if (a === undefined || b === undefined) return 'unknown'
  const close = (x: number[], y: number[]): boolean =>
    x.length === y.length && x.every((value, i) => Math.abs(value - y[i]) <= 1e-5 * Math.max(1, Math.abs(value)))
  return close(a.bindMatrix, b.bindMatrix) && close(a.meanInverseBind, b.meanInverseBind) ? 'match' : 'mismatch'
}

export function collect_skin_bones (meshes: SkinnedMesh[]): Set<Bone> {
  const bones = new Set<Bone>()
  for (const mesh of meshes) {
    for (const joint of mesh.skeleton.bones) {
      let bone: Bone | null = joint
      while (bone !== null && !bones.has(bone)) {
        bones.add(bone)
        bone = bone.parent instanceof Bone ? bone.parent : null
      }
    }
  }
  return bones
}

/**
 * Maintains stable persistent identities for rigs, bones, and per-mesh skin bindings.
 * Runtime Three.js UUIDs and raw joint array indices are never used as persistent IDs.
 */
export interface BoneIdentityReview {
  bone: Bone
  duplicateId?: string
  candidates: Array<{ boneId: string, name: string, confidence: number }>
}

export class RigIdentityRegistry {
  private readonly rigId: string
  private readonly skeletonType: string
  private readonly boneToId = new Map<Bone, string>()
  private readonly idToBone = new Map<string, Bone>()
  private readonly exportNameMap = new Map<string, string>()
  private reviews: BoneIdentityReview[] = []
  private readonly decisions = new WeakMap<Bone, string>()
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
    const influence = this.collect_bone_influence(skinnedMeshes)
    const allBones = Array.from(new Set([...skeleton.bones, ...collect_skin_bones(skinnedMeshes)]))
    const boneSet = new Set(allBones)
    const savedById = new Map((savedRigData?.bones ?? []).map((b) => [b.boneId, b]))
    const previousIds = new Map(Array.from(this.boneToId).filter(([bone]) => !this.reviews.some((review) => review.bone === bone)))
    this.boneToId.clear()
    this.idToBone.clear()
    this.reviews = []

    const assign = (bone: Bone, id: string): void => {
      if (this.idToBone.has(id)) throw new Error(`Duplicate bone identity "${id}" in rig "${this.rigId}".`)
      this.boneToId.set(bone, id)
      this.idToBone.set(id, bone)
    }
    const claims = new Map<string, Bone[]>()
    for (const bone of allBones) {
      const confirmed = this.decisions.get(bone)
      if (confirmed !== undefined) {
        assign(bone, confirmed)
        continue
      }
      const id = previousIds.get(bone) ?? bone.userData[BONE_ID_USERDATA_KEY]
      if (typeof id === 'string') claims.set(id, [...(claims.get(id) ?? []), bone])
    }
    const disputed = new Map<Bone, string>()
    for (const [id, bones] of claims) {
      if (bones.length === 1 && !this.idToBone.has(id)) assign(bones[0], id)
      else for (const bone of bones) disputed.set(bone, id)
    }

    const savedChildren = new Map<string, BoneIdentityRecord[]>()
    for (const record of savedById.values()) {
      if (record.parentBoneId === null) continue
      const children = savedChildren.get(record.parentBoneId) ?? []
      children.push(record)
      savedChildren.set(record.parentBoneId, children)
    }
    const pending = new Set(allBones.filter((bone) => !this.boneToId.has(bone)))
    while (pending.size > 0) {
      const siblings = Array.from(pending).filter((bone) => !pending.has(bone.parent as Bone))
      const ranked = new Map(siblings.map((bone) => {
        const parent = boneSet.has(bone.parent as Bone) ? bone.parent as Bone : null
        const parentId = parent === null ? null : this.boneToId.get(parent)
        const transform = read_bone_transform(bone)
        const children = bone.children.filter((child) => boneSet.has(child as Bone)) as Bone[]
        const childLengths = children.map((child) => child.position.length()).sort((a, b) => a - b)
        const duplicate = disputed.get(bone)
        const candidates = Array.from(savedById.values()).filter((record) => !this.idToBone.has(record.boneId))
          .flatMap((record) => {
            const nameMatches = [record.name, record.exportName, savedRigData?.exportNameMap[record.boneId]].includes(bone.name)
            const parentMatches = record.parentBoneId === parentId
            const rest = record.restLocalTransform
            const distance = Math.hypot(...rest.position.map((value, i) => value - transform.position[i]))
            if (!nameMatches && distance >= 1e-3 && disputed.get(bone) !== record.boneId) return []
            const rotation = Math.min(1, Math.abs(rest.rotation.reduce((sum, value, i) => sum + value * transform.rotation[i], 0)))
            const scale = Math.max(0, 1 - Math.hypot(...rest.scale.map((value, i) => value - transform.scale[i])))
            const position = Math.max(0, 1 - distance / 1e-3)
            const lengths = (savedChildren.get(record.boneId) ?? []).map((child) => Math.hypot(...child.restLocalTransform.position)).sort((a, b) => a - b)
            const neighbors = lengths.length === childLengths.length
              ? Math.max(0, 1 - lengths.reduce((sum, length, i) => sum + Math.abs(length - childLengths[i]) / Math.max(length, childLengths[i], 1e-3), 0) / Math.max(1, lengths.length))
              : 0
            const length = Math.max(0, 1 - Math.abs(Math.hypot(...rest.position) - bone.position.length()) / Math.max(Math.hypot(...rest.position), bone.position.length(), 1e-3))
            const currentInfluence = influence.get(bone) ?? 0
            const weight = record.meshInfluence === undefined ? 0.5 : 1 - Math.abs(record.meshInfluence - currentInfluence) / Math.max(record.meshInfluence, currentInfluence, 1e-6)
            const confidence = 0.30 * Number(parentMatches) + 0.20 * Number(nameMatches) +
              0.20 * position + 0.07 * rotation + 0.04 * scale + 0.08 * neighbors + 0.05 * length + 0.06 * weight
            return [{ boneId: record.boneId, name: record.name, confidence }]
          })
        if (duplicate !== undefined && !this.idToBone.has(duplicate) && !savedById.has(duplicate)) {
          candidates.push({ boneId: duplicate, name: 'Existing embedded identity', confidence: 0 })
        }
        candidates.sort((a, b) => b.confidence - a.confidence)
        return [bone, candidates] as const
      }))
      for (const [bone, candidates] of ranked) {
        pending.delete(bone)
        const best = candidates[0]
        const contested = best !== undefined && Array.from(ranked).some(([other, options]) =>
          other !== bone && options.some((candidate) => candidate.boneId === best.boneId &&
            candidate.confidence >= best.confidence - 0.1 && candidate.confidence >= (options[0]?.confidence ?? 0) - 0.1))
        if (!disputed.has(bone) && best !== undefined && best.confidence >= 0.72 &&
          best.confidence - (candidates[1]?.confidence ?? 0) >= 0.1 && !contested &&
          !this.idToBone.has(best.boneId)) {
          assign(bone, best.boneId)
        } else {
          const reserved = new Set([...savedById.keys(), ...claims.keys()])
          assign(bone, this.create_stable_bone_id(bone.name, allBones.indexOf(bone), reserved))
          if (best !== undefined || disputed.has(bone)) {
            this.reviews.push({ bone, candidates, duplicateId: disputed.get(bone) })
          }
        }
      }
    }

    const previousExportNames = new Map(this.exportNameMap)
    this.exportNameMap.clear()
    for (const [bone, id] of this.boneToId) {
      const saved = savedById.get(id)
      if (!this.reviews.some((review) => review.bone === bone)) bone.userData[BONE_ID_USERDATA_KEY] = id
      if (saved !== undefined && bone.userData[BONE_ROLE_USERDATA_KEY] === undefined) {
        bone.userData[BONE_ROLE_USERDATA_KEY] = saved.role
      }
      this.exportNameMap.set(id, previousExportNames.get(id) ?? savedRigData?.exportNameMap[id] ?? saved?.exportName ?? bone.name)
    }
    this.register_skins(skinnedMeshes, savedRigData?.skins ?? [], this.reviews.length === 0)

    const bones: BoneIdentityRecord[] = allBones.map((bone) => {
      const boneId = this.boneToId.get(bone)!
      const parentBone = bone.parent !== null && boneSet.has(bone.parent as Bone)
        ? bone.parent as Bone
        : null
      const parentBoneId = parentBone !== null ? (this.boneToId.get(parentBone) ?? null) : null
      const role = this.resolve_bone_role(bone, influence.has(bone))

      return {
        boneId,
        name: bone.name,
        parentBoneId,
        role,
        meshInfluence: influence.get(bone) ?? 0,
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

  public get_registered_bones (): Bone[] {
    return Array.from(this.idToBone.values())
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

  public get_pending_reviews (): readonly BoneIdentityReview[] {
    return this.reviews
  }

  public reconcile (bone: Bone, savedId: string | null): boolean {
    const review = this.reviews.find((entry) => entry.bone === bone)
    if (review === undefined) return false
    if (savedId !== null && (!review.candidates.some((candidate) => candidate.boneId === savedId) ||
      this.idToBone.has(savedId) || this.reviews.some((entry) => this.decisions.get(entry.bone) === savedId))) return false
    this.decisions.set(bone, savedId ?? this.boneToId.get(bone)!)
    return true
  }

  /**
   * Gives each skinned mesh a persistent skin ID. A saved skin is a candidate only when it binds the
   * same joints and the mesh carries real evidence of being it: its name, its geometry, or its
   * topology when the saved geometry does not contradict that. Clothing cut from one base mesh shares
   * topology, so geometry outranks a name and bind transforms separate otherwise identical meshes.
   * Geometry and bind mismatches never reject a name match on their own, since load-time cleanup can
   * rescale every mesh of a model at once.
   */
  private register_skins (meshes: SkinnedMesh[], saved: SkinBindingIdentityRecord[], persist: boolean): void {
    this.skinBindings.clear()
    const reserved = new Set(saved.map((skin) => skin.skinId))
    const bindings = meshes.map((mesh) => {
      const position = mesh.geometry.getAttribute('position')
      const index = mesh.geometry.index
      const jointBoneIds = mesh.skeleton.bones.map((bone) => this.boneToId.get(bone)!)
      let topologyHash = 0x811c9dc5
      // Hash connectivity while tolerating glTF's choice of integer component type.
      if (index !== null) {
        for (let i = 0; i < index.count; i++) topologyHash = Math.imul(topologyHash ^ index.getX(i), 0x01000193)
      }
      const meshTopology = position === undefined ? undefined : `${position.count}:${index?.count ?? 0}:${topologyHash >>> 0}`
      return {
        mesh,
        jointBoneIds,
        meshTopology,
        meshGeometry: measure_skin_geometry(mesh),
        bindSignature: measure_skin_bind(mesh),
        existingId: mesh.userData.m2mSkinId as string | undefined
      }
    })
    const exact = new Set(bindings.flatMap(({ existingId }) => typeof existingId === 'string' ? [existingId] : []))
    const matches = bindings.map(({ mesh, jointBoneIds, meshTopology, meshGeometry, bindSignature }) => {
      const joints = new Set(jointBoneIds)
      return saved.filter((skin) => !exact.has(skin.skinId) &&
        skin.jointBoneIds.length === jointBoneIds.length &&
        skin.jointBoneIds.every((id) => joints.has(id)))
        .flatMap((skin) => {
          const name = mesh.name !== '' && skin.meshName === mesh.name
          const topology = meshTopology !== undefined && skin.meshTopology === meshTopology
          const geometry = compare_geometry(meshGeometry, skin.meshGeometry)
          const bind = compare_bind(bindSignature, skin.bindSignature)
          if (!name && geometry !== 'match' && !(topology && geometry === 'unknown')) return []
          const score = 2 * Number(name) + Number(topology) + 3 * Number(geometry === 'match') +
            (bind === 'match' ? 2 : bind === 'mismatch' ? -2 : 0)
          return [{ skin, score }]
        })
        .sort((a, b) => b.score - a.score)
    })
    bindings.forEach(({ mesh, jointBoneIds, meshTopology, meshGeometry, bindSignature, existingId }, index) => {
      const best = matches[index][0]
      let skinId = typeof existingId === 'string' && bindings.filter((entry) => entry.existingId === existingId).length === 1
        ? existingId
        : undefined
      if (skinId === undefined && best !== undefined && best.score > (matches[index][1]?.score ?? -Infinity) &&
        !matches.some((options, i) => i !== index && options.some((candidate) =>
          candidate.skin.skinId === best.skin.skinId && candidate.score >= best.score))) {
        skinId = best.skin.skinId
      }
      if (skinId === undefined) {
        const base = `skin_${mesh.name.replace(/[^a-z0-9]+/gi, '_') || 'mesh'}`
        skinId = base
        let suffix = 1
        while (reserved.has(skinId) || exact.has(skinId) || this.skinBindings.has(skinId)) skinId = `${base}_${suffix++}`
      }
      if (persist) mesh.userData.m2mSkinId = skinId
      mesh.userData.m2mRigId = this.rigId
      this.skinBindings.set(skinId, {
        skinId,
        meshName: mesh.name,
        meshTopology,
        meshGeometry,
        bindSignature,
        jointBoneIds,
        inverseBindMatricesCount: mesh.skeleton.boneInverses.length
      })
    })
  }

  private collect_bone_influence (meshes: SkinnedMesh[]): Map<Bone, number> {
    const weighted = new Map<Bone, number>()
    for (const mesh of meshes) {
      const skinIndex = mesh.geometry.getAttribute('skinIndex')
      const skinWeight = mesh.geometry.getAttribute('skinWeight')
      if (skinIndex === undefined || skinWeight === undefined) continue
      for (let v = 0; v < skinIndex.count; v++) {
        for (let slot = 0; slot < 4; slot++) {
          const weight = skinWeight.getComponent(v, slot)
          const bone = mesh.skeleton.bones[Math.round(skinIndex.getComponent(v, slot))]
          if (bone !== undefined && weight > 1e-4) {
            weighted.set(bone, (weighted.get(bone) ?? 0) + weight / skinIndex.count)
          }
        }
      }
    }
    return weighted
  }

  private create_stable_bone_id (boneName: string, fallbackIndex: number, reserved: Set<string>): string {
    const sanitized = boneName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
    const base = sanitized.length > 0 ? `bone_${sanitized}` : `bone_${fallbackIndex}`
    let id = base
    let suffix = 1
    while (reserved.has(id) || this.idToBone.has(id)) id = `${base}_${suffix++}`
    return id
  }
}
