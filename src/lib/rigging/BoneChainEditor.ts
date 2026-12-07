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
import { RigIdentityRegistry } from './RigIdentityRegistry.ts'

interface EditorTopologySnapshot {
  label: string
  bones: Array<{
    bone: Bone
    parent: Bone | null
    position: Vector3
    quaternion: Quaternion
    scale: Vector3
  }>
  skeletonBones: Bone[]
  skeletonInverses: Matrix4[]
  meshSkinBindings: Array<{
    mesh: SkinnedMesh
    skeletonBones: Bone[]
    boneInverses: Matrix4[]
    skinIndices: Float32Array
    skinWeights: Float32Array
  }>
}

function swap_side_name (name: string): string {
  if (/(_l\b|\.l\b|-l\b)/i.test(name)) {
    return name.replace(/(_l\b|\.l\b|-l\b)/gi, (m) => m[0] + (m[1] === 'L' ? 'R' : 'r'))
  }
  if (/(_r\b|\.r\b|-r\b)/i.test(name)) {
    return name.replace(/(_r\b|\.r\b|-r\b)/gi, (m) => m[0] + (m[1] === 'R' ? 'L' : 'l'))
  }
  if (/^left/i.test(name)) {
    return name.replace(/^left/i, (m) => (m[0] === 'L' ? 'Right' : 'right'))
  }
  if (/^right/i.test(name)) {
    return name.replace(/^right/i, (m) => (m[0] === 'R' ? 'Left' : 'left'))
  }
  return `${name}_mirrored`
}

/**
 * Priority 1: Visual bone-chain editor supporting split, merge, extend, mirror, and reparent
 * with complete undo/redo transactions across hierarchy, bind matrices, and per-mesh skin weights.
 */
export class BoneChainEditor {
  private readonly undoStack: EditorTopologySnapshot[] = []
  private readonly redoStack: EditorTopologySnapshot[] = []

  public can_undo (): boolean {
    return this.undoStack.length > 0
  }

  public can_redo (): boolean {
    return this.redoStack.length > 0
  }

  public get_history_depth (): { undo: number, redo: number } {
    return { undo: this.undoStack.length, redo: this.redoStack.length }
  }

  public split_bone (
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry,
    targetBone: Bone,
    splitRatio: number = 0.5,
    newBoneName?: string
  ): Bone {
    const ratio = Math.max(0.1, Math.min(0.9, splitRatio))
    this.push_undo('split_bone', skeleton, meshes)

    targetBone.updateMatrixWorld(true)
    const childBones = targetBone.children.filter((c): c is Bone => skeleton.bones.includes(c as Bone))
    const primaryChild = childBones[0] ?? null

    let segmentLocal = new Vector3(0, 0.2, 0)
    if (primaryChild !== null) {
      segmentLocal.copy(primaryChild.position)
    } else if (targetBone.parent instanceof Bone) {
      const parentWorld = targetBone.parent.getWorldPosition(new Vector3())
      const boneWorld = targetBone.getWorldPosition(new Vector3())
      const worldDir = boneWorld.sub(parentWorld)
      if (worldDir.lengthSq() > 1e-6) {
        const inv = new Matrix4().copy(targetBone.matrixWorld).invert()
        segmentLocal = worldDir.clone().applyMatrix4(inv).sub(new Vector3().applyMatrix4(inv))
        if (segmentLocal.lengthSq() < 1e-4) segmentLocal.set(0, 0.2, 0)
      }
    }

    const midBone = new Bone()
    midBone.name = newBoneName ?? `${targetBone.name}_mid`
    midBone.userData.m2mBoneRole = 'deforming'
    midBone.position.copy(segmentLocal).multiplyScalar(ratio)
    targetBone.add(midBone)
    midBone.updateMatrixWorld(true)

    for (const child of childBones) {
      const worldPos = child.getWorldPosition(new Vector3())
      const worldQuat = child.getWorldQuaternion(new Quaternion())
      midBone.attach(child)
      const invMid = new Matrix4().copy(midBone.matrixWorld).invert()
      child.position.copy(worldPos.applyMatrix4(invMid))
      const midQuat = midBone.getWorldQuaternion(new Quaternion())
      child.quaternion.copy(midQuat.invert().multiply(worldQuat))
      child.updateMatrixWorld(true)
    }

    this.append_bones_to_bindings(skeleton, meshes, [midBone])

    // Split skin weights on targetBone smoothly between targetBone and midBone along segment
    const boneWorld = targetBone.getWorldPosition(new Vector3())
    const midWorld = midBone.getWorldPosition(new Vector3())
    const segVec = new Vector3().subVectors(midWorld, boneWorld)
    const segLenSq = Math.max(1e-6, segVec.lengthSq())
    const vPos = new Vector3()

    for (const mesh of meshes) {
      mesh.updateMatrixWorld(true)
      const targetIdx = mesh.skeleton.bones.indexOf(targetBone)
      const midIdx = mesh.skeleton.bones.indexOf(midBone)
      const posAttr = mesh.geometry.getAttribute('position')
      const idxAttr = mesh.geometry.getAttribute('skinIndex')
      const wtAttr = mesh.geometry.getAttribute('skinWeight')
      if (targetIdx < 0 || midIdx < 0 || posAttr === undefined || idxAttr === undefined || wtAttr === undefined) {
        continue
      }

      for (let v = 0; v < posAttr.count; v++) {
        let targetSlot = -1
        let targetWeight = 0
        let emptySlot = -1
        for (let k = 0; k < 4; k++) {
          const w = wtAttr.getComponent(v, k)
          const idx = Math.round(idxAttr.getComponent(v, k))
          if (idx === targetIdx && w > 1e-4) {
            targetSlot = k
            targetWeight = w
          } else if (w <= 1e-5 && emptySlot === -1) {
            emptySlot = k
          }
        }
        if (targetSlot === -1) continue

        vPos.fromBufferAttribute(posAttr, v).applyMatrix4(mesh.matrixWorld)
        const proj = new Vector3().subVectors(vPos, boneWorld).dot(segVec) / segLenSq
        const midShare = Math.max(0, Math.min(1, proj))
        if (midShare > 0.15 && emptySlot !== -1) {
          wtAttr.setComponent(v, targetSlot, targetWeight * (1 - midShare))
          idxAttr.setComponent(v, emptySlot, midIdx)
          wtAttr.setComponent(v, emptySlot, targetWeight * midShare)
        }
      }
      idxAttr.needsUpdate = true
      wtAttr.needsUpdate = true
    }

    registry.register_skeleton(skeleton, meshes)
    return midBone
  }

  public merge_bones (
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry,
    childBone: Bone
  ): Bone {
    const parentBone = childBone.parent
    if (!(parentBone instanceof Bone) || !skeleton.bones.includes(parentBone)) {
      throw new Error('Cannot merge a root bone without a skeleton parent bone.')
    }
    this.push_undo('merge_bones', skeleton, meshes)

    childBone.updateMatrixWorld(true)
    parentBone.updateMatrixWorld(true)

    // Reparent all children of childBone to parentBone preserving world transform
    const grandChildren = childBone.children.filter((c): c is Bone => c instanceof Bone)
    for (const gc of grandChildren) {
      const worldPos = gc.getWorldPosition(new Vector3())
      const worldQuat = gc.getWorldQuaternion(new Quaternion())
      parentBone.attach(gc)
      const invParent = new Matrix4().copy(parentBone.matrixWorld).invert()
      gc.position.copy(worldPos.applyMatrix4(invParent))
      const parentQuat = parentBone.getWorldQuaternion(new Quaternion())
      gc.quaternion.copy(parentQuat.invert().multiply(worldQuat))
      gc.updateMatrixWorld(true)
    }

    // Transfer weights from childBone to parentBone across all meshes, then remove childBone
    for (const mesh of meshes) {
      const childIdx = mesh.skeleton.bones.indexOf(childBone)
      const parentIdx = mesh.skeleton.bones.indexOf(parentBone)
      const idxAttr = mesh.geometry.getAttribute('skinIndex')
      const wtAttr = mesh.geometry.getAttribute('skinWeight')

      if (childIdx >= 0 && parentIdx >= 0 && idxAttr !== undefined && wtAttr !== undefined) {
        for (let v = 0; v < idxAttr.count; v++) {
          let childWeight = 0
          let parentSlot = -1
          for (let k = 0; k < 4; k++) {
            const idx = Math.round(idxAttr.getComponent(v, k))
            const w = wtAttr.getComponent(v, k)
            if (idx === childIdx) {
              childWeight += w
              idxAttr.setComponent(v, k, 0)
              wtAttr.setComponent(v, k, 0)
            } else if (idx === parentIdx) {
              parentSlot = k
            }
          }
          if (childWeight > 0) {
            if (parentSlot >= 0) {
              wtAttr.setComponent(v, parentSlot, wtAttr.getComponent(v, parentSlot) + childWeight)
            } else {
              for (let k = 0; k < 4; k++) {
                if (wtAttr.getComponent(v, k) <= 1e-5) {
                  idxAttr.setComponent(v, k, parentIdx)
                  wtAttr.setComponent(v, k, childWeight)
                  break
                }
              }
            }
          }
          // Shift skinIndex values > childIdx down by 1 after splicing
          for (let k = 0; k < 4; k++) {
            const idx = Math.round(idxAttr.getComponent(v, k))
            if (idx > childIdx) {
              idxAttr.setComponent(v, k, idx - 1)
            }
          }
        }
        idxAttr.needsUpdate = true
        wtAttr.needsUpdate = true
      }

      if (childIdx >= 0) {
        mesh.skeleton.bones.splice(childIdx, 1)
        mesh.skeleton.boneInverses.splice(childIdx, 1)
        mesh.bind(new Skeleton(mesh.skeleton.bones, mesh.skeleton.boneInverses), mesh.bindMatrix)
      }
    }

    parentBone.remove(childBone)
    const skelIdx = skeleton.bones.indexOf(childBone)
    if (skelIdx >= 0) {
      skeleton.bones.splice(skelIdx, 1)
      skeleton.boneInverses.splice(skelIdx, 1)
    }

    registry.register_skeleton(skeleton, meshes)
    return parentBone
  }

  public extend_chain (
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry,
    tipBone: Bone,
    offsetLocal: [number, number, number] = [0, 0.25, 0],
    newBoneName?: string
  ): Bone {
    this.push_undo('extend_chain', skeleton, meshes)

    tipBone.updateMatrixWorld(true)
    const newBone = new Bone()
    newBone.name = newBoneName ?? `${tipBone.name}_ext`
    newBone.userData.m2mBoneRole = 'deforming'
    newBone.position.set(...offsetLocal)
    tipBone.add(newBone)
    newBone.updateMatrixWorld(true)

    this.append_bones_to_bindings(skeleton, meshes, [newBone])
    registry.register_skeleton(skeleton, meshes)
    return newBone
  }

  public mirror_chain (
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry,
    chainRoot: Bone,
    axis: 'x' | 'z' = 'x'
  ): Bone[] {
    this.push_undo('mirror_chain', skeleton, meshes)

    const boneSet = new Set<Bone>(skeleton.bones)
    const mirrorPos = (v: Vector3): Vector3 =>
      axis === 'x' ? new Vector3(-v.x, v.y, v.z) : new Vector3(v.x, v.y, -v.z)

    // Resolve mirrored parent bone (either mirrored sibling or shared center parent)
    const origParent = chainRoot.parent instanceof Bone ? chainRoot.parent : null
    let targetParent: Bone | null = origParent
    if (origParent !== null) {
      origParent.updateMatrixWorld(true)
      const mirroredParentName = swap_side_name(origParent.name)
      const byName = skeleton.bones.find((b) => b.name === mirroredParentName && b !== origParent)
      if (byName !== undefined) {
        targetParent = byName
      }
    }

    const created: Bone[] = []
    const clone_branch = (src: Bone, parentTarget: Bone | null): void => {
      src.updateMatrixWorld(true)
      const srcWorld = src.getWorldPosition(new Vector3())
      const mirWorld = mirrorPos(srcWorld)

      const cloned = new Bone()
      cloned.name = swap_side_name(src.name)
      if (cloned.name === src.name) cloned.name = `${src.name}_mirrored`
      cloned.userData.m2mBoneRole = src.userData.m2mBoneRole ?? 'deforming'

      if (parentTarget !== null) {
        parentTarget.updateMatrixWorld(true)
        const inv = new Matrix4().copy(parentTarget.matrixWorld).invert()
        cloned.position.copy(mirWorld.clone().applyMatrix4(inv))
        parentTarget.add(cloned)
      } else {
        cloned.position.copy(mirWorld)
      }
      cloned.updateMatrixWorld(true)
      created.push(cloned)

      const children = src.children.filter((c): c is Bone => boneSet.has(c as Bone))
      for (const child of children) {
        clone_branch(child, cloned)
      }
    }

    clone_branch(chainRoot, targetParent)
    this.append_bones_to_bindings(skeleton, meshes, created)
    registry.register_skeleton(skeleton, meshes)
    return created
  }

  public reparent_chain (
    skeleton: Skeleton,
    meshes: SkinnedMesh[],
    registry: RigIdentityRegistry,
    chainRoot: Bone,
    newParent: Bone
  ): void {
    if (chainRoot === newParent) {
      throw new Error('Cannot reparent a bone onto itself.')
    }
    // Cycle check
    let walker: Bone | null = newParent
    while (walker !== null) {
      if (walker === chainRoot) {
        throw new Error('Cannot reparent a bone under one of its descendants.')
      }
      walker = walker.parent instanceof Bone ? walker.parent : null
    }

    this.push_undo('reparent_chain', skeleton, meshes)

    chainRoot.updateMatrixWorld(true)
    newParent.updateMatrixWorld(true)
    const worldPos = chainRoot.getWorldPosition(new Vector3())
    const worldQuat = chainRoot.getWorldQuaternion(new Quaternion())

    newParent.attach(chainRoot)
    const invParent = new Matrix4().copy(newParent.matrixWorld).invert()
    chainRoot.position.copy(worldPos.applyMatrix4(invParent))
    const parentQuat = newParent.getWorldQuaternion(new Quaternion())
    chainRoot.quaternion.copy(parentQuat.invert().multiply(worldQuat))
    chainRoot.updateMatrixWorld(true)

    registry.register_skeleton(skeleton, meshes)
  }

  public undo (skeleton: Skeleton, meshes: SkinnedMesh[], registry: RigIdentityRegistry): boolean {
    const snap = this.undoStack.pop()
    if (snap === undefined) return false
    this.redoStack.push(this.capture_snapshot('redo', skeleton, meshes))
    this.restore_snapshot(snap, skeleton, meshes, registry)
    return true
  }

  public redo (skeleton: Skeleton, meshes: SkinnedMesh[], registry: RigIdentityRegistry): boolean {
    const snap = this.redoStack.pop()
    if (snap === undefined) return false
    this.undoStack.push(this.capture_snapshot('undo', skeleton, meshes))
    this.restore_snapshot(snap, skeleton, meshes, registry)
    return true
  }

  private push_undo (label: string, skeleton: Skeleton, meshes: SkinnedMesh[]): void {
    this.undoStack.push(this.capture_snapshot(label, skeleton, meshes))
    this.redoStack.length = 0
  }

  private capture_snapshot (label: string, skeleton: Skeleton, meshes: SkinnedMesh[]): EditorTopologySnapshot {
    const allBones = new Set<Bone>(skeleton.bones)
    for (const m of meshes) {
      for (const b of m.skeleton.bones) allBones.add(b)
    }
    return {
      label,
      bones: Array.from(allBones).map((bone) => ({
        bone,
        parent: bone.parent instanceof Bone ? bone.parent : null,
        position: bone.position.clone(),
        quaternion: bone.quaternion.clone(),
        scale: bone.scale.clone()
      })),
      skeletonBones: [...skeleton.bones],
      skeletonInverses: skeleton.boneInverses.map((m) => m.clone()),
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
      })
    }
  }

  private restore_snapshot (
    snapshot: EditorTopologySnapshot,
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
    skeleton.boneInverses = snapshot.skeletonInverses.map((m) => m.clone())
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
          mesh.bind(new Skeleton(mesh.skeleton.bones, mesh.skeleton.boneInverses), mesh.bindMatrix)
        }
      }
    }
  }
}
