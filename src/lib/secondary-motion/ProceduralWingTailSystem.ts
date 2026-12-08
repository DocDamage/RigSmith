import {
  AnimationClip,
  type Bone,
  Euler,
  Quaternion,
  QuaternionKeyframeTrack,
  type Skeleton,
  Vector3,
  VectorKeyframeTrack
} from 'three'
import { PoseAdapter, type PoseBuffer } from '../motion-runtime/PoseBuffer.ts'
import { type SecondaryChainDefinition } from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

export type WingFlightMode = 'flap' | 'glide' | 'hover' | 'fold'
export type TailBehaviorPreset = 'idle-sway' | 'curl' | 'coil' | 'strike' | 'counterbalance'

export interface WingRigConfig {
  rigId?: string
  wingId: string
  side: 'left' | 'right'
  shoulderBoneId: string
  elbowBoneId: string | null
  wristBoneId: string | null
  digitBoneIds: string[][]
  wingSpanMeters: number
  flapFrequencyHz: number
  strokeAmplitudeRad: number
  upstrokeFoldRatio: number
  fingerSpreadAmount: number
  membraneTension: number
  tipFollowThroughLag: number
  bodyBobMeters: number
  flightMode: WingFlightMode
}

export interface TailProceduralConfig {
  rigId?: string
  chainId: string
  preset: TailBehaviorPreset
  intensity: number
  frequencyHz: number
  curlAngleRad: number
  strikeTargetSide: 'left' | 'right' | 'center'
  counterbalanceTurnRate: number
  anatomicalMaxYawRad: number
  anatomicalMaxPitchRad: number
  physicsBlend: number
}

function clamp (v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

/**
 * Priority 5: Procedural Wings & Tails.
 * Provides wing-fold controls, finger spread, membrane deformation hints, flap/glide/hover flight
 * cycle generator (producing editable, bakeable baseline clips), and controlled tail curl,
 * coil, strike, counterbalance, anatomical limits, and bone-distribution weights.
 */
export class ProceduralWingTailSystem {
  public static create_default_wing_config (
    side: 'left' | 'right',
    chainBoneIds: string[],
    digitBoneIds: string[][] = [],
    wingSpanMeters: number = 2.2
  ): WingRigConfig {
    return {
      wingId: `wing_${side}`,
      side,
      shoulderBoneId: chainBoneIds[0] ?? '',
      elbowBoneId: chainBoneIds[1] ?? null,
      wristBoneId: chainBoneIds[2] ?? chainBoneIds[1] ?? null,
      digitBoneIds,
      wingSpanMeters,
      flapFrequencyHz: 1.6,
      strokeAmplitudeRad: 0.65,
      upstrokeFoldRatio: 0.45,
      fingerSpreadAmount: 0.32,
      membraneTension: 0.8,
      tipFollowThroughLag: 0.25,
      bodyBobMeters: 0.14,
      flightMode: 'flap'
    }
  }

  /**
   * Automatic bone distribution weights (0..1) along a tail chain:
   * root segments remain stable while distal segments progressively flex/coil.
   */
  public static compute_tail_distribution_weights (segmentCount: number): number[] {
    const n = Math.max(1, segmentCount)
    const out: number[] = []
    for (let i = 0; i < n; i++) {
      const t = (i + 1) / n
      out.push(Number((0.25 + 0.75 * Math.pow(t, 1.35)).toFixed(4)))
    }
    return out
  }

  /**
   * Evaluates procedural wing poses into `pose` at `timeSeconds` for a single WingRigConfig.
   */
  public static evaluate_wing_pose (options: {
    config: WingRigConfig
    timeSeconds: number
    pose: PoseBuffer
    restPose: PoseBuffer
  }): { foldFactor: number, spreadFactor: number, strokeAngleRad: number } {
    const { config, timeSeconds, pose, restPose } = options
    const sign = config.side === 'left' ? 1 : -1
    const phase = timeSeconds * config.flapFrequencyHz * Math.PI * 2
    const lagPhase = phase - config.tipFollowThroughLag * Math.PI

    let strokeAngle: number
    let foldFactor = 0
    let spreadFactor = config.fingerSpreadAmount

    if (config.flightMode === 'fold') {
      foldFactor = 0.92
      spreadFactor = -0.35
      strokeAngle = -0.35
    } else if (config.flightMode === 'glide') {
      strokeAngle = Math.sin(phase * 0.35) * 0.08
      foldFactor = 0.08
      spreadFactor = config.fingerSpreadAmount * 0.95
    } else {
      const hoverBoost = config.flightMode === 'hover' ? 1.25 : 1.0
      const flapSin = Math.sin(phase)
      strokeAngle = flapSin * config.strokeAmplitudeRad * hoverBoost
      // Upstroke (flapSin > 0) folds wing to reduce air resistance; downstroke opens full span
      const upstrokePhase = Math.max(0, flapSin)
      foldFactor = upstrokePhase * config.upstrokeFoldRatio
      spreadFactor = config.fingerSpreadAmount * (1 - upstrokePhase * 0.45) * config.membraneTension
    }

    const apply_delta_euler = (boneId: string | null, rx: number, ry: number, rz: number): void => {
      if (boneId === null || boneId === '') return
      const rest = restPose.get(boneId)
      const curr = pose.get(boneId) ?? rest
      if (rest === undefined || curr === undefined) return
      const deltaQ = new Quaternion().setFromEuler(new Euler(rx, ry, rz, 'XYZ'))
      const baseQ = new Quaternion(...rest.rotation)
      const outQ = baseQ.multiply(deltaQ).normalize()
      pose.set(boneId, {
        position: [...curr.position],
        rotation: [outQ.x, outQ.y, outQ.z, outQ.w],
        scale: [...curr.scale]
      })
    }

    // Shoulder drives primary up/down flap & sweep
    apply_delta_euler(config.shoulderBoneId, 0, -sign * foldFactor * 0.45, sign * strokeAngle)

    // Elbow folds & lags slightly behind shoulder
    const elbowLag = Math.sin(lagPhase) * config.strokeAmplitudeRad * 0.3
    apply_delta_euler(config.elbowBoneId, 0, -sign * foldFactor * 0.85, sign * elbowLag)

    // Wrist & tip follow-through
    const tipLag = Math.sin(lagPhase - 0.4) * config.strokeAmplitudeRad * 0.4
    if (config.wristBoneId !== config.elbowBoneId) {
      apply_delta_euler(config.wristBoneId, 0, -sign * foldFactor * 0.65, sign * tipLag)
    }

    // Wing digits / primary feathers fan out on downstroke and tuck during fold
    config.digitBoneIds.forEach((digitChain, dIdx) => {
      const fanOffset = (dIdx - (config.digitBoneIds.length - 1) * 0.5) * 0.22
      digitChain.forEach((boneId, segIdx) => {
        const segScale = 1 / (segIdx + 1)
        apply_delta_euler(
          boneId,
          spreadFactor * fanOffset * segScale,
          -sign * foldFactor * 0.4 * segScale,
          sign * tipLag * 0.5 * segScale
        )
      })
    })

    return {
      foldFactor: Number(foldFactor.toFixed(4)),
      spreadFactor: Number(spreadFactor.toFixed(4)),
      strokeAngleRad: Number(strokeAngle.toFixed(4))
    }
  }

  /**
   * Generates a complete editable, bakeable baseline flight AnimationClip from wing configs + body motion.
   */
  public static generate_flight_cycle (options: {
    clipName: string
    wings: WingRigConfig[]
    skeleton: Skeleton
    registry: RigIdentityRegistry
    pelvisBoneId?: string
    cycleCount?: number
    fps?: number
  }): AnimationClip {
    const fps = Math.max(12, Math.min(60, options.fps ?? 30))
    const baseFreq = Math.max(0.25, options.wings[0]?.flapFrequencyHz ?? 1.5)
    const oneCycleDur = 1 / baseFreq
    const duration = Number((oneCycleDur * Math.max(1, options.cycleCount ?? 1)).toFixed(4))
    const stepCount = Math.max(4, Math.round(duration * fps))

    const restPose = PoseAdapter.capture_rest_pose(options.skeleton, options.registry)
    const sampleTimes: number[] = []
    const posBuckets = new Map<Bone, number[]>()
    const rotBuckets = new Map<Bone, number[]>()

    for (const b of options.skeleton.bones) {
      posBuckets.set(b, [])
      rotBuckets.set(b, [])
    }

    const bodyBob = options.wings[0]?.bodyBobMeters ?? 0.12

    for (let i = 0; i <= stepCount; i++) {
      const t = Math.min(duration, (i / stepCount) * duration)
      sampleTimes.push(t)

      const pose = restPose.clone()
      for (const w of options.wings) {
        this.evaluate_wing_pose({ config: w, timeSeconds: t, pose, restPose })
      }

      // Couple body vertical bob & slight pitch counter-phase to wing downstroke
      if (options.pelvisBoneId !== undefined && options.wings[0]?.flightMode !== 'fold') {
        const pelvisTr = pose.get(options.pelvisBoneId)
        const pelvisRest = restPose.get(options.pelvisBoneId)
        if (pelvisTr !== undefined && pelvisRest !== undefined) {
          const phase = t * baseFreq * Math.PI * 2
          const lift = -Math.sin(phase) * bodyBob
          const pitch = Math.cos(phase) * 0.08
          const pq = new Quaternion(...pelvisRest.rotation)
            .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), pitch))
            .normalize()
          pose.set(options.pelvisBoneId, {
            position: [pelvisRest.position[0], pelvisRest.position[1] + lift, pelvisRest.position[2]],
            rotation: [pq.x, pq.y, pq.z, pq.w],
            scale: [...pelvisRest.scale]
          })
        }
      }

      for (const bone of options.skeleton.bones) {
        const id = options.registry.get_bone_id(bone) ?? bone.name
        const tr = pose.get(id) ?? restPose.get(id)!
        posBuckets.get(bone)!.push(tr.position[0], tr.position[1], tr.position[2])
        rotBuckets.get(bone)!.push(tr.rotation[0], tr.rotation[1], tr.rotation[2], tr.rotation[3])
      }
    }

    const tracks = []
    for (const bone of options.skeleton.bones) {
      const id = options.registry.get_bone_id(bone) ?? bone.name
      const exportName = options.registry.get_export_name(id) ?? bone.name
      tracks.push(new VectorKeyframeTrack(`${exportName}.position`, sampleTimes, posBuckets.get(bone)!))
      tracks.push(new QuaternionKeyframeTrack(`${exportName}.quaternion`, sampleTimes, rotBuckets.get(bone)!))
    }

    return new AnimationClip(options.clipName, duration, tracks)
  }

  /**
   * Evaluates procedural tail behaviors (curl, coil, strike, counterbalance, idle-sway)
   * with automatic bone distribution and anatomical joint angle limits.
   */
  public static evaluate_tail_pose (options: {
    chain: SecondaryChainDefinition
    config: TailProceduralConfig
    timeSeconds: number
    pose: PoseBuffer
    restPose: PoseBuffer
  }): void {
    const { chain, config, timeSeconds, pose, restPose } = options
    const count = chain.boneIds.length
    if (count === 0) return

    const weights = this.compute_tail_distribution_weights(count)
    const intensity = clamp(config.intensity, 0, 1)
    const phase = timeSeconds * config.frequencyHz * Math.PI * 2

    chain.boneIds.forEach((boneId, idx) => {
      const rest = restPose.get(boneId)
      const curr = pose.get(boneId) ?? rest
      if (rest === undefined || curr === undefined) return

      const w = weights[idx] * intensity
      let yaw = 0
      let pitch = 0

      if (config.preset === 'idle-sway') {
        yaw = Math.sin(phase - idx * 0.55) * 0.25 * w
        pitch = Math.cos(phase * 0.5 - idx * 0.4) * 0.08 * w
      } else if (config.preset === 'curl') {
        pitch = config.curlAngleRad * w * 0.55
      } else if (config.preset === 'coil') {
        yaw = config.curlAngleRad * w * 0.7
        pitch = 0.2 * w
      } else if (config.preset === 'strike') {
        const whip = Math.sin(Math.min(Math.PI, timeSeconds * config.frequencyHz * Math.PI * 2))
        const dirSign = config.strikeTargetSide === 'left' ? 1 : config.strikeTargetSide === 'right' ? -1 : 0
        yaw = dirSign * whip * 0.85 * w
        pitch = whip * 0.25 * w
      } else if (config.preset === 'counterbalance') {
        yaw = -clamp(config.counterbalanceTurnRate, -2, 2) * 0.4 * w
        pitch = 0.1 * w
      }

      yaw = clamp(yaw, -config.anatomicalMaxYawRad, config.anatomicalMaxYawRad)
      pitch = clamp(pitch, -config.anatomicalMaxPitchRad, config.anatomicalMaxPitchRad)

      const deltaQ = new Quaternion().setFromEuler(new Euler(pitch, yaw, 0, 'YXZ'))
      const outQ = new Quaternion(...curr.rotation).multiply(deltaQ).normalize()
      pose.set(boneId, {
        position: [...curr.position],
        rotation: [outQ.x, outQ.y, outQ.z, outQ.w],
        scale: [...curr.scale]
      })
    })
  }
}
