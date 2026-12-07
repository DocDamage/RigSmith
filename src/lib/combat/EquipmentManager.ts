import { type Bone, Euler, Matrix4, Object3D, Quaternion, type Skeleton, Vector3 } from 'three'
import { type AttachmentAnchor } from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

/**
 * Resolves attachment anchors for rigid weapons and anatomical strike points
 * against an authoritative rig state in declared local space and meters.
 */
export class EquipmentManager {
  private readonly anchors = new Map<string, AttachmentAnchor>()
  private readonly attachedVisualNodes = new Map<string, Object3D>()

  public set_anchors (anchors: AttachmentAnchor[]): void {
    this.anchors.clear()
    for (const anchor of anchors) {
      this.anchors.set(anchor.anchorId, {
        ...anchor,
        localTransform: {
          position: [...anchor.localTransform.position],
          rotation: [...anchor.localTransform.rotation],
          scale: [...anchor.localTransform.scale]
        }
      })
    }
  }

  public get_anchor (anchorId: string): AttachmentAnchor | undefined {
    return this.anchors.get(anchorId)
  }

  public list_anchors (): AttachmentAnchor[] {
    return Array.from(this.anchors.values())
  }

  public attach_visual_object (anchorId: string, object: Object3D, skeleton: Skeleton, registry: RigIdentityRegistry): boolean {
    const anchor = this.anchors.get(anchorId)
    if (anchor === undefined) return false
    const bone = registry.get_bone_by_id(anchor.parentBoneId) ?? skeleton.bones.find((b) => b.name === anchor.exportBoneName)
    if (bone === undefined) return false

    object.position.set(...anchor.localTransform.position)
    object.quaternion.set(...anchor.localTransform.rotation)
    object.scale.set(...anchor.localTransform.scale)
    bone.add(object)
    object.updateMatrixWorld(true)
    this.attachedVisualNodes.set(anchorId, object)
    return true
  }

  public detach_all_visuals (): void {
    for (const node of this.attachedVisualNodes.values()) {
      node.parent?.remove(node)
    }
    this.attachedVisualNodes.clear()
  }

  /**
   * Evaluates the world-space position & matrix of an AttachmentAnchor given the current
   * skeleton bone matrices (assumed up to date for the current pose snapshot).
   */
  public resolve_anchor_world (
    anchorId: string,
    skeleton: Skeleton,
    registry: RigIdentityRegistry,
    actorRootMatrix?: Matrix4
  ): { position: Vector3, quaternion: Quaternion, matrix: Matrix4 } | null {
    const anchor = this.anchors.get(anchorId)
    if (anchor === undefined) return null

    const bone: Bone | undefined =
      registry.get_bone_by_id(anchor.parentBoneId) ??
      skeleton.bones.find((b) => b.name === anchor.exportBoneName)

    const localMat = new Matrix4().compose(
      new Vector3(...anchor.localTransform.position),
      new Quaternion(...anchor.localTransform.rotation),
      new Vector3(...anchor.localTransform.scale)
    )

    const parentWorld = bone !== undefined
      ? bone.matrixWorld.clone()
      : (actorRootMatrix !== undefined ? actorRootMatrix.clone() : new Matrix4())

    // If actorRootMatrix is provided and bone is in skeleton local space (no scene root), compose properly
    if (bone !== undefined && bone.parent === null && actorRootMatrix !== undefined) {
      parentWorld.multiplyMatrices(actorRootMatrix, bone.matrix)
    }

    const worldMat = new Matrix4().multiplyMatrices(parentWorld, localMat)
    const position = new Vector3()
    const quaternion = new Quaternion()
    const scale = new Vector3()
    worldMat.decompose(position, quaternion, scale)
    return { position, quaternion, matrix: worldMat }
  }

  /**
   * Helper to build an AttachmentAnchor from Euler angles in radians.
   */
  public static create_anchor (options: {
    anchorId: string
    label: string
    parentBoneId: string
    exportBoneName: string
    semanticRole: AttachmentAnchor['semanticRole']
    position?: [number, number, number]
    rotationEulerRad?: [number, number, number]
    parentAssetId?: string | null
    offhandTargetAnchorId?: string | null
  }): AttachmentAnchor {
    const q = new Quaternion().setFromEuler(
      new Euler(...(options.rotationEulerRad ?? [0, 0, 0]), 'XYZ')
    )
    return {
      anchorId: options.anchorId,
      label: options.label,
      parentAssetId: options.parentAssetId ?? null,
      parentBoneId: options.parentBoneId,
      localTransform: {
        position: options.position ?? [0, 0, 0],
        rotation: [q.x, q.y, q.z, q.w],
        scale: [1, 1, 1]
      },
      semanticRole: options.semanticRole,
      offhandTargetAnchorId: options.offhandTargetAnchorId ?? null,
      exportBoneName: options.exportBoneName,
      space: 'bone-local',
      units: 'meters'
    }
  }
}
