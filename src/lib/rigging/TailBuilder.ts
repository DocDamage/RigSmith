import {
  Bone,
  Float32BufferAttribute,
  Matrix4,
  Quaternion,
  Skeleton,
  type SkinnedMesh,
  Uint16BufferAttribute,
  Vector3
} from 'three'
import { type SecondaryChainDefinition } from '../project/ProjectSchema.ts'
import { RigIdentityRegistry } from './RigIdentityRegistry.ts'

export interface TailBuildOptions {
  parentBone: Bone
  curvePoints: Vector3[]
  segmentCount: number
  influenceRadiusMeters: number
  includeTerminalTipBone: boolean
  chainLabel?: string
}

export interface TopologySnapshot {
  label: string
  skeletonBones: Bone[]
  skeletonInverses: Matrix4[]
  bones: Array<{
    bone: Bone
    parent: Bone | null
    children: Bone[]
    position: Vector3
    quaternion: Quaternion
    scale: Vector3
  }>
  meshSkinBindings: Array<{
    mesh: SkinnedMesh
    skeletonBones: Bone[]
    boneInverses: Matrix4[]
    skinIndices: Float32Array | Uint16Array
    skinWeights: Float32Array
  }>
  chains: SecondaryChainDefinition[]
}

export interface TailBuildResult {
  createdBones: Bone[]
  deformingBoneIds: string[]
  terminalBoneId: string | null
  virtualEndOffset: [number, number, number] | null
  affectedVertexCount: number
  chainDefinition: SecondaryChainDefinition
}

/**
 * Checks whether any mesh vertex lies within `maxDistanceMeters` of the proposed tail curve,
 * enforcing the requirement that tail bones are created only when tail geometry exists.
 */
export function has_tail_geometry_near_curve (
  meshes: SkinnedMesh[],
  curvePoints: Vector3[],
  maxDistanceMeters: number
): boolean {
  if (curvePoints.length < 2 || meshes.length === 0) {
    return false
  }
  const thresholdSq = maxDistanceMeters * maxDistanceMeters
  const pos = new Vector3()
  const closest = new Vector3()
  for (const mesh of meshes) {
    mesh.updateMatrixWorld(true)
    const positionAttr = mesh.geometry.getAttribute('position')
    if (positionAttr === undefined) {
      continue
    }
    for (let i = 0; i < positionAttr.count; i++) {
      pos.fromBufferAttribute(positionAttr, i).applyMatrix4(mesh.matrixWorld)
      for (let s = 0; s < curvePoints.length - 1; s++) {
        closest_point_on_segment(pos, curvePoints[s], curvePoints[s + 1], closest)
        if (pos.distanceToSquared(closest) <= thresholdSq) {
          return true
        }
      }
    }
  }
  return false
}

function closest_point_on_segment (p: Vector3, a: Vector3, b: Vector3, out: Vector3): Vector3 {
  const ab = new Vector3().subVectors(b, a)
  const lenSq = ab.lengthSq()
  if (lenSq <= 1e-10) {
    return out.copy(a)
  }
  const t = Math.max(0, Math.min(1, new Vector3().subVectors(p, a).dot(ab) / lenSq))
  return out.copy(a).addScaledVector(ab, t)
}

function sample_polyline (points: Vector3[], count: number): Vector3[] {
  if (points.length < 2 || count < 1) {
    return []
  }
  const cumulative: number[] = [0]
  for (let i = 1; i < points.length; i++) {
    cumulative.push(cumulative[i - 1] + points[i].distanceTo(points[i - 1]))
  }
  const totalLen = cumulative[cumulative.length - 1]
  if (totalLen <= 1e-6) {
    return []
  }

  const samples: Vector3[] = []
  for (let i = 0; i <= count; i++) {
    const targetDist = (i / count) * totalLen
    let seg = 0
    while (seg < cumulative.length - 2 && cumulative[seg + 1] < targetDist) {
      seg++
    }
    const segStart = cumulative[seg]
    const segLen = Math.max(1e-6, cumulative[seg + 1] - segStart)
    const alpha = Math.max(0, Math.min(1, (targetDist - segStart) / segLen))
    samples.push(new Vector3().lerpVectors(points[seg], points[seg + 1], alpha))
  }
  return samples
}

/**
 * Manages reversible tail bone creation, resampling, deletion, reparenting, and
 * region-limited skin weighting across one or more SkinnedMeshes.
 */
export class TailBuilder {
  private readonly undoStack: TopologySnapshot[] = []
  private readonly redoStack: TopologySnapshot[] = []
  private chains: SecondaryChainDefinition[] = []

  public get_chains (): SecondaryChainDefinition[] {
    return this.chains.map((c) => ({ ...c, boneIds: [...c.boneIds], colliders: [...c.colliders] }))
  }

  public set_chains (chains: SecondaryChainDefinition[]): void {
    this.chains = chains.map((c) => ({ ...c, boneIds: [...c.boneIds], colliders: [...c.colliders] }))
  }

  public can_undo (): boolean {
    return this.undoStack.length > 0
  }

  public can_redo (): boolean {
    return this.redoStack.length > 0
  }

  public create_tail (
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry,
    options: TailBuildOptions
  ): TailBuildResult {
    if (options.segmentCount < 1) {
      throw new Error('Tail segmentCount must be >= 1.')
    }
    if (!has_tail_geometry_near_curve(meshes, options.curvePoints, options.influenceRadiusMeters)) {
      throw new Error('No tail geometry found near the specified curve within influence radius.')
    }

    this.push_undo_snapshot('create_tail', skeleton, meshes)

    const samples = sample_polyline(options.curvePoints, options.segmentCount)
    const createdBones: Bone[] = []
    const deformingBones: Bone[] = []
    let currentParent = options.parentBone
    currentParent.updateMatrixWorld(true)

    for (let i = 0; i < options.segmentCount; i++) {
      const bone = new Bone()
      bone.name = `tail_${String(i + 1).padStart(2, '0')}`
      bone.userData.m2mBoneRole = 'deforming'

      const parentInvWorld = new Matrix4().copy(currentParent.matrixWorld).invert()
      const localPos = samples[i].clone().applyMatrix4(parentInvWorld)
      bone.position.copy(localPos)
      currentParent.add(bone)
      bone.updateMatrixWorld(true)

      createdBones.push(bone)
      deformingBones.push(bone)
      currentParent = bone
    }

    let terminalBone: Bone | null = null
    let virtualEndOffset: [number, number, number] | null = null
    const lastSample = samples[samples.length - 1]
    const lastParentInv = new Matrix4().copy(currentParent.matrixWorld).invert()
    const tipLocal = lastSample.clone().applyMatrix4(lastParentInv)

    if (options.includeTerminalTipBone) {
      terminalBone = new Bone()
      terminalBone.name = 'tail_tip'
      terminalBone.userData.m2mBoneRole = 'terminal-unweighted'
      terminalBone.position.copy(tipLocal)
      currentParent.add(terminalBone)
      terminalBone.updateMatrixWorld(true)
      createdBones.push(terminalBone)
    } else {
      virtualEndOffset = [tipLocal.x, tipLocal.y, tipLocal.z]
    }

    // Add newly created bones to shared skeleton & each mesh binding independently
    this.append_bones_to_bindings(skeleton, meshes, createdBones)

    // Region-limited skin weighting: only vertices inside influenceRadiusMeters get tail weights
    const affectedVertexCount = this.apply_region_weights(
      meshes,
      deformingBones,
      samples,
      options.influenceRadiusMeters
    )

    registry.register_skeleton(skeleton, meshes)
    const deformingBoneIds = deformingBones.map((b) => registry.get_bone_id(b)!)
    const terminalBoneId = terminalBone !== null ? (registry.get_bone_id(terminalBone) ?? null) : null

    const chainDefinition: SecondaryChainDefinition = {
      chainId: `chain_${Math.random().toString(36).slice(2, 9)}`,
      label: options.chainLabel ?? 'Tail',
      boneIds: deformingBoneIds,
      terminalBoneId,
      virtualEndOffset,
      role: 'cosmetic',
      damping: 0.15,
      stiffness: 0.35,
      worldDamping: 0.1,
      drag: 0.25,
      gravity: [0, -0.4, 0],
      wind: [0, 0, 0],
      radiusMeters: Math.max(0.03, options.influenceRadiusMeters * 0.25),
      maxAngleRadians: Math.PI * 0.45,
      preserveSegmentLengths: true,
      colliders: [],
      resetOnTeleport: true,
      deliberateActionBlendDown: true
    }

    this.chains.push(chainDefinition)
    return {
      createdBones,
      deformingBoneIds,
      terminalBoneId,
      virtualEndOffset,
      affectedVertexCount,
      chainDefinition
    }
  }

  public delete_tail (
    chainId: string,
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry
  ): boolean {
    const chainIdx = this.chains.findIndex((c) => c.chainId === chainId)
    if (chainIdx === -1) {
      return false
    }
    const chain = this.chains[chainIdx]
    const boneIdsToRemove = new Set<string>(chain.boneIds)
    if (chain.terminalBoneId !== null) {
      boneIdsToRemove.add(chain.terminalBoneId)
    }

    this.push_undo_snapshot('delete_tail', skeleton, meshes)

    const bonesToRemove = new Set<Bone>()
    for (const id of boneIdsToRemove) {
      const b = registry.get_bone_by_id(id)
      if (b !== undefined) {
        bonesToRemove.add(b)
      }
    }

    // Zero out weights referencing removed bones & renormalize remaining body weights
    for (const mesh of meshes) {
      const removedIndices = new Set<number>()
      mesh.skeleton.bones.forEach((bone, idx) => {
        if (bonesToRemove.has(bone)) {
          removedIndices.add(idx)
        }
      })

      if (removedIndices.size > 0) {
        this.strip_bone_weights_and_rebind(mesh, bonesToRemove, removedIndices)
      }
    }

    for (const bone of bonesToRemove) {
      bone.parent?.remove(bone)
      const skelIdx = skeleton.bones.indexOf(bone)
      if (skelIdx !== -1) {
        skeleton.bones.splice(skelIdx, 1)
        skeleton.boneInverses.splice(skelIdx, 1)
      }
    }

    this.chains.splice(chainIdx, 1)
    registry.register_skeleton(skeleton, meshes)
    return true
  }

  public resample_tail (
    chainId: string,
    newSegmentCount: number,
    curvePoints: Vector3[],
    influenceRadiusMeters: number,
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry
  ): TailBuildResult {
    const existing = this.chains.find((c) => c.chainId === chainId)
    if (existing === undefined) {
      throw new Error(`Unknown tail chainId: ${chainId}`)
    }
    const firstBone = registry.get_bone_by_id(existing.boneIds[0])
    const parentBone = (firstBone?.parent as Bone | null) ?? skeleton.bones[0]
    const includeTerminal = existing.terminalBoneId !== null

    this.delete_tail(chainId, skeleton, meshes, registry)
    return this.create_tail(skeleton, meshes, registry, {
      parentBone,
      curvePoints,
      segmentCount: newSegmentCount,
      influenceRadiusMeters,
      includeTerminalTipBone: includeTerminal,
      chainLabel: existing.label
    })
  }

  public reparent_tail (
    chainId: string,
    newParentBone: Bone,
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry
  ): boolean {
    const existing = this.chains.find((c) => c.chainId === chainId)
    if (existing === undefined || existing.boneIds.length === 0) {
      return false
    }
    const rootTailBone = registry.get_bone_by_id(existing.boneIds[0])
    if (rootTailBone === undefined) {
      return false
    }

    this.push_undo_snapshot('reparent_tail', skeleton, meshes)

    rootTailBone.updateMatrixWorld(true)
    newParentBone.updateMatrixWorld(true)
    const worldPos = rootTailBone.getWorldPosition(new Vector3())
    const worldQuat = rootTailBone.getWorldQuaternion(new Quaternion())

    newParentBone.attach(rootTailBone)
    const invParent = new Matrix4().copy(newParentBone.matrixWorld).invert()
    const localPos = worldPos.clone().applyMatrix4(invParent)
    rootTailBone.position.copy(localPos)
    const parentWorldQuat = newParentBone.getWorldQuaternion(new Quaternion())
    rootTailBone.quaternion.copy(parentWorldQuat.invert().multiply(worldQuat))
    rootTailBone.updateMatrixWorld(true)

    registry.register_skeleton(skeleton, meshes)
    return true
  }

  public undo (skeleton: Skeleton, meshes: SkinnedMesh[], registry: RigIdentityRegistry): boolean {
    const snapshot = this.undoStack.pop()
    if (snapshot === undefined) {
      return false
    }
    this.redoStack.push(this.capture_snapshot('redo', skeleton, meshes))
    this.restore_snapshot(snapshot, skeleton, meshes, registry)
    return true
  }

  public redo (skeleton: Skeleton, meshes: SkinnedMesh[], registry: RigIdentityRegistry): boolean {
    const snapshot = this.redoStack.pop()
    if (snapshot === undefined) {
      return false
    }
    this.undoStack.push(this.capture_snapshot('undo', skeleton, meshes))
    this.restore_snapshot(snapshot, skeleton, meshes, registry)
    return true
  }

  private push_undo_snapshot (label: string, skeleton: Skeleton, meshes: SkinnedMesh[]): void {
    this.undoStack.push(this.capture_snapshot(label, skeleton, meshes))
    this.redoStack.length = 0
  }

  private capture_snapshot (label: string, skeleton: Skeleton, meshes: SkinnedMesh[]): TopologySnapshot {
    const allBones = new Set<Bone>(skeleton.bones)
    for (const m of meshes) {
      for (const b of m.skeleton.bones) {
        allBones.add(b)
      }
    }

    return {
      label,
      skeletonBones: [...skeleton.bones],
      skeletonInverses: skeleton.boneInverses.map((matrix) => matrix.clone()),
      bones: Array.from(allBones).map((bone) => ({
        bone,
        parent: bone.parent instanceof Bone ? bone.parent : null,
        children: bone.children.filter((c): c is Bone => c instanceof Bone),
        position: bone.position.clone(),
        quaternion: bone.quaternion.clone(),
        scale: bone.scale.clone()
      })),
      meshSkinBindings: meshes.map((mesh) => {
        const idxAttr = mesh.geometry.getAttribute('skinIndex')
        const wtAttr = mesh.geometry.getAttribute('skinWeight')
        return {
          mesh,
          skeletonBones: [...mesh.skeleton.bones],
          boneInverses: mesh.skeleton.boneInverses.map((m) => m.clone()),
          skinIndices: idxAttr !== undefined ? new Float32Array(idxAttr.array as ArrayLike<number>) : new Float32Array(0),
          skinWeights: wtAttr !== undefined ? new Float32Array(wtAttr.array as ArrayLike<number>) : new Float32Array(0)
        }
      }),
      chains: this.chains.map((c) => ({ ...c, boneIds: [...c.boneIds], colliders: [...c.colliders] }))
    }
  }

  private restore_snapshot (
    snapshot: TopologySnapshot,
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry
  ): void {
    const originalBones = new Set(snapshot.bones.map((entry) => entry.bone))
    for (const bone of skeleton.bones) {
      if (!originalBones.has(bone)) bone.removeFromParent()
    }
    for (const entry of snapshot.bones) {
      entry.bone.parent?.remove(entry.bone)
    }
    for (const entry of snapshot.bones) {
      entry.bone.position.copy(entry.position)
      entry.bone.quaternion.copy(entry.quaternion)
      entry.bone.scale.copy(entry.scale)
      if (entry.parent !== null) {
        entry.parent.add(entry.bone)
      }
    }

    skeleton.bones = [...snapshot.skeletonBones]
    skeleton.boneInverses = snapshot.skeletonInverses.map((matrix) => matrix.clone())
    skeleton.bones.forEach((b) => { b.updateMatrixWorld(true) })

    for (const binding of snapshot.meshSkinBindings) {
      const rebuilt = new Skeleton(binding.skeletonBones, binding.boneInverses)
      binding.mesh.bind(rebuilt, binding.mesh.bindMatrix)
      if (binding.skinIndices.length > 0) {
        binding.mesh.geometry.setAttribute('skinIndex', new Uint16BufferAttribute(binding.skinIndices, 4))
      }
      if (binding.skinWeights.length > 0) {
        binding.mesh.geometry.setAttribute('skinWeight', new Float32BufferAttribute(binding.skinWeights, 4))
      }
    }

    this.chains = snapshot.chains.map((c) => ({ ...c, boneIds: [...c.boneIds], colliders: [...c.colliders] }))
    registry.register_skeleton(skeleton, meshes)
  }

  private append_bones_to_bindings (skeleton: Skeleton, meshes: SkinnedMesh[], newBones: Bone[]): void {
    for (const bone of newBones) {
      bone.updateMatrixWorld(true)
      const inv = new Matrix4().copy(bone.matrixWorld).invert()
      if (!skeleton.bones.includes(bone)) {
        skeleton.bones.push(bone)
        skeleton.boneInverses.push(inv.clone())
      }
      for (const mesh of meshes) {
        if (!mesh.skeleton.bones.includes(bone)) {
          mesh.skeleton.bones.push(bone)
          mesh.skeleton.boneInverses.push(inv.clone())
        }
      }
    }
  }

  private apply_region_weights (
    meshes: SkinnedMesh[],
    deformingBones: Bone[],
    samples: Vector3[],
    influenceRadiusMeters: number
  ): number {
    let affected = 0
    const vPos = new Vector3()
    const closest = new Vector3()
    const bonePositions = deformingBones.map((b) => b.getWorldPosition(new Vector3()))

    for (const mesh of meshes) {
      mesh.updateMatrixWorld(true)
      const posAttr = mesh.geometry.getAttribute('position')
      let idxAttr = mesh.geometry.getAttribute('skinIndex')
      let wtAttr = mesh.geometry.getAttribute('skinWeight')
      if (posAttr === undefined) {
        continue
      }
      if (idxAttr === undefined) {
        idxAttr = new Uint16BufferAttribute(new Uint16Array(posAttr.count * 4), 4)
        mesh.geometry.setAttribute('skinIndex', idxAttr)
      }
      if (wtAttr === undefined) {
        wtAttr = new Float32BufferAttribute(new Float32Array(posAttr.count * 4), 4)
        mesh.geometry.setAttribute('skinWeight', wtAttr)
      }

      const tailBoneJointIndices = deformingBones.map((b) => mesh.skeleton.bones.indexOf(b))

      for (let v = 0; v < posAttr.count; v++) {
        vPos.fromBufferAttribute(posAttr, v).applyMatrix4(mesh.matrixWorld)
        let minDist = Infinity
        for (let s = 0; s < samples.length - 1; s++) {
          closest_point_on_segment(vPos, samples[s], samples[s + 1], closest)
          minDist = Math.min(minDist, vPos.distanceTo(closest))
        }
        if (minDist > influenceRadiusMeters) {
          // Body vertex outside tail region: strictly preserve existing weights
          continue
        }

        // Smooth falloff blend inside tail radius so body boundary stays smooth while core tail is 100% tail-bound
        const tailAlpha = Math.max(0, Math.min(1, 1 - Math.pow(minDist / influenceRadiusMeters, 2)))
        const candidates = tailBoneJointIndices
          .map((jointIdx, bi) => {
            const d = Math.max(1e-4, vPos.distanceTo(bonePositions[bi]))
            return { jointIdx, score: 1 / (d * d) }
          })
          .filter((c) => c.jointIdx >= 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 4)

        if (candidates.length === 0) {
          continue
        }

        const scoreSum = candidates.reduce((acc, c) => acc + c.score, 0)
        // Blend with existing weights only near boundary (tailAlpha < 0.7), otherwise full tail ownership
        if (tailAlpha >= 0.7) {
          for (let k = 0; k < 4; k++) {
            const c = candidates[k]
            idxAttr.setComponent(v, k, c !== undefined ? c.jointIdx : 0)
            wtAttr.setComponent(v, k, c !== undefined ? c.score / scoreSum : 0)
          }
        } else {
          const existingPairs: Array<{ jointIdx: number, weight: number }> = []
          for (let k = 0; k < 4; k++) {
            const w = wtAttr.getComponent(v, k)
            if (w > 1e-5) {
              existingPairs.push({
                jointIdx: Math.round(idxAttr.getComponent(v, k)),
                weight: w * (1 - tailAlpha)
              })
            }
          }
          for (const c of candidates) {
            existingPairs.push({
              jointIdx: c.jointIdx,
              weight: (c.score / scoreSum) * tailAlpha
            })
          }
          const combined = new Map<number, number>()
          for (const p of existingPairs) {
            combined.set(p.jointIdx, (combined.get(p.jointIdx) ?? 0) + p.weight)
          }
          const top4 = Array.from(combined.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 4)
          const sum4 = Math.max(1e-6, top4.reduce((acc, [, w]) => acc + w, 0))
          for (let k = 0; k < 4; k++) {
            const entry = top4[k]
            idxAttr.setComponent(v, k, entry !== undefined ? entry[0] : 0)
            wtAttr.setComponent(v, k, entry !== undefined ? entry[1] / sum4 : 0)
          }
        }
        affected++
      }

      idxAttr.needsUpdate = true
      wtAttr.needsUpdate = true
    }

    return affected
  }

  private strip_bone_weights_and_rebind (
    mesh: SkinnedMesh,
    bonesToRemove: Set<Bone>,
    removedIndices: Set<number>
  ): void {
    const idxAttr = mesh.geometry.getAttribute('skinIndex')
    const wtAttr = mesh.geometry.getAttribute('skinWeight')

    const oldBones = mesh.skeleton.bones
    const oldInverses = mesh.skeleton.boneInverses
    const newBones: Bone[] = []
    const newInverses: Matrix4[] = []
    const oldToNew = new Map<number, number>()

    oldBones.forEach((b, oldIdx) => {
      if (!bonesToRemove.has(b)) {
        oldToNew.set(oldIdx, newBones.length)
        newBones.push(b)
        newInverses.push(oldInverses[oldIdx]?.clone() ?? new Matrix4())
      }
    })

    if (idxAttr !== undefined && wtAttr !== undefined) {
      for (let v = 0; v < idxAttr.count; v++) {
        let keptSum = 0
        const kept: Array<{ idx: number, w: number }> = []
        for (let k = 0; k < 4; k++) {
          const oldIdx = Math.round(idxAttr.getComponent(v, k))
          const w = wtAttr.getComponent(v, k)
          if (!removedIndices.has(oldIdx) && w > 1e-5) {
            const mapped = oldToNew.get(oldIdx)
            if (mapped !== undefined) {
              kept.push({ idx: mapped, w })
              keptSum += w
            }
          }
        }
        if (kept.length === 0) {
          idxAttr.setXYZW(v, 0, 0, 0, 0)
          wtAttr.setXYZW(v, 1, 0, 0, 0)
        } else {
          const invSum = keptSum > 1e-6 ? 1 / keptSum : 1
          for (let k = 0; k < 4; k++) {
            const entry = kept[k]
            idxAttr.setComponent(v, k, entry !== undefined ? entry.idx : 0)
            wtAttr.setComponent(v, k, entry !== undefined ? entry.w * invSum : 0)
          }
        }
      }
      idxAttr.needsUpdate = true
      wtAttr.needsUpdate = true
    }

    const rebuilt = new Skeleton(newBones, newInverses)
    mesh.bind(rebuilt, mesh.bindMatrix)
  }
}
