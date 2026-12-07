import { type Bone, Matrix4, Quaternion, type Skeleton, Vector3 } from 'three'
import { LocomotionSystem } from '../locomotion/LocomotionSystem.ts'
import { update_skeleton_world_matrices } from '../motion-runtime/PoseBuffer.ts'
import {
  type ContactTrack,
  type RigCapabilityProfile,
  type SupportLimb
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { type WorldQueryProvider } from '../world/WorldCollisionBackend.ts'
import { FootContactDetector } from './FootContactDetector.ts'

export interface PlantedAnchorState {
  limbId: string
  worldPosition: Vector3
  surfaceNormal: Vector3
  supportObstacleId: string | null
  localAnchorPosition: Vector3
  weight: number
}

export interface GroundingSolveReport {
  pelvisOffsetY: number
  limbStates: Array<{
    limbId: string
    planted: boolean
    anchored: boolean
    targetWorld: Vector3
    solvedFootWorld: Vector3
    reachErrorMeters: number
    supportWeight?: number
    footPitchRad?: number
    toePivotRad?: number
    rejectedReason?: string
  }>
}

/**
 * Runtime ground-probing, support-anchor locking, bounded pelvis height coordination,
 * and analytic 2-bone / CCD leg IK solver.
 */
export class GroundingSolver {
  private readonly plantedAnchors = new Map<string, PlantedAnchorState>()
  private readonly maxPelvisDropMeters = 0.35
  private readonly maxPelvisLiftMeters = 0.25

  public reset (): void {
    this.plantedAnchors.clear()
  }

  public get_anchors (): Map<string, PlantedAnchorState> {
    return this.plantedAnchors
  }

  public export_anchor_snapshots (): Record<string, { position: [number, number, number], supportId: string | null, weight: number }> {
    const out: Record<string, { position: [number, number, number], supportId: string | null, weight: number }> = {}
    for (const [limbId, anchor] of this.plantedAnchors.entries()) {
      out[limbId] = {
        position: [anchor.worldPosition.x, anchor.worldPosition.y, anchor.worldPosition.z],
        supportId: anchor.supportObstacleId,
        weight: anchor.weight
      }
    }
    return out
  }

  public import_anchor_snapshots (
    snapshots: Record<string, { position: [number, number, number], supportId: string | null, weight: number }>,
    world: WorldQueryProvider
  ): void {
    this.plantedAnchors.clear()
    for (const [limbId, snap] of Object.entries(snapshots)) {
      const worldPos = new Vector3(snap.position[0], snap.position[1], snap.position[2])
      let localPos = worldPos.clone()
      if (snap.supportId !== null) {
        const obsTransform = world.get_obstacle_transform(snap.supportId)
        if (obsTransform !== null) {
          const inv = new Matrix4().compose(obsTransform.position, obsTransform.rotation, new Vector3(1, 1, 1)).invert()
          localPos = worldPos.clone().applyMatrix4(inv)
        }
      }
      this.plantedAnchors.set(limbId, {
        limbId,
        worldPosition: worldPos,
        surfaceNormal: new Vector3(0, 1, 0),
        supportObstacleId: snap.supportId,
        localAnchorPosition: localPos,
        weight: snap.weight
      })
    }
  }

  /**
   * Executes step 5 of the fixed-tick simulation order:
   * probes support near sole/heel/toe, captures/updates anchors, adjusts pelvis height
   * within bounded limits, and solves leg IK while preserving segment lengths.
   */
  public solve (options: {
    skeleton: Skeleton
    registry: RigIdentityRegistry
    profile: RigCapabilityProfile
    contactTracks: Map<string, ContactTrack>
    world: WorldQueryProvider
    prevClipTime: number
    nextClipTime: number
    loopDuration?: number
    enabled: boolean
    actorRootMatrix?: Matrix4
  }): GroundingSolveReport {
    const report: GroundingSolveReport = { pelvisOffsetY: 0, limbStates: [] }
    if (!options.enabled) {
      this.reset()
      return report
    }

    update_skeleton_world_matrices(options.skeleton, options.actorRootMatrix)

    const desiredTargets = new Map<string, {
      limb: SupportLimb
      planted: boolean
      targetWorld: Vector3
      surfaceNormal: Vector3
      rejectedReason?: string
    }>()

    // 1. Evaluate contact intent & probe ground for each support limb
    for (const limb of options.profile.supportLimbs) {
      const track = options.contactTracks.get(limb.limbId)
      const { planted } = FootContactDetector.is_limb_planted_at_time(
        track,
        options.prevClipTime,
        options.nextClipTime,
        options.loopDuration
      )

      const ankleBoneId = limb.orderedBoneIds[limb.orderedBoneIds.length - 1]
      const hipBoneId = limb.orderedBoneIds[0]
      const ankleBone = options.registry.get_bone_by_id(ankleBoneId)
      const hipBone = options.registry.get_bone_by_id(hipBoneId)

      if (ankleBone === undefined || hipBone === undefined) {
        continue
      }

      const ankleWorld = ankleBone.getWorldPosition(new Vector3())
      const hipWorld = hipBone.getWorldPosition(new Vector3())
      const soleOffset = new Vector3(...limb.soleOffset)
      const soleWorld = soleOffset.clone().applyMatrix4(ankleBone.matrixWorld)

      if (!planted) {
        this.plantedAnchors.delete(limb.limbId)
        desiredTargets.set(limb.limbId, {
          limb,
          planted: false,
          targetWorld: ankleWorld,
          surfaceNormal: new Vector3(0, 1, 0)
        })
        continue
      }

      const existing = this.plantedAnchors.get(limb.limbId)
      let probeXZ = soleWorld
      if (existing !== undefined) {
        // Update moving support local anchor into world space
        if (existing.supportObstacleId !== null) {
          const obsTr = options.world.get_obstacle_transform(existing.supportObstacleId)
          if (obsTr !== null) {
            const mat = new Matrix4().compose(obsTr.position, obsTr.rotation, new Vector3(1, 1, 1))
            existing.worldPosition.copy(existing.localAnchorPosition).applyMatrix4(mat)
          }
        }
        probeXZ = existing.worldPosition
      }

      const rayOrigin = new Vector3(probeXZ.x, Math.max(probeXZ.y, ankleWorld.y) + 0.55, probeXZ.z)
      const hit = options.world.raycast(rayOrigin, new Vector3(0, -1, 0), 1.4)

      if (!hit.hit) {
        this.plantedAnchors.delete(limb.limbId)
        desiredTargets.set(limb.limbId, {
          limb,
          planted: true,
          targetWorld: ankleWorld,
          surfaceNormal: new Vector3(0, 1, 0),
          rejectedReason: 'no-ground-hit'
        })
        continue
      }

      const slopeDeg = (Math.acos(Math.max(-1, Math.min(1, hit.normal.y))) * 180) / Math.PI
      if (slopeDeg > limb.maxSlopeDegrees) {
        this.plantedAnchors.delete(limb.limbId)
        desiredTargets.set(limb.limbId, {
          limb,
          planted: true,
          targetWorld: ankleWorld,
          surfaceNormal: hit.normal,
          rejectedReason: 'slope-exceeded'
        })
        continue
      }

      // Target ankle position sits `-soleOffset.y` above the probed sole surface point
      const targetAnkle = hit.point.clone().sub(new Vector3(0, soleOffset.y, 0))
      const reachDist = hipWorld.distanceTo(targetAnkle)
      if (reachDist > limb.maxReachMeters + this.maxPelvisDropMeters) {
        this.plantedAnchors.delete(limb.limbId)
        desiredTargets.set(limb.limbId, {
          limb,
          planted: true,
          targetWorld: ankleWorld,
          surfaceNormal: hit.normal,
          rejectedReason: 'excessive-reach'
        })
        continue
      }

      if (existing === undefined) {
        let localPos = hit.point.clone()
        if (hit.obstacleId !== null) {
          const obsTr = options.world.get_obstacle_transform(hit.obstacleId)
          if (obsTr !== null) {
            const inv = new Matrix4().compose(obsTr.position, obsTr.rotation, new Vector3(1, 1, 1)).invert()
            localPos = hit.point.clone().applyMatrix4(inv)
          }
        }
        this.plantedAnchors.set(limb.limbId, {
          limbId: limb.limbId,
          worldPosition: hit.point.clone(),
          surfaceNormal: hit.normal.clone(),
          supportObstacleId: hit.obstacleId,
          localAnchorPosition: localPos,
          weight: 1
        })
      } else {
        existing.surfaceNormal.copy(hit.normal)
        existing.worldPosition.y = hit.point.y
      }

      const activeAnchor = this.plantedAnchors.get(limb.limbId)!
      const lockedAnkle = activeAnchor.worldPosition.clone().sub(new Vector3(0, soleOffset.y, 0))
      desiredTargets.set(limb.limbId, {
        limb,
        planted: true,
        targetWorld: lockedAnkle,
        surfaceNormal: activeAnchor.surfaceNormal.clone()
      })
    }

    // 2. Bounded pelvis height coordination so planted legs remain within reach
    const pelvisBone = options.registry.get_bone_by_id(options.profile.pelvisBoneId)
    if (pelvisBone !== undefined) {
      let requiredDrop = 0
      for (const entry of desiredTargets.values()) {
        if (!entry.planted || entry.rejectedReason !== undefined) continue
        const hipBone = options.registry.get_bone_by_id(entry.limb.orderedBoneIds[0])
        if (hipBone === undefined) continue
        const hipWorld = hipBone.getWorldPosition(new Vector3())
        const dist = hipWorld.distanceTo(entry.targetWorld)
        if (dist > entry.limb.maxReachMeters) {
          // Drop pelvis vertically enough for hip to reach target sphere
          const dxz = Math.hypot(entry.targetWorld.x - hipWorld.x, entry.targetWorld.z - hipWorld.z)
          const maxDy = Math.sqrt(Math.max(0, entry.limb.maxReachMeters * entry.limb.maxReachMeters - dxz * dxz))
          const desiredHipY = entry.targetWorld.y + maxDy
          const drop = hipWorld.y - desiredHipY
          if (drop > requiredDrop) {
            requiredDrop = drop
          }
        }
      }

      const clampedOffsetY = -Math.min(this.maxPelvisDropMeters, Math.max(-this.maxPelvisLiftMeters, requiredDrop))
      if (Math.abs(clampedOffsetY) > 1e-5) {
        const parentWorldQuat = pelvisBone.parent !== null
          ? pelvisBone.parent.getWorldQuaternion(new Quaternion())
          : new Quaternion()
        const localDelta = new Vector3(0, clampedOffsetY, 0).applyQuaternion(parentWorldQuat.invert())
        pelvisBone.position.add(localDelta)
        pelvisBone.updateMatrixWorld(true)
        report.pelvisOffsetY = clampedOffsetY
      }
    }

    // 3. Solve each planted limb with analytic 2-bone IK (or CCD for 4+ bones) & blend foot orientation
    for (const entry of desiredTargets.values()) {
      const bones = entry.limb.orderedBoneIds
        .map((id) => options.registry.get_bone_by_id(id))
        .filter((b): b is Bone => b !== undefined)

      if (bones.length < 3) continue
      const ankleBone = bones[bones.length - 1]

      let supportWeight = entry.planted && entry.rejectedReason === undefined ? 1 : 0
      let footPitchRad = 0
      let toePivotRad = 0

      if (entry.planted && entry.rejectedReason === undefined) {
        const heelWorld = new Vector3(...entry.limb.heelOffset).applyMatrix4(ankleBone.matrixWorld)
        const soleWorld = new Vector3(...entry.limb.soleOffset).applyMatrix4(ankleBone.matrixWorld)
        const toeWorld = new Vector3(...entry.limb.toeOffset).applyMatrix4(ankleBone.matrixWorld)
        const track = options.contactTracks.get(entry.limb.limbId)
        let plantedProgress = 0.5
        if (track !== undefined) {
          const activeIv = track.intervals.find((iv) => options.nextClipTime >= iv.startTime && options.nextClipTime <= iv.endTime)
          if (activeIv !== undefined && activeIv.endTime > activeIv.startTime) {
            plantedProgress = (options.nextClipTime - activeIv.startTime) / (activeIv.endTime - activeIv.startTime)
          }
        }
        const roll = LocomotionSystem.evaluate_foot_roll({
          limb: entry.limb,
          heelWorld,
          soleWorld,
          toeWorld,
          world: options.world,
          plantedProgress,
          planted: true
        })
        supportWeight = roll.supportWeight
        footPitchRad = roll.footPitchRad
        toePivotRad = roll.toePivotRad

        if (bones.length === 3) {
          this.solve_two_bone_ik(
            bones[0],
            bones[1],
            bones[2],
            entry.targetWorld,
            new Vector3(...entry.limb.poleDirection)
          )
        } else {
          this.solve_ccd_ik(bones, entry.targetWorld, 8)
        }
        this.align_foot_to_normal(ankleBone, entry.surfaceNormal, 0.7 * Math.max(0.35, supportWeight), footPitchRad * 0.35 + toePivotRad * 0.25)
      }

      ankleBone.updateMatrixWorld(true)
      const solvedFoot = ankleBone.getWorldPosition(new Vector3())
      report.limbStates.push({
        limbId: entry.limb.limbId,
        planted: entry.planted,
        anchored: this.plantedAnchors.has(entry.limb.limbId),
        targetWorld: entry.targetWorld.clone(),
        solvedFootWorld: solvedFoot,
        reachErrorMeters: solvedFoot.distanceTo(entry.targetWorld),
        supportWeight,
        footPitchRad,
        toePivotRad,
        rejectedReason: entry.rejectedReason
      })
    }

    return report
  }

  /**
   * Analytic two-bone IK (hip -> knee -> ankle) preserving segment lengths L1 and L2
   * and aligning the bend plane toward the limb's pole direction.
   */
  public solve_two_bone_ik (
    hip: Bone,
    knee: Bone,
    ankle: Bone,
    targetWorld: Vector3,
    poleDirectionLocal: Vector3
  ): void {
    hip.updateMatrixWorld(true)
    const hipPos = hip.getWorldPosition(new Vector3())
    const kneePos = knee.getWorldPosition(new Vector3())
    const anklePos = ankle.getWorldPosition(new Vector3())

    const L1 = hipPos.distanceTo(kneePos)
    const L2 = kneePos.distanceTo(anklePos)
    if (L1 < 1e-5 || L2 < 1e-5) return

    const toTarget = new Vector3().subVectors(targetWorld, hipPos)
    const maxReach = (L1 + L2) * 0.999
    const minReach = Math.abs(L1 - L2) + 1e-4
    const dist = Math.max(minReach, Math.min(maxReach, toTarget.length()))
    if (dist < 1e-6) return

    const targetDir = toTarget.clone().normalize()

    // Determine world pole vector (relative to hip parent orientation)
    const hipParentQuat = hip.parent !== null
      ? hip.parent.getWorldQuaternion(new Quaternion())
      : new Quaternion()
    const worldPole = poleDirectionLocal.clone().applyQuaternion(hipParentQuat).normalize()
    // Project pole orthogonal to targetDir
    const bendDir = worldPole.clone().addScaledVector(targetDir, -worldPole.dot(targetDir))
    if (bendDir.lengthSq() < 1e-6) {
      bendDir.set(0, 0, 1).addScaledVector(targetDir, -targetDir.z)
    }
    bendDir.normalize()

    // Law of cosines for hip angle alpha
    const cosAlpha = Math.max(-1, Math.min(1, (L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist)))
    const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha))
    const desiredKneePos = hipPos.clone()
      .addScaledVector(targetDir, L1 * cosAlpha)
      .addScaledVector(bendDir, L1 * sinAlpha)

    // Rotate hip so (knee - hip) points toward (desiredKneePos - hip)
    this.rotate_bone_aim(hip, kneePos.clone().sub(hipPos), desiredKneePos.clone().sub(hipPos))

    // Recompute actual knee & ankle world positions after hip rotation
    hip.updateMatrixWorld(true)
    const newKneePos = knee.getWorldPosition(new Vector3())
    const newAnklePos = ankle.getWorldPosition(new Vector3())
    const clampedTarget = hipPos.clone().addScaledVector(targetDir, dist)
    this.rotate_bone_aim(knee, newAnklePos.clone().sub(newKneePos), clampedTarget.clone().sub(newKneePos))
    knee.updateMatrixWorld(true)
  }

  private solve_ccd_ik (bones: Bone[], targetWorld: Vector3, iterations: number): void {
    const endEffector = bones[bones.length - 1]
    for (let iter = 0; iter < iterations; iter++) {
      for (let i = bones.length - 2; i >= 0; i--) {
        const bone = bones[i]
        bone.updateMatrixWorld(true)
        const bonePos = bone.getWorldPosition(new Vector3())
        const endPos = endEffector.getWorldPosition(new Vector3())
        if (endPos.distanceToSquared(targetWorld) < 1e-6) {
          return
        }
        const toEnd = endPos.sub(bonePos)
        const toTarget = targetWorld.clone().sub(bonePos)
        this.rotate_bone_aim(bone, toEnd, toTarget)
      }
    }
  }

  private rotate_bone_aim (bone: Bone, fromWorldDir: Vector3, toWorldDir: Vector3): void {
    if (fromWorldDir.lengthSq() < 1e-10 || toWorldDir.lengthSq() < 1e-10) {
      return
    }
    const a = fromWorldDir.clone().normalize()
    const b = toWorldDir.clone().normalize()
    const deltaWorld = new Quaternion().setFromUnitVectors(a, b)
    const currentWorld = bone.getWorldQuaternion(new Quaternion())
    const desiredWorld = deltaWorld.multiply(currentWorld)
    const parentWorld = bone.parent !== null
      ? bone.parent.getWorldQuaternion(new Quaternion())
      : new Quaternion()
    bone.quaternion.copy(parentWorld.invert().multiply(desiredWorld)).normalize()
    bone.updateMatrixWorld(true)
  }

  private align_foot_to_normal (ankleBone: Bone, surfaceNormal: Vector3, blend: number, pitchRollRad: number = 0): void {
    const up = new Vector3(0, 1, 0)
    const targetNormal = surfaceNormal.clone().normalize()
    const deltaWorld = new Quaternion().setFromUnitVectors(up, targetNormal)
    if (Math.abs(pitchRollRad) > 1e-4) {
      const rollQ = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.max(-0.55, Math.min(0.55, pitchRollRad)))
      deltaWorld.multiply(rollQ)
    }
    const currentWorld = ankleBone.getWorldQuaternion(new Quaternion())
    const alignedWorld = deltaWorld.clone().multiply(currentWorld)
    currentWorld.slerp(alignedWorld, blend)
    const parentWorld = ankleBone.parent !== null
      ? ankleBone.parent.getWorldQuaternion(new Quaternion())
      : new Quaternion()
    ankleBone.quaternion.copy(parentWorld.invert().multiply(currentWorld)).normalize()
    ankleBone.updateMatrixWorld(true)
  }
}
