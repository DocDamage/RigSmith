import {
  AnimationClip,
  Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  type Skeleton,
  Vector3,
  VectorKeyframeTrack
} from 'three'
import { GroundingSolver } from '../lib/contacts/GroundingSolver.ts'
import { PoseAdapter } from '../lib/motion-runtime/PoseBuffer.ts'
import { RigCapabilityMapper } from '../lib/rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../lib/rigging/RigIdentityRegistry.ts'

export interface SkeletonProportionMetrics {
  pelvisHeightMeters: number
  averageLegLengthMeters: number
  averageArmReachMeters: number
  shoulderWidthMeters: number
  boundingHeightMeters: number
}

export interface SmartRetargetOptions {
  /** Target -> Source bone name map */
  boneMappings: Map<string, string>
  /** Scale pelvis/root translations by target-to-source leg/pelvis proportion ratio (default true) */
  proportionAwareTranslation?: boolean
  /** Keep planted target feet grounded at floor height via 2-bone IK (default true) */
  preserveFootGrounding?: boolean
  /** Preserve relative hand-to-hand / weapon-grip offset via 2-bone arm IK (default false) */
  preserveWeaponGrip?: boolean
  groundY?: number
  sampleFps?: number
}

export interface RetargetFrameDiagnostic {
  time: number
  sourceFootHeightL: number
  targetFootHeightL: number
  footHeightErrorMeters: number
  handSeparationSourceMeters: number
  handSeparationTargetMeters: number
  handSeparationErrorMeters: number
}

export interface RetargetComparisonReport {
  sourceProportions: SkeletonProportionMetrics
  targetProportions: SkeletonProportionMetrics
  legScaleRatio: number
  armScaleRatio: number
  meanFootHeightErrorMeters: number
  maxFootPenetrationMeters: number
  meanHandSeparationErrorMeters: number
  synchronizedSamples: RetargetFrameDiagnostic[]
  warnings: string[]
}

export interface SmartRetargetResult {
  retargetedClip: AnimationClip
  report: RetargetComparisonReport
}

function find_bone_by_pattern (skeleton: Skeleton, patterns: RegExp[]): Bone | undefined {
  for (const p of patterns) {
    const found = skeleton.bones.find((b) => p.test(b.name))
    if (found !== undefined) return found
  }
  return undefined
}

function measure_chain_length (bones: Bone[]): number {
  let len = 0
  for (let i = 0; i < bones.length - 1; i++) {
    len += bones[i].getWorldPosition(new Vector3()).distanceTo(bones[i + 1].getWorldPosition(new Vector3()))
  }
  return len
}

/**
 * Priority 7: Smart Retargeting 2.0.
 * Proportion-aware motion transfer across dramatically different character heights/builds,
 * with optional foot-grounding and weapon-grip IK target preservation and side-by-side diagnostics.
 */
export class SmartRetargeter {
  public static measure_proportions (skeleton: Skeleton): SkeletonProportionMetrics {
    skeleton.bones.forEach((b) => { b.updateMatrixWorld(true) })
    const min = new Vector3(Infinity, Infinity, Infinity)
    const max = new Vector3(-Infinity, -Infinity, -Infinity)
    for (const b of skeleton.bones) {
      const p = b.getWorldPosition(new Vector3())
      min.min(p)
      max.max(p)
    }
    const boundingHeight = Number.isFinite(min.y) ? Math.max(0.2, max.y - min.y) : 1.7

    const pelvis = find_bone_by_pattern(skeleton, [/pelvis/i, /hips?/i]) ?? skeleton.bones[0]
    const pelvisHeight = pelvis !== undefined ? Math.max(0.2, pelvis.getWorldPosition(new Vector3()).y - (Number.isFinite(min.y) ? min.y : 0)) : boundingHeight * 0.52

    const thighL = find_bone_by_pattern(skeleton, [/thigh.*l|upleg.*l|left.*upleg/i])
    const shinL = find_bone_by_pattern(skeleton, [/shin.*l|calf.*l|leg.*l|left.*leg/i])
    const footL = find_bone_by_pattern(skeleton, [/foot.*l|left.*foot/i])
    const legBones = [thighL, shinL, footL].filter((b): b is Bone => b !== undefined)
    const legLength = legBones.length >= 2 ? measure_chain_length(legBones) : pelvisHeight * 0.92

    const armL = find_bone_by_pattern(skeleton, [/upperarm.*l|left.*arm|arm.*l/i])
    const foreL = find_bone_by_pattern(skeleton, [/lowerarm.*l|forearm.*l|left.*forearm/i])
    const handL = find_bone_by_pattern(skeleton, [/hand.*l|left.*hand/i])
    const armBones = [armL, foreL, handL].filter((b): b is Bone => b !== undefined)
    const armReach = armBones.length >= 2 ? measure_chain_length(armBones) : boundingHeight * 0.35

    const armR = find_bone_by_pattern(skeleton, [/upperarm.*r|right.*arm|arm.*r/i])
    const shoulderWidth = armL !== undefined && armR !== undefined
      ? armL.getWorldPosition(new Vector3()).distanceTo(armR.getWorldPosition(new Vector3()))
      : boundingHeight * 0.24

    return {
      pelvisHeightMeters: Number(pelvisHeight.toFixed(4)),
      averageLegLengthMeters: Number(Math.max(0.15, legLength).toFixed(4)),
      averageArmReachMeters: Number(Math.max(0.15, armReach).toFixed(4)),
      shoulderWidthMeters: Number(Math.max(0.1, shoulderWidth).toFixed(4)),
      boundingHeightMeters: Number(boundingHeight.toFixed(4))
    }
  }

  public static retarget (
    sourceClip: AnimationClip,
    sourceSkeleton: Skeleton,
    targetSkeleton: Skeleton,
    options: SmartRetargetOptions
  ): SmartRetargetResult {
    const srcReg = new RigIdentityRegistry('retarget_src', 'custom')
    srcReg.register_skeleton(sourceSkeleton)
    const tgtReg = new RigIdentityRegistry('retarget_tgt', 'custom')
    tgtReg.register_skeleton(targetSkeleton)

    const srcRest = PoseAdapter.capture_rest_pose(sourceSkeleton, srcReg)
    const tgtRest = PoseAdapter.capture_rest_pose(targetSkeleton, tgtReg)

    const srcProps = this.measure_proportions(sourceSkeleton)
    const tgtProps = this.measure_proportions(targetSkeleton)
    const legScaleRatio = Number((tgtProps.averageLegLengthMeters / Math.max(0.1, srcProps.averageLegLengthMeters)).toFixed(4))
    const armScaleRatio = Number((tgtProps.averageArmReachMeters / Math.max(0.1, srcProps.averageArmReachMeters)).toFixed(4))
    const pelvisScaleY = Number((tgtProps.pelvisHeightMeters / Math.max(0.1, srcProps.pelvisHeightMeters)).toFixed(4))

    const tgtProfile = RigCapabilityMapper.build_profile(targetSkeleton, tgtReg)
    const srcFootL = find_bone_by_pattern(sourceSkeleton, [/foot.*l|left.*foot/i])
    const tgtFootL = find_bone_by_pattern(targetSkeleton, [/foot.*l|left.*foot/i])
    const srcHandL = find_bone_by_pattern(sourceSkeleton, [/hand.*l|left.*hand/i])
    const srcHandR = find_bone_by_pattern(sourceSkeleton, [/hand.*r|right.*hand/i])
    const tgtHandL = find_bone_by_pattern(targetSkeleton, [/hand.*l|left.*hand/i])
    const tgtHandR = find_bone_by_pattern(targetSkeleton, [/hand.*r|right.*hand/i])

    const tgtArmChainL = [
      find_bone_by_pattern(targetSkeleton, [/upperarm.*l|left.*arm|arm.*l/i]),
      find_bone_by_pattern(targetSkeleton, [/lowerarm.*l|forearm.*l|left.*forearm/i]),
      tgtHandL
    ].filter((b): b is Bone => b !== undefined)

    const fps = Math.max(12, Math.min(60, options.sampleFps ?? 30))
    const duration = Math.max(0.1, sourceClip.duration)
    const steps = Math.max(2, Math.round(duration * fps))
    const sampleTimes: number[] = []

    const posBuckets = new Map<Bone, number[]>()
    const rotBuckets = new Map<Bone, number[]>()
    for (const b of targetSkeleton.bones) {
      posBuckets.set(b, [])
      rotBuckets.set(b, [])
    }

    const groundY = options.groundY ?? 0
    const groundingIK = new GroundingSolver()
    const synchronizedSamples: RetargetFrameDiagnostic[] = []
    let sumFootErr = 0
    let maxPenetration = 0
    let sumHandErr = 0

    // Compute world-space rest-pose offset per mapped bone to preserve target rest orientation
    const srcRestWorldQuat = new Map<string, Quaternion>()
    const tgtRestWorldQuat = new Map<string, Quaternion>()
    PoseAdapter.apply_pose_to_skeleton(srcRest, sourceSkeleton, srcReg)
    sourceSkeleton.bones.forEach((b) => {
      b.updateMatrixWorld(true)
      srcRestWorldQuat.set(b.name, b.getWorldQuaternion(new Quaternion()))
    })
    PoseAdapter.apply_pose_to_skeleton(tgtRest, targetSkeleton, tgtReg)
    targetSkeleton.bones.forEach((b) => {
      b.updateMatrixWorld(true)
      tgtRestWorldQuat.set(b.name, b.getWorldQuaternion(new Quaternion()))
    })

    const tgtPelvis = tgtReg.get_bone_by_id(tgtProfile.pelvisBoneId)
    const srcPelvisName = tgtPelvis !== undefined ? options.boneMappings.get(tgtPelvis.name) : undefined
    const srcPelvis = srcPelvisName !== undefined ? sourceSkeleton.bones.find((b) => b.name === srcPelvisName) : undefined

    try {
      for (let i = 0; i <= steps; i++) {
        const t = Math.min(duration, (i / steps) * duration)
        sampleTimes.push(t)

        // 1. Sample source pose
        const srcPose = PoseAdapter.sample_clip_to_pose(sourceClip, t, false, srcRest, sourceSkeleton, srcReg)
        PoseAdapter.apply_pose_to_skeleton(srcPose, sourceSkeleton, srcReg)
        sourceSkeleton.bones.forEach((b) => { b.updateMatrixWorld(true) })

        // Reset target to rest pose first
        PoseAdapter.apply_pose_to_skeleton(tgtRest, targetSkeleton, tgtReg)
        targetSkeleton.bones.forEach((b) => { b.updateMatrixWorld(true) })

        // 2. Proportion-aware pelvis translation + swing-twist world rotation transfer
        for (const tgtBone of targetSkeleton.bones) {
          const srcName = options.boneMappings.get(tgtBone.name)
          if (srcName === undefined) continue
          const srcBone = sourceSkeleton.bones.find((b) => b.name === srcName)
          if (srcBone === undefined) continue

          const sRestQ = srcRestWorldQuat.get(srcBone.name) ?? new Quaternion()
          const tRestQ = tgtRestWorldQuat.get(tgtBone.name) ?? new Quaternion()
          const sCurrQ = srcBone.getWorldQuaternion(new Quaternion())
          // World-space delta rotation from source rest to source current pose
          const deltaWorld = sCurrQ.clone().multiply(sRestQ.clone().invert())
          const desiredTgtWorldQ = deltaWorld.multiply(tRestQ).normalize()

          const parentWorldQ = tgtBone.parent instanceof Bone
            ? tgtBone.parent.getWorldQuaternion(new Quaternion())
            : new Quaternion()
          tgtBone.quaternion.copy(parentWorldQ.invert().multiply(desiredTgtWorldQ)).normalize()

          // Scale root/pelvis displacement proportionally
          if ((options.proportionAwareTranslation ?? true) && (tgtBone === tgtPelvis || tgtBone === targetSkeleton.bones[0])) {
            const tgtId = tgtReg.get_bone_id(tgtBone)!
            const srcId = srcReg.get_bone_id(srcBone)!
            const sRestTr = srcRest.get(srcId)
            const sCurrTr = srcPose.get(srcId)
            const tRestTr = tgtRest.get(tgtId)
            if (sRestTr !== undefined && sCurrTr !== undefined && tRestTr !== undefined) {
              const deltaPos = new Vector3(...sCurrTr.position).sub(new Vector3(...sRestTr.position))
              tgtBone.position.set(
                tRestTr.position[0] + deltaPos.x * legScaleRatio,
                tRestTr.position[1] + deltaPos.y * pelvisScaleY,
                tRestTr.position[2] + deltaPos.z * legScaleRatio
              )
            }
          }
          tgtBone.updateMatrixWorld(true)
        }

        // 3. Optional Foot Grounding IK target preservation
        if (options.preserveFootGrounding ?? true) {
          for (const limb of tgtProfile.supportLimbs) {
            const limbBones = limb.orderedBoneIds
              .map((id) => tgtReg.get_bone_by_id(id))
              .filter((b): b is Bone => b !== undefined)
            if (limbBones.length < 3) continue
            const ankle = limbBones[limbBones.length - 1]
            ankle.updateMatrixWorld(true)
            const anklePos = ankle.getWorldPosition(new Vector3())
            const minAnkleY = groundY - limb.soleOffset[1]
            // Clamp penetration or lock planted feet near ground
            if (anklePos.y < minAnkleY || (srcFootL !== undefined && srcFootL.getWorldPosition(new Vector3()).y <= groundY + 0.09)) {
              const targetWorld = new Vector3(anklePos.x, Math.max(minAnkleY, anklePos.y < minAnkleY ? minAnkleY : minAnkleY), anklePos.z)
              groundingIK.solve_two_bone_ik(
                limbBones[0],
                limbBones[1],
                limbBones[2],
                targetWorld,
                new Vector3(...limb.poleDirection)
              )
            }
          }
        }

        // 4. Optional Two-Hand Weapon Grip IK preservation
        if (options.preserveWeaponGrip && srcHandL !== undefined && srcHandR !== undefined && tgtHandL !== undefined && tgtHandR !== undefined && tgtArmChainL.length === 3) {
          const srcGripVec = new Vector3().subVectors(
            srcHandL.getWorldPosition(new Vector3()),
            srcHandR.getWorldPosition(new Vector3())
          ).multiplyScalar(armScaleRatio)
          const desiredHandL = tgtHandR.getWorldPosition(new Vector3()).add(srcGripVec)
          groundingIK.solve_two_bone_ik(
            tgtArmChainL[0],
            tgtArmChainL[1],
            tgtArmChainL[2],
            desiredHandL,
            new Vector3(0, 0, -1)
          )
        }

        // Record baked target transforms + side-by-side frame diagnostics
        targetSkeleton.bones.forEach((b) => {
          b.updateMatrixWorld(true)
          posBuckets.get(b)!.push(b.position.x, b.position.y, b.position.z)
          rotBuckets.get(b)!.push(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w)
        })

        const sFootY = srcFootL?.getWorldPosition(new Vector3()).y ?? groundY
        const tFootY = tgtFootL?.getWorldPosition(new Vector3()).y ?? groundY
        const footErr = Math.abs(tFootY - sFootY * legScaleRatio)
        sumFootErr += footErr
        if (tFootY < groundY) {
          maxPenetration = Math.max(maxPenetration, groundY - tFootY)
        }

        const srcHandDist = srcHandL !== undefined && srcHandR !== undefined
          ? srcHandL.getWorldPosition(new Vector3()).distanceTo(srcHandR.getWorldPosition(new Vector3()))
          : 0
        const tgtHandDist = tgtHandL !== undefined && tgtHandR !== undefined
          ? tgtHandL.getWorldPosition(new Vector3()).distanceTo(tgtHandR.getWorldPosition(new Vector3()))
          : 0
        const handErr = Math.abs(tgtHandDist - srcHandDist * armScaleRatio)
        sumHandErr += handErr

        synchronizedSamples.push({
          time: Number(t.toFixed(3)),
          sourceFootHeightL: Number(sFootY.toFixed(4)),
          targetFootHeightL: Number(tFootY.toFixed(4)),
          footHeightErrorMeters: Number(footErr.toFixed(4)),
          handSeparationSourceMeters: Number(srcHandDist.toFixed(4)),
          handSeparationTargetMeters: Number(tgtHandDist.toFixed(4)),
          handSeparationErrorMeters: Number(handErr.toFixed(4))
        })
      }
    } finally {
      PoseAdapter.apply_pose_to_skeleton(srcRest, sourceSkeleton, srcReg)
      PoseAdapter.apply_pose_to_skeleton(tgtRest, targetSkeleton, tgtReg)
    }

    const tracks = []
    for (const b of targetSkeleton.bones) {
      tracks.push(new VectorKeyframeTrack(`${b.name}.position`, sampleTimes, posBuckets.get(b)!))
      tracks.push(new QuaternionKeyframeTrack(`${b.name}.quaternion`, sampleTimes, rotBuckets.get(b)!))
    }

    const warnings: string[] = []
    if (legScaleRatio < 0.6 || legScaleRatio > 1.6) {
      warnings.push(`Large leg proportion difference (ratio=${legScaleRatio}x); stride and pelvis translations were scaled proportionally.`)
    }
    if (srcPelvis === undefined || tgtPelvis === undefined) {
      warnings.push('Pelvis mapping missing; root height scaling may be approximate.')
    }

    const sampleCount = Math.max(1, synchronizedSamples.length)
    return {
      retargetedClip: new AnimationClip(`${sourceClip.name}_smart2`, duration, tracks),
      report: {
        sourceProportions: srcProps,
        targetProportions: tgtProps,
        legScaleRatio,
        armScaleRatio,
        meanFootHeightErrorMeters: Number((sumFootErr / sampleCount).toFixed(4)),
        maxFootPenetrationMeters: Number(maxPenetration.toFixed(4)),
        meanHandSeparationErrorMeters: Number((sumHandErr / sampleCount).toFixed(4)),
        synchronizedSamples,
        warnings
      }
    }
  }
}
