import { type AnimationClip, type Skeleton, Vector3 } from 'three'
import { interval_intersects_window } from '../motion-runtime/MotionClock.ts'
import { PoseAdapter, type PoseBuffer } from '../motion-runtime/PoseBuffer.ts'
import {
  type ClipInterpretationMode,
  type ContactDetectionSettings,
  type ContactInterval,
  type ContactOverride,
  type ContactTrack,
  type SupportLimb
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

export const DEFAULT_CONTACT_DETECTION_SETTINGS: ContactDetectionSettings = {
  entryHeightMeters: 0.08,
  releaseHeightMeters: 0.14,
  entrySpeedMps: 0.45,
  releaseSpeedMps: 0.85,
  minDurationSeconds: 0.08,
  mergeGapSeconds: 0.05,
  groundReferenceY: 0,
  expectedTravelSpeedMps: 1.5,
  expectedTravelDirection: [0, 0, 1]
}

export interface ContactSamplePoint {
  time: number
  soleWorld: Vector3
  heelWorld: Vector3
  toeWorld: Vector3
  minHeightAboveGround: number
  horizontalSpeedMps: number
  verticalSpeedMps: number
  plantedRaw: boolean
  uncertain: boolean
}

export interface ContactDetectionResult {
  track: ContactTrack
  samples: ContactSamplePoint[]
  detectedLowGlideWarning: boolean
  detectedAirborneOnly: boolean
}

/**
 * Detects and edits foot/paw contact intervals from raw base animation poses (pre-IK).
 * Inspired by FootContactCurves (MIT), adapted with sole/heel/toe sampling,
 * hysteresis, root-motion vs in-place travel framing, loop-seam merging, and protected overrides.
 */
export class FootContactDetector {
  public static detect_contacts (options: {
    clip: AnimationClip
    clipId: string
    limb: SupportLimb
    pelvisBoneId: string
    skeleton: Skeleton
    registry: RigIdentityRegistry
    restPose: PoseBuffer
    interpretation: ClipInterpretationMode
    settings?: Partial<ContactDetectionSettings>
    existingOverrides?: ContactOverride[]
    loop?: boolean
    sourceHash?: string
  }): ContactDetectionResult {
    const settings: ContactDetectionSettings = {
      ...DEFAULT_CONTACT_DETECTION_SETTINGS,
      ...(options.settings ?? {})
    }
    const loop = options.loop ?? true
    const sampleRateHz = 60
    const duration = Math.max(1 / sampleRateHz, options.clip.duration)
    const frameCount = Math.max(2, Math.round(duration * sampleRateHz))
    const dt = duration / frameCount

    const ankleBoneId = options.limb.orderedBoneIds[options.limb.orderedBoneIds.length - 1]
    const ankleBone = options.registry.get_bone_by_id(ankleBoneId)
    const pelvisBone = options.registry.get_bone_by_id(options.pelvisBoneId)

    if (ankleBone === undefined) {
      throw new Error(`Support limb "${options.limb.label}" ankle bone "${ankleBoneId}" not found.`)
    }

    const travelDir = new Vector3(
      settings.expectedTravelDirection[0],
      settings.expectedTravelDirection[1],
      settings.expectedTravelDirection[2]
    )
    if (travelDir.lengthSq() > 1e-8) travelDir.normalize()
    else travelDir.set(0, 0, 1)

    const soleLocal = new Vector3(...options.limb.soleOffset)
    const heelLocal = new Vector3(...options.limb.heelOffset)
    const toeLocal = new Vector3(...options.limb.toeOffset)

    // Pass 1: Sample world sole/heel/toe from base pose (never reading solved IK output)
    const rawSamples: Array<{
      time: number
      sole: Vector3
      heel: Vector3
      toe: Vector3
      pelvis: Vector3
    }> = []

    const originalPose = PoseAdapter.capture_rest_pose(options.skeleton, options.registry)

    try {
      for (let i = 0; i <= frameCount; i++) {
        const t = (i / frameCount) * duration
        const basePose = PoseAdapter.sample_clip_to_pose(
          options.clip,
          t,
          loop,
          options.restPose,
          options.skeleton,
          options.registry
        )
        PoseAdapter.apply_pose_to_skeleton(basePose, options.skeleton, options.registry)

        const travelOffset = options.interpretation === 'in-place'
          ? travelDir.clone().multiplyScalar(settings.expectedTravelSpeedMps * t)
          : new Vector3()

        ankleBone.updateMatrixWorld(true)
        const sole = soleLocal.clone().applyMatrix4(ankleBone.matrixWorld).add(travelOffset)
        const heel = heelLocal.clone().applyMatrix4(ankleBone.matrixWorld).add(travelOffset)
        const toe = toeLocal.clone().applyMatrix4(ankleBone.matrixWorld).add(travelOffset)
        const pelvis = pelvisBone !== undefined
          ? pelvisBone.getWorldPosition(new Vector3()).add(travelOffset)
          : sole.clone()

        rawSamples.push({ time: t, sole, heel, toe, pelvis })
      }
    } finally {
      PoseAdapter.apply_pose_to_skeleton(originalPose, options.skeleton, options.registry)
    }

    // Pass 2: Compute ground-relative height & velocity (guarding loop-boundary root reset)
    const minObservedY = rawSamples.reduce(
      (minY, s) => Math.min(minY, s.sole.y, s.heel.y, s.toe.y),
      Infinity
    )
    const groundY = Number.isFinite(settings.groundReferenceY)
      ? settings.groundReferenceY
      : minObservedY

    const points: ContactSamplePoint[] = []
    let maxPelvisLift = 0
    const basePelvisY = rawSamples[0]?.pelvis.y ?? 0
    for (const s of rawSamples) {
      maxPelvisLift = Math.max(maxPelvisLift, s.pelvis.y - basePelvisY)
    }

    let planted = false
    for (let i = 0; i < rawSamples.length; i++) {
      const curr = rawSamples[i]
      const prevIdx = i > 0 ? i - 1 : (loop ? rawSamples.length - 2 : 0)
      const prev = rawSamples[prevIdx]

      // When looping, ignore root-reset jump between end and start of clip
      let deltaSole = new Vector3().subVectors(curr.sole, prev.sole)
      if (i === 0 && loop && rawSamples.length > 2) {
        const next = rawSamples[1]
        deltaSole = new Vector3().subVectors(next.sole, curr.sole)
      }

      const horizSpeed = Math.hypot(deltaSole.x, deltaSole.z) / Math.max(1e-5, dt)
      const vertSpeed = Math.abs(deltaSole.y) / Math.max(1e-5, dt)
      const minFootY = Math.min(curr.sole.y, curr.heel.y, curr.toe.y) - groundY

      if (!planted) {
        if (minFootY <= settings.entryHeightMeters && horizSpeed <= settings.entrySpeedMps) {
          planted = true
        }
      } else {
        if (minFootY > settings.releaseHeightMeters || horizSpeed > settings.releaseSpeedMps) {
          planted = false
        }
      }

      const uncertain =
        (minFootY <= settings.releaseHeightMeters && horizSpeed > settings.entrySpeedMps && horizSpeed <= settings.releaseSpeedMps) ||
        (planted && minFootY > settings.entryHeightMeters)

      points.push({
        time: curr.time,
        soleWorld: curr.sole,
        heelWorld: curr.heel,
        toeWorld: curr.toe,
        minHeightAboveGround: minFootY,
        horizontalSpeedMps: horizSpeed,
        verticalSpeedMps: vertSpeed,
        plantedRaw: planted,
        uncertain
      })
    }

    // Pass 3: Convert boolean samples into intervals, merge gaps, filter min duration, and merge across loop seam
    let intervals = this.samples_to_intervals(points)
    intervals = this.merge_and_filter_intervals(intervals, settings.mergeGapSeconds, settings.minDurationSeconds, duration, loop)

    const allAboveGround = points.every((p) => p.minHeightAboveGround > settings.entryHeightMeters)
    const detectedAirborneOnly = allAboveGround || (intervals.length === 0 && maxPelvisLift > 0.25)
    const detectedLowGlideWarning = points.some(
      (p) => p.minHeightAboveGround <= settings.entryHeightMeters && p.horizontalSpeedMps > settings.releaseSpeedMps
    )

    const overrides = (options.existingOverrides ?? []).map((o) => ({ ...o }))
    const track: ContactTrack = {
      trackId: `ct_${options.clipId}_${options.limb.limbId}`,
      clipId: options.clipId,
      limbId: options.limb.limbId,
      timeDomain: 'source-seconds',
      interpretation: options.interpretation,
      intervals,
      manualOverrides: overrides,
      detectionSettings: settings,
      sourceHash: options.sourceHash ?? '',
      stale: false
    }

    return {
      track: this.apply_overrides(track),
      samples: points,
      detectedLowGlideWarning,
      detectedAirborneOnly
    }
  }

  /**
   * Applies protected manual overrides onto a ContactTrack without losing user edits.
   */
  public static apply_overrides (track: ContactTrack): ContactTrack {
    if (track.manualOverrides.length === 0) {
      return track
    }

    let intervals = track.intervals.map((i) => ({ ...i }))
    for (const ov of track.manualOverrides) {
      if (ov.state === 'planted') {
        // Remove overlapping unlocked intervals or merge with manual planted override
        intervals = intervals.filter((iv) => iv.endTime < ov.startTime || iv.startTime > ov.endTime || iv.locked)
        intervals.push({
          intervalId: `ov_${ov.overrideId}`,
          startTime: ov.startTime,
          endTime: ov.endTime,
          confidence: 1,
          source: 'manual',
          locked: true,
          notes: ov.reason
        })
      } else {
        // 'airborne' override carves out / splits any auto interval overlapping [ov.startTime, ov.endTime]
        const carved: ContactInterval[] = []
        for (const iv of intervals) {
          if (iv.endTime <= ov.startTime || iv.startTime >= ov.endTime) {
            carved.push(iv)
            continue
          }
          if (iv.startTime < ov.startTime) {
            carved.push({ ...iv, intervalId: `${iv.intervalId}_a`, endTime: ov.startTime })
          }
          if (iv.endTime > ov.endTime) {
            carved.push({ ...iv, intervalId: `${iv.intervalId}_b`, startTime: ov.endTime })
          }
        }
        intervals = carved
      }
    }

    intervals.sort((a, b) => a.startTime - b.startTime)
    return {
      ...track,
      intervals
    }
  }

  public static is_limb_planted_at_time (
    track: ContactTrack | undefined,
    prevTime: number,
    nextTime: number,
    loopDuration?: number
  ): { planted: boolean, activeInterval: ContactInterval | null } {
    if (track === undefined) {
      return { planted: false, activeInterval: null }
    }
    for (const iv of track.intervals) {
      if (interval_intersects_window(prevTime, nextTime, iv.startTime, iv.endTime, loopDuration)) {
        return { planted: true, activeInterval: iv }
      }
    }
    return { planted: false, activeInterval: null }
  }

  private static samples_to_intervals (points: ContactSamplePoint[]): ContactInterval[] {
    const out: ContactInterval[] = []
    let startIdx: number | null = null

    for (let i = 0; i < points.length; i++) {
      if (points[i].plantedRaw && startIdx === null) {
        startIdx = i
      } else if (!points[i].plantedRaw && startIdx !== null) {
        out.push(this.build_interval(points, startIdx, i - 1, out.length))
        startIdx = null
      }
    }
    if (startIdx !== null) {
      out.push(this.build_interval(points, startIdx, points.length - 1, out.length))
    }
    return out
  }

  private static build_interval (
    points: ContactSamplePoint[],
    startIdx: number,
    endIdx: number,
    idx: number
  ): ContactInterval {
    let uncertain = false
    let confidenceSum = 0
    const count = Math.max(1, endIdx - startIdx + 1)
    for (let i = startIdx; i <= endIdx; i++) {
      if (points[i].uncertain) uncertain = true
      confidenceSum += points[i].uncertain ? 0.55 : 0.95
    }
    return {
      intervalId: `ci_${idx}_${Math.round(points[startIdx].time * 1000)}`,
      startTime: points[startIdx].time,
      endTime: points[endIdx].time,
      confidence: Number((confidenceSum / count).toFixed(3)),
      source: 'auto',
      locked: false,
      uncertain
    }
  }

  private static merge_and_filter_intervals (
    intervals: ContactInterval[],
    mergeGapSeconds: number,
    minDurationSeconds: number,
    duration: number,
    loop: boolean
  ): ContactInterval[] {
    if (intervals.length === 0) return []

    const merged: ContactInterval[] = [{ ...intervals[0] }]
    for (let i = 1; i < intervals.length; i++) {
      const prev = merged[merged.length - 1]
      const curr = intervals[i]
      if (curr.startTime - prev.endTime <= mergeGapSeconds) {
        prev.endTime = curr.endTime
        prev.confidence = Math.min(prev.confidence, curr.confidence)
        prev.uncertain = Boolean(prev.uncertain || curr.uncertain)
      } else {
        merged.push({ ...curr })
      }
    }

    const filtered = merged.filter((iv) => (iv.endTime - iv.startTime) >= minDurationSeconds)

    // Seam awareness: if looping and an interval touches end AND start, tag both as seam-merged metadata
    if (loop && filtered.length >= 2) {
      const first = filtered[0]
      const last = filtered[filtered.length - 1]
      if (first.startTime <= mergeGapSeconds && (duration - last.endTime) <= mergeGapSeconds) {
        last.notes = 'seam-merged-start'
        first.notes = 'seam-merged-end'
      }
    }
    return filtered
  }
}
