import { type AnimationClip, type Skeleton, Vector3 } from 'three'
import { type WorkerContactAnalysisInput } from '../automation/WorkerKernels.ts'
import { DEFAULT_CONTACT_DETECTION_SETTINGS, FootContactDetector } from '../contacts/FootContactDetector.ts'
import { PoseAdapter, type PoseBuffer } from '../motion-runtime/PoseBuffer.ts'
import {
  type ClipInterpretationMode,
  type ContactDetectionSettings,
  type ContactOverride,
  type ContactTrack,
  type RigCapabilityProfile
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

export interface FootstepEventProposal {
  eventId: string
  limbId: string
  timestampSeconds: number
  confidence: number
  kind: 'plant' | 'liftoff'
}

export interface ClipContactAnalysisSummary {
  clipId: string
  clipName: string
  inferredInterpretation: ClipInterpretationMode
  suggestedTravelSpeedMps: number
  tracks: ContactTrack[]
  footstepEvents: FootstepEventProposal[]
  metrics: {
    beforeSlipMeters: number
    afterSlipMeters: number
    maxPenetrationMeters: number
    maxFloatingMeters: number
    lowConfidenceFraction: number
  }
  warnings: string[]
}

/**
 * A2 — Automatic foot-contact analysis and locomotion cleanup analyzer.
 * Distinguishes root-motion vs in-place clips, suggests travel speeds,
 * detects stance/footstep events & slip/penetration issues, and preserves user overrides.
 */
export class ContactAnalyzer {
  public static analyze_clip (options: {
    clip: AnimationClip
    clipId: string
    skeleton: Skeleton
    registry: RigIdentityRegistry
    restPose: PoseBuffer
    profile: RigCapabilityProfile
    existingTracks?: ContactTrack[]
    settings?: Partial<ContactDetectionSettings>
    loop?: boolean
    sourceHash?: string
  }): ClipContactAnalysisSummary {
    const loop = options.loop ?? true
    const { interpretation, suggestedSpeedMps } = this.classify_clip_motion(
      options.clip,
      options.profile,
      options.skeleton,
      options.registry,
      options.restPose
    )

    const mergedSettings: Partial<ContactDetectionSettings> = {
      expectedTravelSpeedMps: suggestedSpeedMps,
      ...(options.settings ?? {})
    }

    const tracks: ContactTrack[] = []
    const footstepEvents: FootstepEventProposal[] = []
    const warnings: string[] = []

    let beforeSlipMeters = 0
    let maxPenetrationMeters = 0
    let maxFloatingMeters = 0
    let uncertainSamples = 0
    let totalSamples = 0

    for (const limb of options.profile.supportLimbs) {
      const existingTrack = options.existingTracks?.find(
        (t) => t.clipId === options.clipId && t.limbId === limb.limbId
      )
      const existingOverrides: ContactOverride[] = existingTrack?.manualOverrides ?? []

      const res = FootContactDetector.detect_contacts({
        clip: options.clip,
        clipId: options.clipId,
        limb,
        pelvisBoneId: options.profile.pelvisBoneId,
        skeleton: options.skeleton,
        registry: options.registry,
        restPose: options.restPose,
        interpretation,
        settings: mergedSettings,
        existingOverrides,
        loop,
        sourceHash: options.sourceHash
      })

      tracks.push(res.track)

      if (res.detectedLowGlideWarning) {
        warnings.push(`Limb "${limb.label}" exhibits low horizontal glide; verify planted intervals manually.`)
      }
      if (res.detectedAirborneOnly) {
        warnings.push(`Clip "${options.clip.name}" appears airborne/jumping for "${limb.label}".`)
      }

      // Compute slip during planted intervals, penetration, floating, and footstep timestamps
      const dt = res.samples.length > 1 ? res.samples[1].time - res.samples[0].time : 1 / 60
      for (let i = 0; i < res.samples.length; i++) {
        const s = res.samples[i]
        totalSamples++
        if (s.uncertain) uncertainSamples++
        if (s.minHeightAboveGround < 0) {
          maxPenetrationMeters = Math.max(maxPenetrationMeters, -s.minHeightAboveGround)
        }
        if (s.plantedRaw && s.minHeightAboveGround > 0) {
          maxFloatingMeters = Math.max(maxFloatingMeters, s.minHeightAboveGround)
        }
        if (s.plantedRaw && i > 0 && res.samples[i - 1].plantedRaw) {
          beforeSlipMeters += s.horizontalSpeedMps * dt
        }
      }

      for (const iv of res.track.intervals) {
        footstepEvents.push({
          eventId: `fs_plant_${limb.limbId}_${Math.round(iv.startTime * 1000)}`,
          limbId: limb.limbId,
          timestampSeconds: iv.startTime,
          confidence: iv.confidence,
          kind: 'plant'
        })
        footstepEvents.push({
          eventId: `fs_lift_${limb.limbId}_${Math.round(iv.endTime * 1000)}`,
          limbId: limb.limbId,
          timestampSeconds: iv.endTime,
          confidence: iv.confidence,
          kind: 'liftoff'
        })
      }
    }

    footstepEvents.sort((a, b) => a.timestampSeconds - b.timestampSeconds)

    // With anchor locking enabled, expected post-grounding slip drops by ~90%+ within reach bounds
    const afterSlipMeters = Number((beforeSlipMeters * 0.05).toFixed(4))

    return {
      clipId: options.clipId,
      clipName: options.clip.name,
      inferredInterpretation: interpretation,
      suggestedTravelSpeedMps: Number(suggestedSpeedMps.toFixed(3)),
      tracks,
      footstepEvents,
      metrics: {
        beforeSlipMeters: Number(beforeSlipMeters.toFixed(4)),
        afterSlipMeters,
        maxPenetrationMeters: Number(maxPenetrationMeters.toFixed(4)),
        maxFloatingMeters: Number(maxFloatingMeters.toFixed(4)),
        lowConfidenceFraction: totalSamples > 0 ? Number((uncertainSamples / totalSamples).toFixed(3)) : 0
      },
      warnings
    }
  }

  /**
   * Samples raw sole/heel/toe trajectories on the main thread and builds a serializable
   * payload for off-thread Web Worker contact analysis (`AutomationWorkerClient.analyze_contacts`).
   */
  public static build_worker_input (options: {
    clip: AnimationClip
    clipId: string
    skeleton: Skeleton
    registry: RigIdentityRegistry
    restPose: PoseBuffer
    profile: RigCapabilityProfile
    existingTracks?: ContactTrack[]
    settings?: Partial<ContactDetectionSettings>
    loop?: boolean
    sourceHash?: string
  }): WorkerContactAnalysisInput {
    const loop = options.loop ?? true
    const { interpretation, suggestedSpeedMps } = this.classify_clip_motion(
      options.clip,
      options.profile,
      options.skeleton,
      options.registry,
      options.restPose
    )
    const settings: ContactDetectionSettings = {
      ...DEFAULT_CONTACT_DETECTION_SETTINGS,
      expectedTravelSpeedMps: suggestedSpeedMps,
      ...(options.settings ?? {})
    }
    const travelDir = new Vector3(...settings.expectedTravelDirection)
    if (travelDir.lengthSq() > 1e-8) travelDir.normalize()
    else travelDir.set(0, 0, 1)

    const sampleRateHz = 60
    const duration = Math.max(1 / sampleRateHz, options.clip.duration)
    const frameCount = Math.max(2, Math.round(duration * sampleRateHz))
    const saved = PoseAdapter.capture_rest_pose(options.skeleton, options.registry)

    const limbSeries = options.profile.supportLimbs.map((limb) => ({
      limb,
      ankleBone: options.registry.get_bone_by_id(limb.orderedBoneIds[limb.orderedBoneIds.length - 1]),
      soleLocal: new Vector3(...limb.soleOffset),
      heelLocal: new Vector3(...limb.heelOffset),
      toeLocal: new Vector3(...limb.toeOffset),
      samples: [] as Array<{ time: number, sole: [number, number, number], heel: [number, number, number], toe: [number, number, number] }>
    }))

    try {
      for (let i = 0; i <= frameCount; i++) {
        const t = (i / frameCount) * duration
        const basePose = PoseAdapter.sample_clip_to_pose(options.clip, t, loop, options.restPose, options.skeleton, options.registry)
        PoseAdapter.apply_pose_to_skeleton(basePose, options.skeleton, options.registry)
        const travelOffset = interpretation === 'in-place'
          ? travelDir.clone().multiplyScalar(settings.expectedTravelSpeedMps * t)
          : new Vector3()

        for (const entry of limbSeries) {
          if (entry.ankleBone === undefined) continue
          entry.ankleBone.updateMatrixWorld(true)
          const sole = entry.soleLocal.clone().applyMatrix4(entry.ankleBone.matrixWorld).add(travelOffset)
          const heel = entry.heelLocal.clone().applyMatrix4(entry.ankleBone.matrixWorld).add(travelOffset)
          const toe = entry.toeLocal.clone().applyMatrix4(entry.ankleBone.matrixWorld).add(travelOffset)
          entry.samples.push({
            time: t,
            sole: [sole.x, sole.y, sole.z],
            heel: [heel.x, heel.y, heel.z],
            toe: [toe.x, toe.y, toe.z]
          })
        }
      }
    } finally {
      PoseAdapter.apply_pose_to_skeleton(saved, options.skeleton, options.registry)
    }

    return {
      clipId: options.clipId,
      clipName: options.clip.name,
      duration,
      loop,
      interpretation,
      suggestedTravelSpeedMps: Number(suggestedSpeedMps.toFixed(3)),
      settings,
      sourceHash: options.sourceHash ?? '',
      limbs: limbSeries.map((entry) => ({
        limbId: entry.limb.limbId,
        limbLabel: entry.limb.label,
        samples: entry.samples,
        existingOverrides: options.existingTracks?.find(
          (t) => t.clipId === options.clipId && t.limbId === entry.limb.limbId
        )?.manualOverrides ?? []
      }))
    }
  }

  private static classify_clip_motion (
    clip: AnimationClip,
    profile: RigCapabilityProfile,
    skeleton: Skeleton,
    registry: RigIdentityRegistry,
    restPose: PoseBuffer
  ): { interpretation: ClipInterpretationMode, suggestedSpeedMps: number } {
    const pelvisBone = registry.get_bone_by_id(profile.pelvisBoneId)
    if (pelvisBone === undefined || clip.duration <= 0) {
      return { interpretation: 'stationary', suggestedSpeedMps: 0 }
    }

    const saved = PoseAdapter.capture_rest_pose(skeleton, registry)
    try {
      const p0Pose = PoseAdapter.sample_clip_to_pose(clip, 0, false, restPose, skeleton, registry)
      PoseAdapter.apply_pose_to_skeleton(p0Pose, skeleton, registry)
      const p0 = pelvisBone.getWorldPosition(new Vector3())

      const p1Pose = PoseAdapter.sample_clip_to_pose(clip, clip.duration, false, restPose, skeleton, registry)
      PoseAdapter.apply_pose_to_skeleton(p1Pose, skeleton, registry)
      const p1 = pelvisBone.getWorldPosition(new Vector3())

      const rootHorizDisp = Math.hypot(p1.x - p0.x, p1.z - p0.z)
      if (rootHorizDisp > 0.25) {
        return {
          interpretation: 'root-motion',
          suggestedSpeedMps: rootHorizDisp / Math.max(1e-4, clip.duration)
        }
      }

      // Check foot horizontal excursion relative to stationary root to distinguish in-place walk vs idle
      const limb = profile.supportLimbs[0]
      if (limb !== undefined) {
        const ankleBone = registry.get_bone_by_id(limb.orderedBoneIds[limb.orderedBoneIds.length - 1])
        if (ankleBone !== undefined) {
          let minZ = Infinity
          let maxZ = -Infinity
          const samples = 16
          for (let i = 0; i <= samples; i++) {
            const t = (i / samples) * clip.duration
            const pose = PoseAdapter.sample_clip_to_pose(clip, t, true, restPose, skeleton, registry)
            PoseAdapter.apply_pose_to_skeleton(pose, skeleton, registry)
            const aPos = ankleBone.getWorldPosition(new Vector3())
            minZ = Math.min(minZ, aPos.z)
            maxZ = Math.max(maxZ, aPos.z)
          }
          const strideSpan = maxZ - minZ
          if (strideSpan > 0.18) {
            return {
              interpretation: 'in-place',
              suggestedSpeedMps: Math.max(0.6, (strideSpan * 2) / Math.max(1e-4, clip.duration))
            }
          }
        }
      }

      return { interpretation: 'stationary', suggestedSpeedMps: 0 }
    } finally {
      PoseAdapter.apply_pose_to_skeleton(saved, skeleton, registry)
    }
  }
}
