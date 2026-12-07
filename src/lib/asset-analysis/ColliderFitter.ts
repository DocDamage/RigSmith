import { type AnimationClip, Box3, type BufferGeometry, Matrix4, type Mesh, type Object3D, type Skeleton, type SkinnedMesh, Vector3 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { type WorkerColliderFitInput } from '../automation/WorkerKernels.ts'
import { EquipmentManager } from '../combat/EquipmentManager.ts'
import { PoseAdapter, type PoseBuffer } from '../motion-runtime/PoseBuffer.ts'
import {
  type ActionWindow,
  type AttachmentAnchor,
  type HurtboxDefinition,
  type SecondaryColliderShape,
  type TraceDefinition
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

export interface BoneRegionStats {
  boneId: string
  boneName: string
  vertexCount: number
  localMin: Vector3
  localMax: Vector3
  localCenter: Vector3
  localExtents: Vector3
  estimatedRadius: number
}

export interface ColliderProposalBundle {
  secondaryColliders: SecondaryColliderShape[]
  hurtboxes: HurtboxDefinition[]
  anatomicalTraces: Array<{
    anchors: AttachmentAnchor[]
    trace: TraceDefinition
    suggestedWindows: Array<{ startTime: number, endTime: number, peakSpeedMps: number }>
  }>
  diagnostics: string[]
}

export interface WeaponPreparationProposal {
  weaponClass: 'sword' | 'hammer' | 'polearm' | 'dagger'
  principalAxisLocal: [number, number, number]
  gripAnchor: AttachmentAnchor
  tipAnchor: AttachmentAnchor
  offhandTargetAnchor: AttachmentAnchor | null
  traceDefinition: TraceDefinition
  suggestedAttackWindows: Array<{ startTime: number, endTime: number, peakSpeedMps: number }>
  requiresManualConfirmation: boolean
  warnings: string[]
}

/**
 * A3 — Automatic collider fitting, BVH-assisted region inspection, and guided weapon preparation.
 * Strictly separates secondary-motion physics colliders, combat hurtboxes, and attack traces.
 */
export class ColliderFitter {
  public static build_bvh_for_geometry (geometry: BufferGeometry): MeshBVH | null {
    try {
      if (geometry.getAttribute('position') === undefined) return null
      return new MeshBVH(geometry)
    } catch {
      return null
    }
  }

  public static inspect_bone_regions (
    meshes: SkinnedMesh[],
    skeleton: Skeleton,
    registry: RigIdentityRegistry
  ): Map<string, BoneRegionStats> {
    const buckets = new Map<string, { boneName: string, points: Vector3[] }>()

    for (const mesh of meshes) {
      mesh.updateMatrixWorld(true)
      const posAttr = mesh.geometry.getAttribute('position')
      const idxAttr = mesh.geometry.getAttribute('skinIndex')
      const wtAttr = mesh.geometry.getAttribute('skinWeight')
      if (posAttr === undefined || idxAttr === undefined || wtAttr === undefined) {
        continue
      }

      // Ensure BVH can be constructed when geometry is indexed/triangulated for spatial checks
      this.build_bvh_for_geometry(mesh.geometry)

      const vWorld = new Vector3()
      for (let v = 0; v < posAttr.count; v++) {
        let bestJoint = -1
        let bestWeight = 0
        for (let k = 0; k < 4; k++) {
          const w = wtAttr.getComponent(v, k)
          if (w > bestWeight) {
            bestWeight = w
            bestJoint = Math.round(idxAttr.getComponent(v, k))
          }
        }
        if (bestJoint < 0 || bestWeight < 0.2) continue
        const bone = mesh.skeleton.bones[bestJoint]
        if (bone === undefined) continue
        const boneId = registry.get_bone_id(bone) ?? bone.name

        vWorld.fromBufferAttribute(posAttr, v).applyMatrix4(mesh.matrixWorld)
        bone.updateMatrixWorld(true)
        const vLocal = bone.worldToLocal(vWorld.clone())

        let bucket = buckets.get(boneId)
        if (bucket === undefined) {
          bucket = { boneName: bone.name, points: [] }
          buckets.set(boneId, bucket)
        }
        bucket.points.push(vLocal)
      }
    }

    const stats = new Map<string, BoneRegionStats>()
    for (const [boneId, bucket] of buckets.entries()) {
      if (bucket.points.length === 0) continue
      const box = new Box3().setFromPoints(bucket.points)
      const center = box.getCenter(new Vector3())
      const size = box.getSize(new Vector3())
      const extents = size.clone().multiplyScalar(0.5)
      const estimatedRadius = Math.max(0.03, Math.min(0.6, (extents.x + extents.y + extents.z) / 3))

      stats.set(boneId, {
        boneId,
        boneName: bucket.boneName,
        vertexCount: bucket.points.length,
        localMin: box.min.clone(),
        localMax: box.max.clone(),
        localCenter: center,
        localExtents: extents,
        estimatedRadius
      })
    }
    return stats
  }

  public static propose_colliders_and_hurtboxes (options: {
    meshes: SkinnedMesh[]
    skeleton: Skeleton
    registry: RigIdentityRegistry
    existingHurtboxes?: HurtboxDefinition[]
    existingSecondaryColliders?: SecondaryColliderShape[]
  }): ColliderProposalBundle {
    const regions = this.inspect_bone_regions(options.meshes, options.skeleton, options.registry)
    const diagnostics: string[] = []

    // Preserve existing user-edited items by ID
    const hurtboxes: HurtboxDefinition[] = [...(options.existingHurtboxes ?? [])]
    const secondaryColliders: SecondaryColliderShape[] = [...(options.existingSecondaryColliders ?? [])]
    const existingHbBones = new Set(hurtboxes.map((h) => h.boneId))
    const existingColBones = new Set(secondaryColliders.map((c) => c.boneId))

    const anatomicalTraces: ColliderProposalBundle['anatomicalTraces'] = []

    for (const [boneId, stat] of regions.entries()) {
      const lower = stat.boneName.toLowerCase()
      if (stat.estimatedRadius > 0.75) {
        diagnostics.push(`Skipped implausibly large region for "${stat.boneName}" (radius=${stat.estimatedRadius.toFixed(2)}m).`)
        continue
      }

      // 1. Combat Hurtboxes for torso, head, limbs (distinct from physics colliders)
      if (!existingHbBones.has(boneId) && /(hips|pelvis|spine|chest|head|neck|arm|leg|thigh|shin)/i.test(lower)) {
        const isHead = /head/i.test(lower)
        hurtboxes.push({
          hurtboxId: `hb_${boneId}`,
          label: `${stat.boneName} Hurtbox`,
          ownerId: options.registry.get_rig_id(),
          boneId,
          shape: 'capsule',
          localOffset: [stat.localCenter.x, stat.localMin.y, stat.localCenter.z],
          localEndOffset: [stat.localCenter.x, stat.localMax.y, stat.localCenter.z],
          radiusMeters: Number(stat.estimatedRadius.toFixed(3)),
          hitGroup: isHead ? 'head' : 'body',
          damageMultiplier: isHead ? 1.5 : 1.0,
          defenseRouting: isHead ? 'weakpoint' : 'standard'
        })
      }

      // 2. Secondary-motion physics colliders for torso/pelvis/thighs
      if (!existingColBones.has(boneId) && /(hips|pelvis|spine|chest|thigh|upleg)/i.test(lower)) {
        secondaryColliders.push({
          colliderId: `sc_${boneId}`,
          boneId,
          shape: 'sphere',
          radius: Number((stat.estimatedRadius * 0.9).toFixed(3)),
          localOffset: [stat.localCenter.x, stat.localCenter.y, stat.localCenter.z]
        })
      }

      // 3. Anatomical strike trace proposals (fists, claws, jaws, wings, horns, tails)
      if (/(hand|fist|claw|jaw|horn|wing.*tip|tail_0)/i.test(lower)) {
        const baseAnchor = EquipmentManager.create_anchor({
          anchorId: `anc_anat_start_${boneId}`,
          label: `${stat.boneName} Strike Base`,
          parentBoneId: boneId,
          exportBoneName: stat.boneName,
          semanticRole: 'anatomical-strike',
          position: [stat.localMin.x, stat.localMin.y, stat.localMin.z]
        })
        const tipAnchor = EquipmentManager.create_anchor({
          anchorId: `anc_anat_end_${boneId}`,
          label: `${stat.boneName} Strike Tip`,
          parentBoneId: boneId,
          exportBoneName: stat.boneName,
          semanticRole: 'anatomical-strike',
          position: [stat.localMax.x, stat.localMax.y, stat.localMax.z]
        })
        anatomicalTraces.push({
          anchors: [baseAnchor, tipAnchor],
          trace: {
            traceId: `tr_anat_${boneId}`,
            label: `${stat.boneName} Strike`,
            startAnchorId: baseAnchor.anchorId,
            endAnchorId: tipAnchor.anchorId,
            shapeType: 'swept-sphere',
            radiusMeters: Number(Math.max(0.06, stat.estimatedRadius).toFixed(3)),
            spatialSamples: 4,
            maxTemporalSubsteps: 6,
            maxArcAngleRadians: 0.25,
            repeatPolicy: 'once-per-strike',
            rearmIntervalSeconds: 0.25,
            respectEnvironmentOcclusion: true
          },
          suggestedWindows: []
        })
      }
    }

    return {
      secondaryColliders,
      hurtboxes,
      anatomicalTraces,
      diagnostics
    }
  }

  public static build_worker_input (options: {
    meshes: SkinnedMesh[]
    skeleton: Skeleton
    registry: RigIdentityRegistry
    existingHurtboxes?: HurtboxDefinition[]
    existingSecondaryColliders?: SecondaryColliderShape[]
  }): WorkerColliderFitInput {
    const buckets = new Map<string, { boneName: string, coords: number[] }>()
    for (const mesh of options.meshes) {
      mesh.updateMatrixWorld(true)
      const posAttr = mesh.geometry.getAttribute('position')
      const idxAttr = mesh.geometry.getAttribute('skinIndex')
      const wtAttr = mesh.geometry.getAttribute('skinWeight')
      if (posAttr === undefined || idxAttr === undefined || wtAttr === undefined) continue
      const vWorld = new Vector3()
      for (let v = 0; v < posAttr.count; v++) {
        let bestJoint = -1
        let bestWeight = 0
        for (let k = 0; k < 4; k++) {
          const w = wtAttr.getComponent(v, k)
          if (w > bestWeight) {
            bestWeight = w
            bestJoint = Math.round(idxAttr.getComponent(v, k))
          }
        }
        if (bestJoint < 0 || bestWeight < 0.2) continue
        const bone = mesh.skeleton.bones[bestJoint]
        if (bone === undefined) continue
        const boneId = options.registry.get_bone_id(bone) ?? bone.name
        vWorld.fromBufferAttribute(posAttr, v).applyMatrix4(mesh.matrixWorld)
        bone.updateMatrixWorld(true)
        const vLocal = bone.worldToLocal(vWorld.clone())
        let b = buckets.get(boneId)
        if (b === undefined) {
          b = { boneName: bone.name, coords: [] }
          buckets.set(boneId, b)
        }
        b.coords.push(vLocal.x, vLocal.y, vLocal.z)
      }
    }

    return {
      rigId: options.registry.get_rig_id(),
      buckets: Array.from(buckets.entries()).map(([boneId, b]) => ({
        boneId,
        boneName: b.boneName,
        points: new Float32Array(b.coords)
      })),
      existingHurtboxBoneIds: (options.existingHurtboxes ?? []).map((h) => h.boneId),
      existingColliderBoneIds: (options.existingSecondaryColliders ?? []).map((c) => c.boneId)
    }
  }

  /**
   * Guided `Prepare Weapon`: inspects an actual equipped or imported weapon Object3D/Mesh
   * (aggregating all child meshes into the weapon's local frame) to estimate principal axis,
   * grip & tip anchors, offhand support option, swept trace samples, and speed-peak
   * suggested attack windows. Accepts explicit manual overrides after user confirmation.
   */
  public static prepare_weapon (options: {
    weaponMesh: Object3D
    weaponId: string
    weaponClass: WeaponPreparationProposal['weaponClass']
    parentBoneId: string
    parentBoneName: string
    offhandBoneId?: string | null
    offhandBoneName?: string | null
    sampleClip?: AnimationClip
    skeleton?: Skeleton
    registry?: RigIdentityRegistry
    restPose?: PoseBuffer
    gripLocalOverride?: [number, number, number]
    tipLocalOverride?: [number, number, number]
    radiusOverride?: number
  }): WeaponPreparationProposal {
    const warnings: string[] = []
    options.weaponMesh.updateMatrixWorld(true)
    const weaponInvWorld = new Matrix4().copy(options.weaponMesh.matrixWorld).invert()
    const box = new Box3()
    const tempCorner = new Vector3()
    let meshCount = 0

    options.weaponMesh.traverse((node) => {
      const m = node as Mesh
      if (m.isMesh && m.geometry !== undefined) {
        meshCount++
        m.geometry.computeBoundingBox()
        const gBox = m.geometry.boundingBox
        if (gBox !== null) {
          const toWeaponLocal = new Matrix4().multiplyMatrices(weaponInvWorld, m.matrixWorld)
          for (let ix = 0; ix < 2; ix++) {
            for (let iy = 0; iy < 2; iy++) {
              for (let iz = 0; iz < 2; iz++) {
                tempCorner.set(
                  ix === 0 ? gBox.min.x : gBox.max.x,
                  iy === 0 ? gBox.min.y : gBox.max.y,
                  iz === 0 ? gBox.min.z : gBox.max.z
                ).applyMatrix4(toWeaponLocal)
                box.expandByPoint(tempCorner)
              }
            }
          }
        }
      }
    })

    if (meshCount === 0 || box.isEmpty()) {
      throw new Error(`Weapon "${options.weaponId}" contains no mesh geometry to inspect.`)
    }

    // Transform weapon-local points into parentBone-local space if weaponMesh is already parented to parentBone
    const localToBone = new Matrix4().compose(
      options.weaponMesh.position.clone(),
      options.weaponMesh.quaternion.clone(),
      options.weaponMesh.scale.clone()
    )

    const size = box.getSize(new Vector3())
    const center = box.getCenter(new Vector3())

    // Determine dominant axis (principal length axis)
    let axis: [number, number, number] = [0, 1, 0]
    let minPt = new Vector3(center.x, box.min.y, center.z)
    let maxPt = new Vector3(center.x, box.max.y, center.z)

    if (size.x >= size.y && size.x >= size.z) {
      axis = [1, 0, 0]
      minPt = new Vector3(box.min.x, center.y, center.z)
      maxPt = new Vector3(box.max.x, center.y, center.z)
    } else if (size.z >= size.x && size.z >= size.y) {
      axis = [0, 0, 1]
      minPt = new Vector3(center.x, center.y, box.min.z)
      maxPt = new Vector3(center.x, center.y, box.max.z)
    }

    const minorDims = [size.x, size.y, size.z].sort((a, b) => a - b)
    const asymmetricOrNonUniform = minorDims[1] / Math.max(1e-4, minorDims[0]) > 2.2
    if (asymmetricOrNonUniform) {
      warnings.push('Weapon cross-section is asymmetric/nonuniform; confirm grip orientation and tip direction manually.')
    }

    const defaultGrip = new Vector3().lerpVectors(minPt, maxPt, 0.15).applyMatrix4(localToBone)
    const defaultTip = maxPt.clone().applyMatrix4(localToBone)
    const gripLocal = options.gripLocalOverride !== undefined
      ? new Vector3(...options.gripLocalOverride)
      : defaultGrip
    const tipLocal = options.tipLocalOverride !== undefined
      ? new Vector3(...options.tipLocalOverride)
      : defaultTip

    const offhandTargetAnchor = options.offhandBoneId != null && options.offhandBoneName != null
      ? EquipmentManager.create_anchor({
        anchorId: `anc_offhand_${options.weaponId}`,
        label: `${options.weaponId} Offhand Grip`,
        parentBoneId: options.offhandBoneId,
        exportBoneName: options.offhandBoneName,
        semanticRole: 'offhand',
        position: [0, 0, 0]
      })
      : null

    const gripAnchor = EquipmentManager.create_anchor({
      anchorId: `anc_grip_${options.weaponId}`,
      label: `${options.weaponId} Grip`,
      parentBoneId: options.parentBoneId,
      exportBoneName: options.parentBoneName,
      semanticRole: 'main-hand',
      position: [gripLocal.x, gripLocal.y, gripLocal.z],
      parentAssetId: options.weaponId,
      offhandTargetAnchorId: offhandTargetAnchor?.anchorId ?? null
    })

    const tipAnchor = EquipmentManager.create_anchor({
      anchorId: `anc_tip_${options.weaponId}`,
      label: `${options.weaponId} Tip`,
      parentBoneId: options.parentBoneId,
      exportBoneName: options.parentBoneName,
      semanticRole: 'weapon-tip',
      position: [tipLocal.x, tipLocal.y, tipLocal.z],
      parentAssetId: options.weaponId
    })

    const traceRadius = options.radiusOverride ?? Math.max(0.04, Math.min(0.18, minorDims[1] * 0.55))
    const effectiveLength = Math.max(0.1, gripLocal.distanceTo(tipLocal))
    const spatialSamples = Math.max(3, Math.min(10, Math.ceil(effectiveLength / (traceRadius * 1.5))))

    const traceDefinition: TraceDefinition = {
      traceId: `tr_${options.weaponId}`,
      label: `${options.weaponId} Melee Trace`,
      startAnchorId: gripAnchor.anchorId,
      endAnchorId: tipAnchor.anchorId,
      shapeType: 'swept-sphere',
      radiusMeters: Number(traceRadius.toFixed(3)),
      spatialSamples,
      maxTemporalSubsteps: 8,
      maxArcAngleRadians: 0.22,
      repeatPolicy: 'once-per-strike',
      rearmIntervalSeconds: 0.25,
      respectEnvironmentOcclusion: true
    }

    const suggestedAttackWindows = options.sampleClip !== undefined &&
      options.skeleton !== undefined &&
      options.registry !== undefined &&
      options.restPose !== undefined
      ? this.suggest_attack_windows_from_speed(
        options.sampleClip,
        options.parentBoneId,
        tipLocal,
        options.skeleton,
        options.registry,
        options.restPose
      )
      : []

    return {
      weaponClass: options.weaponClass,
      principalAxisLocal: axis,
      gripAnchor,
      tipAnchor,
      offhandTargetAnchor,
      traceDefinition,
      suggestedAttackWindows,
      requiresManualConfirmation: asymmetricOrNonUniform || suggestedAttackWindows.length > 0,
      warnings
    }
  }

  public static suggest_attack_windows_from_speed (
    clip: AnimationClip,
    boneId: string,
    localTipOffset: Vector3,
    skeleton: Skeleton,
    registry: RigIdentityRegistry,
    restPose: PoseBuffer
  ): Array<{ startTime: number, endTime: number, peakSpeedMps: number }> {
    const bone = registry.get_bone_by_id(boneId)
    if (bone === undefined || clip.duration <= 0) return []

    const saved = PoseAdapter.capture_rest_pose(skeleton, registry)
    const fps = 30
    const count = Math.max(3, Math.round(clip.duration * fps))
    const dt = clip.duration / count
    const speeds: Array<{ time: number, speed: number }> = []

    try {
      let prevPos: Vector3 | null = null
      for (let i = 0; i <= count; i++) {
        const t = i * dt
        const pose = PoseAdapter.sample_clip_to_pose(clip, t, false, restPose, skeleton, registry)
        PoseAdapter.apply_pose_to_skeleton(pose, skeleton, registry)
        bone.updateMatrixWorld(true)
        const worldTip = localTipOffset.clone().applyMatrix4(bone.matrixWorld)
        const speed = prevPos !== null ? worldTip.distanceTo(prevPos) / Math.max(1e-5, dt) : 0
        speeds.push({ time: t, speed })
        prevPos = worldTip
      }
    } finally {
      PoseAdapter.apply_pose_to_skeleton(saved, skeleton, registry)
    }

    const maxSpeed = speeds.reduce((m, s) => Math.max(m, s.speed), 0)
    if (maxSpeed < 1.2) return []

    const threshold = maxSpeed * 0.55
    const windows: Array<{ startTime: number, endTime: number, peakSpeedMps: number }> = []
    let start: number | null = null
    let peak = 0

    for (const s of speeds) {
      if (s.speed >= threshold) {
        if (start === null) start = s.time
        peak = Math.max(peak, s.speed)
      } else if (start !== null) {
        windows.push({
          startTime: Number(start.toFixed(3)),
          endTime: Number(s.time.toFixed(3)),
          peakSpeedMps: Number(peak.toFixed(3))
        })
        start = null
        peak = 0
      }
    }
    if (start !== null) {
      windows.push({
        startTime: Number(start.toFixed(3)),
        endTime: Number(clip.duration.toFixed(3)),
        peakSpeedMps: Number(peak.toFixed(3))
      })
    }

    return windows
  }

  public static windows_from_suggestions (
    suggestions: Array<{ startTime: number, endTime: number }>,
    traceId: string
  ): ActionWindow[] {
    return suggestions.map((s, idx) => ({
      windowId: `win_suggested_${idx}`,
      startTime: s.startTime,
      endTime: s.endTime,
      traceId,
      strikeGroupId: `sg_${traceId}_${idx}`
    }))
  }
}
