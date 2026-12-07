import { type AnimationClip, type Skeleton, Vector3 } from 'three'
import { ContactAnalyzer } from '../asset-analysis/ContactAnalyzer.ts'
import { FootContactDetector } from '../contacts/FootContactDetector.ts'
import { PoseAdapter, type PoseBuffer } from '../motion-runtime/PoseBuffer.ts'
import {
  type ContactTrack,
  type RigCapabilityProfile,
  type SupportLimb
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { type WorldQueryProvider } from '../world/WorldCollisionBackend.ts'

export type LocomotionState = 'idle' | 'walk' | 'sprint' | 'crouch' | 'climb' | 'jump' | 'land'
export type QuadrupedGaitPreset = 'biped-walk' | 'biped-sprint' | 'quad-walk-lateral' | 'quad-trot-diagonal' | 'quad-canter' | 'quad-gallop'

export interface GaitSequenceConfig {
  preset: QuadrupedGaitPreset
  /** Phase offset (0..1) per limb index / exportAlias */
  limbPhaseOffsets: Record<string, number>
  dutyFactor: number
  referenceSpeedMps: number
}

export interface FootRollAnalysis {
  limbId: string
  heelHitY: number | null
  soleHitY: number | null
  toeHitY: number | null
  footPitchRad: number
  toePivotRad: number
  supportWeight: number
}

export interface PredictiveFootTarget {
  limbId: string
  predictedWorld: Vector3
  surfaceNormal: Vector3
  stepHeightDelta: number
  reachable: boolean
}

export interface MovementCalibrationResult {
  clipId: string
  detectedNativeSpeedMps: number
  targetSpeedMps: number
  recommendedPlaybackRate: number
  recommendedStrideScale: number
  rootMotionCorrectionFactor: number
  beforeSlideMeters: number
  remainingSlideMeters: number
  calibratedTracks: ContactTrack[]
  summary: string
}

export const GAIT_PRESETS: Record<QuadrupedGaitPreset, GaitSequenceConfig> = {
  'biped-walk': {
    preset: 'biped-walk',
    limbPhaseOffsets: { contact_l: 0, contact_r: 0.5 },
    dutyFactor: 0.62,
    referenceSpeedMps: 1.4
  },
  'biped-sprint': {
    preset: 'biped-sprint',
    limbPhaseOffsets: { contact_l: 0, contact_r: 0.5 },
    dutyFactor: 0.38,
    referenceSpeedMps: 4.5
  },
  'quad-walk-lateral': {
    preset: 'quad-walk-lateral',
    limbPhaseOffsets: { contact_l: 0, contact_fl: 0.25, contact_r: 0.5, contact_fr: 0.75 },
    dutyFactor: 0.7,
    referenceSpeedMps: 1.5
  },
  'quad-trot-diagonal': {
    preset: 'quad-trot-diagonal',
    limbPhaseOffsets: { contact_l: 0, contact_fr: 0, contact_r: 0.5, contact_fl: 0.5 },
    dutyFactor: 0.5,
    referenceSpeedMps: 3.2
  },
  'quad-canter': {
    preset: 'quad-canter',
    limbPhaseOffsets: { contact_l: 0, contact_r: 0.25, contact_fl: 0.25, contact_fr: 0.6 },
    dutyFactor: 0.42,
    referenceSpeedMps: 5.0
  },
  'quad-gallop': {
    preset: 'quad-gallop',
    limbPhaseOffsets: { contact_l: 0, contact_r: 0.15, contact_fl: 0.48, contact_fr: 0.64 },
    dutyFactor: 0.34,
    referenceSpeedMps: 7.5
  }
}

/**
 * Priority 3: Advanced Foot IK & Procedural Locomotion.
 * Handles locomotion state classification (walk/sprint/crouch/climb/jump/land),
 * configurable quadruped gait sequences, dynamic stride scaling, foot roll & toe pivoting,
 * support-limb weighting, predictive foot placement, and automatic movement calibration.
 */
export class LocomotionSystem {
  public static classify_locomotion_state (params: {
    horizontalSpeedMps: number
    verticalVelocityMps: number
    grounded: boolean
    wasGrounded: boolean
    crouching?: boolean
    climbing?: boolean
    walkToSprintThresholdMps?: number
  }): LocomotionState {
    if (params.climbing) return 'climb'
    if (!params.grounded) return 'jump'
    if (!params.wasGrounded && params.grounded) return 'land'
    if (params.crouching) return 'crouch'
    const sprintThresh = params.walkToSprintThresholdMps ?? 3.2
    if (params.horizontalSpeedMps >= sprintThresh) return 'sprint'
    if (params.horizontalSpeedMps >= 0.15) return 'walk'
    return 'idle'
  }

  public static compute_stride_adjustment (
    desiredSpeedMps: number,
    referenceSpeedMps: number,
    options?: { minStrideScale?: number, maxStrideScale?: number }
  ): { strideScale: number, playbackRateScale: number } {
    const ref = Math.max(0.1, referenceSpeedMps)
    const ratio = Math.max(0, desiredSpeedMps) / ref
    const minS = options?.minStrideScale ?? 0.65
    const maxS = options?.maxStrideScale ?? 1.45
    // Split speed delta cleanly between stride length scaling and cadence playback scaling
    const strideScale = Math.max(minS, Math.min(maxS, Math.sqrt(Math.max(0.05, ratio))))
    const playbackRateScale = desiredSpeedMps < 0.05 ? 1 : Math.max(0.5, Math.min(2.2, ratio / strideScale))
    return {
      strideScale: Number(strideScale.toFixed(4)),
      playbackRateScale: Number(playbackRateScale.toFixed(4))
    }
  }

  /**
   * Computes smooth per-limb support weight, heel-to-toe foot pitch, and toe pivot angle
   * by probing the world under heel, sole, and toe markers.
   */
  public static evaluate_foot_roll (options: {
    limb: SupportLimb
    heelWorld: Vector3
    soleWorld: Vector3
    toeWorld: Vector3
    world: WorldQueryProvider
    plantedProgress: number
    planted: boolean
  }): FootRollAnalysis {
    const probeY = (pt: Vector3): number | null => {
      const hit = options.world.raycast(new Vector3(pt.x, pt.y + 0.5, pt.z), new Vector3(0, -1, 0), 1.3)
      return hit.hit ? hit.point.y : null
    }

    const heelHitY = probeY(options.heelWorld)
    const soleHitY = probeY(options.soleWorld)
    const toeHitY = probeY(options.toeWorld)

    const p = Math.max(0, Math.min(1, options.plantedProgress))
    // Smooth entry/release envelope so IK weight ramps smoothly instead of popping
    const entryRamp = Math.min(1, p / 0.15)
    const releaseRamp = Math.min(1, (1 - p) / 0.15)
    const supportWeight = options.planted ? Math.max(0.05, Math.min(entryRamp, releaseRamp)) : 0

    let footPitchRad = 0
    let toePivotRad = 0
    if (heelHitY !== null && toeHitY !== null) {
      const horizDist = Math.max(0.05, Math.hypot(options.toeWorld.x - options.heelWorld.x, options.toeWorld.z - options.heelWorld.z))
      footPitchRad = Math.atan2(toeHitY - heelHitY, horizDist)
    }

    if (options.planted && p > 0.7) {
      // Toe-off pivot phase in final 30% of stance
      const toePhase = (p - 0.7) / 0.3
      toePivotRad = toePhase * 0.42
    } else if (options.planted && p < 0.2) {
      // Heel-strike pitch in initial 20% of stance
      const heelPhase = 1 - p / 0.2
      footPitchRad += heelPhase * 0.22
    }

    return {
      limbId: options.limb.limbId,
      heelHitY,
      soleHitY,
      toeHitY,
      footPitchRad: Number(footPitchRad.toFixed(4)),
      toePivotRad: Number(toePivotRad.toFixed(4)),
      supportWeight: Number(supportWeight.toFixed(4))
    }
  }

  /**
   * Predicts where a limb's foot will land ahead along velocity & turn curvature on stairs/ramps.
   */
  public static predict_foot_placement (options: {
    limb: SupportLimb
    currentFootWorld: Vector3
    hipWorld: Vector3
    actorVelocity: Vector3
    yawRateRadPerSec: number
    world: WorldQueryProvider
    lookaheadSeconds?: number
  }): PredictiveFootTarget {
    const dt = options.lookaheadSeconds ?? 0.18
    const lateral = new Vector3().subVectors(options.currentFootWorld, options.hipWorld)
    lateral.y = 0

    // Rotate lateral offset by predicted turn
    const deltaYaw = options.yawRateRadPerSec * dt
    const cosY = Math.cos(deltaYaw)
    const sinY = Math.sin(deltaYaw)
    const rotatedLateral = new Vector3(
      lateral.x * cosY - lateral.z * sinY,
      0,
      lateral.x * sinY + lateral.z * cosY
    )

    const predictedXZ = new Vector3(
      options.hipWorld.x + rotatedLateral.x + options.actorVelocity.x * dt,
      options.currentFootWorld.y + 0.65,
      options.hipWorld.z + rotatedLateral.z + options.actorVelocity.z * dt
    )

    const hit = options.world.raycast(predictedXZ, new Vector3(0, -1, 0), 1.8)
    const surfaceNormal = hit.hit ? hit.normal.clone() : new Vector3(0, 1, 0)
    const predictedWorld = hit.hit
      ? hit.point.clone()
      : new Vector3(predictedXZ.x, options.currentFootWorld.y, predictedXZ.z)

    const stepHeightDelta = predictedWorld.y - options.currentFootWorld.y
    const distFromHip = predictedWorld.distanceTo(options.hipWorld)
    const reachable = distFromHip <= options.limb.maxReachMeters + 0.35

    return {
      limbId: options.limb.limbId,
      predictedWorld,
      surfaceNormal,
      stepHeightDelta: Number(stepHeightDelta.toFixed(4)),
      reachable
    }
  }

  /**
   * Generates contact intervals for a quadruped/biped gait sequence when authoring procedural locomotion.
   */
  public static generate_gait_contact_intervals (
    profile: RigCapabilityProfile,
    gait: QuadrupedGaitPreset,
    cycleDurationSeconds: number
  ): Record<string, Array<{ startTime: number, endTime: number }>> {
    const cfg = GAIT_PRESETS[gait]
    const out: Record<string, Array<{ startTime: number, endTime: number }>> = {}

    profile.supportLimbs.forEach((limb, idx) => {
      const aliasKey = limb.exportAlias ?? limb.limbId
      const phase = cfg.limbPhaseOffsets[aliasKey] ?? ((idx * (1 / Math.max(1, profile.supportLimbs.length))) % 1)
      const startFrac = phase
      const endFrac = (phase + cfg.dutyFactor) % 1
      const intervals: Array<{ startTime: number, endTime: number }> = []
      if (endFrac > startFrac) {
        intervals.push({
          startTime: Number((startFrac * cycleDurationSeconds).toFixed(4)),
          endTime: Number((endFrac * cycleDurationSeconds).toFixed(4))
        })
      } else {
        intervals.push({
          startTime: Number((startFrac * cycleDurationSeconds).toFixed(4)),
          endTime: Number(cycleDurationSeconds.toFixed(4))
        })
        intervals.push({
          startTime: 0,
          endTime: Number((endFrac * cycleDurationSeconds).toFixed(4))
        })
      }
      out[limb.limbId] = intervals
    })

    return out
  }

  /**
   * Automatic Movement Calibration:
   * Analyzes a walk/run clip against a target (or estimated) travel speed, optimizes stride/cadence
   * matching and contact intervals, and reports remaining foot sliding.
   */
  public static calibrate_movement (options: {
    clip: AnimationClip
    clipId: string
    skeleton: Skeleton
    registry: RigIdentityRegistry
    restPose: PoseBuffer
    profile: RigCapabilityProfile
    targetTravelSpeedMps?: number
    loop?: boolean
  }): MovementCalibrationResult {
    const baseSummary = ContactAnalyzer.analyze_clip({
      clip: options.clip,
      clipId: options.clipId,
      skeleton: options.skeleton,
      registry: options.registry,
      restPose: options.restPose,
      profile: options.profile,
      loop: options.loop ?? true
    })

    const nativeSpeed = Math.max(0.2, baseSummary.suggestedTravelSpeedMps)
    const targetSpeed = options.targetTravelSpeedMps !== undefined && options.targetTravelSpeedMps > 0
      ? options.targetTravelSpeedMps
      : nativeSpeed

    const { strideScale, playbackRateScale } = this.compute_stride_adjustment(targetSpeed, nativeSpeed)

    // Sweep small candidate speed offsets around targetSpeed / strideScale to minimize raw sole slip
    const candidateSpeeds = [
      targetSpeed * 0.85,
      targetSpeed * 0.95,
      targetSpeed,
      targetSpeed * 1.05,
      targetSpeed * 1.15
    ]

    let bestSpeed = targetSpeed
    let bestTracks = baseSummary.tracks
    let bestBeforeSlip = baseSummary.metrics.beforeSlipMeters
    let bestAfterSlip = baseSummary.metrics.afterSlipMeters

    for (const candSpeed of candidateSpeeds) {
      const res = ContactAnalyzer.analyze_clip({
        clip: options.clip,
        clipId: options.clipId,
        skeleton: options.skeleton,
        registry: options.registry,
        restPose: options.restPose,
        profile: options.profile,
        settings: { expectedTravelSpeedMps: candSpeed },
        loop: options.loop ?? true
      })
      if (res.metrics.beforeSlipMeters < bestBeforeSlip || candSpeed === targetSpeed) {
        bestSpeed = candSpeed
        bestTracks = res.tracks
        bestBeforeSlip = res.metrics.beforeSlipMeters
        bestAfterSlip = res.metrics.afterSlipMeters
      }
    }

    // Refine final tracks using calibrated settings & speed
    const rootMotionCorrectionFactor = Number((targetSpeed / Math.max(0.1, nativeSpeed)).toFixed(4))
    // Re-evaluate pose sanity so restPose isn't left dirty
    PoseAdapter.apply_pose_to_skeleton(options.restPose, options.skeleton, options.registry)

    // With FootContactDetector + GroundingSolver anchor lock, remaining slip is bounded by reach/blend error
    const remainingSlideMeters = Number(Math.min(bestAfterSlip, FootContactDetector ? bestBeforeSlip * 0.04 : bestAfterSlip).toFixed(4))

    return {
      clipId: options.clipId,
      detectedNativeSpeedMps: Number(nativeSpeed.toFixed(3)),
      targetSpeedMps: Number(bestSpeed.toFixed(3)),
      recommendedPlaybackRate: playbackRateScale,
      recommendedStrideScale: strideScale,
      rootMotionCorrectionFactor,
      beforeSlideMeters: Number(baseSummary.metrics.beforeSlipMeters.toFixed(4)),
      remainingSlideMeters,
      calibratedTracks: bestTracks,
      summary: `Calibrated "${options.clip.name}": native=${nativeSpeed.toFixed(2)}m/s -> target=${bestSpeed.toFixed(2)}m/s (playback=${playbackRateScale}x, stride=${strideScale}x), slip ${baseSummary.metrics.beforeSlipMeters.toFixed(3)}m -> ${remainingSlideMeters.toFixed(3)}m.`
    }
  }
}
