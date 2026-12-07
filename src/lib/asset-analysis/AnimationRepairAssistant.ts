import {
  AnimationClip,
  type Bone,
  type KeyframeTrack,
  Quaternion,
  QuaternionKeyframeTrack,
  type Skeleton,
  Vector3,
  VectorKeyframeTrack
} from 'three'
import { PoseAdapter, type PoseBuffer } from '../motion-runtime/PoseBuffer.ts'
import { type RigCapabilityProfile } from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { ContactAnalyzer } from './ContactAnalyzer.ts'

export type AnimationDefectCategory =
  | 'foot-sliding'
  | 'ground-penetration'
  | 'rotation-discontinuity'
  | 'broken-loop'
  | 'extreme-joint-bend'
  | 'speed-mismatch'
  | 'missing-bone-track'
  | 'redundant-keyframes'

export interface AnimationQualityIssue {
  issueId: string
  category: AnimationDefectCategory
  severity: 'critical' | 'warning' | 'info'
  autoFixSafe: boolean
  stylizedIntentWarning: boolean
  targetBoneName?: string
  timeRange?: [number, number]
  metricValue: number
  description: string
  suggestedFix: string
}

export interface AnimationQualityReport {
  clipId: string
  clipName: string
  overallScore: number
  issues: AnimationQualityIssue[]
  metrics: {
    footSlipMeters: number
    maxPenetrationMeters: number
    discontinuityCount: number
    loopSeamError: number
    redundantKeyCount: number
    missingTrackCount: number
    extremeBendCount: number
  }
}

export interface AnimationRepairResult {
  repairedClip: AnimationClip
  appliedIssueIds: string[]
  skippedUnsafeIds: string[]
  beforeReport: AnimationQualityReport
  afterReport: AnimationQualityReport
}

/**
 * Priority 6: Animation Repair Assistant.
 * Detects foot sliding, ground penetration, rotation discontinuities, broken loops,
 * extreme joint bends (flagged without silent auto-overwrite for stylized poses),
 * speed mismatches, missing bone tracks, and redundant keyframes.
 */
export class AnimationRepairAssistant {
  public static analyze_animation (options: {
    clip: AnimationClip
    clipId: string
    skeleton: Skeleton
    registry: RigIdentityRegistry
    restPose: PoseBuffer
    profile: RigCapabilityProfile
    loop?: boolean
    groundReferenceY?: number
  }): AnimationQualityReport {
    const loop = options.loop ?? true
    const groundY = options.groundReferenceY ?? 0
    const issues: AnimationQualityIssue[] = []

    // 1. Foot sliding, ground penetration & speed mismatch via ContactAnalyzer
    const contactSummary = ContactAnalyzer.analyze_clip({
      clip: options.clip,
      clipId: options.clipId,
      skeleton: options.skeleton,
      registry: options.registry,
      restPose: options.restPose,
      profile: options.profile,
      settings: { groundReferenceY: groundY },
      loop
    })

    if (contactSummary.metrics.beforeSlipMeters > 0.06) {
      issues.push({
        issueId: 'iss_foot_slide',
        category: 'foot-sliding',
        severity: contactSummary.metrics.beforeSlipMeters > 0.2 ? 'critical' : 'warning',
        autoFixSafe: true,
        stylizedIntentWarning: false,
        metricValue: contactSummary.metrics.beforeSlipMeters,
        description: `Detected ${contactSummary.metrics.beforeSlipMeters.toFixed(3)}m total foot sliding during stance.`,
        suggestedFix: 'Enable GroundingSolver anchor locking and re-bake contact intervals.'
      })
    }

    if (contactSummary.metrics.maxPenetrationMeters > 0.02) {
      issues.push({
        issueId: 'iss_ground_pen',
        category: 'ground-penetration',
        severity: contactSummary.metrics.maxPenetrationMeters > 0.08 ? 'critical' : 'warning',
        autoFixSafe: true,
        stylizedIntentWarning: false,
        metricValue: contactSummary.metrics.maxPenetrationMeters,
        description: `Feet penetrate ground plane by up to ${contactSummary.metrics.maxPenetrationMeters.toFixed(3)}m.`,
        suggestedFix: 'Lift pelvis position track by penetration depth or enable floor clamp.'
      })
    }

    if (contactSummary.inferredInterpretation === 'in-place' && contactSummary.suggestedTravelSpeedMps > 0.3) {
      issues.push({
        issueId: 'iss_speed_mismatch',
        category: 'speed-mismatch',
        severity: 'info',
        autoFixSafe: false,
        stylizedIntentWarning: false,
        metricValue: contactSummary.suggestedTravelSpeedMps,
        description: `In-place locomotion detected with estimated stride speed ${contactSummary.suggestedTravelSpeedMps.toFixed(2)} m/s.`,
        suggestedFix: 'Run Automatic Movement Calibration to match virtual travel speed.'
      })
    }

    // 2. Track-level inspection: rotation discontinuities & redundant keyframes
    let discontinuityCount = 0
    let redundantKeyCount = 0
    const trackedBones = new Set<string>()

    for (const track of options.clip.tracks) {
      const dotIdx = track.name.lastIndexOf('.')
      const boneName = dotIdx !== -1 ? track.name.slice(0, dotIdx) : track.name
      const prop = dotIdx !== -1 ? track.name.slice(dotIdx + 1) : ''
      trackedBones.add(boneName)

      if (prop === 'quaternion' && track.values.length >= 8) {
        const keyCount = Math.floor(track.values.length / 4)
        for (let i = 1; i < keyCount; i++) {
          const q0 = new Quaternion(track.values[(i - 1) * 4], track.values[(i - 1) * 4 + 1], track.values[(i - 1) * 4 + 2], track.values[(i - 1) * 4 + 3])
          const q1 = new Quaternion(track.values[i * 4], track.values[i * 4 + 1], track.values[i * 4 + 2], track.values[i * 4 + 3])
          const dot = q0.dot(q1)
          const dt = Math.max(1e-4, track.times[i] - track.times[i - 1])
          const angle = 2 * Math.acos(Math.min(1, Math.abs(dot)))
          if (dot < -0.05 || angle / dt > 18) {
            discontinuityCount++
            issues.push({
              issueId: `iss_rot_disc_${boneName}_${i}`,
              category: 'rotation-discontinuity',
              severity: dot < -0.05 ? 'critical' : 'warning',
              autoFixSafe: dot < -0.05,
              stylizedIntentWarning: dot >= -0.05,
              targetBoneName: boneName,
              timeRange: [track.times[i - 1], track.times[i]],
              metricValue: Number((angle / dt).toFixed(2)),
              description: dot < -0.05
                ? `Quaternion sign flip on "${boneName}" at t=${track.times[i].toFixed(3)}s.`
                : `Sudden angular velocity spike (${(angle / dt).toFixed(1)} rad/s) on "${boneName}" at t=${track.times[i].toFixed(3)}s.`,
              suggestedFix: dot < -0.05 ? 'Align quaternion hemisphere continuity.' : 'Inspect for fast whip or smooth keyframe.'
            })
          }
        }
      }

      // Redundant consecutive identical keyframes
      const stride = prop === 'quaternion' ? 4 : 3
      const count = Math.floor(track.values.length / stride)
      let localRedundant = 0
      for (let i = 1; i < count - 1; i++) {
        let samePrev = true
        let sameNext = true
        for (let k = 0; k < stride; k++) {
          const prevV = track.values[(i - 1) * stride + k]
          const currV = track.values[i * stride + k]
          const nextV = track.values[(i + 1) * stride + k]
          if (Math.abs(currV - prevV) > 1e-4) samePrev = false
          if (Math.abs(currV - nextV) > 1e-4) sameNext = false
        }
        if (samePrev && sameNext) localRedundant++
      }
      if (localRedundant > 0) {
        redundantKeyCount += localRedundant
        issues.push({
          issueId: `iss_redundant_${boneName}_${prop}`,
          category: 'redundant-keyframes',
          severity: 'info',
          autoFixSafe: true,
          stylizedIntentWarning: false,
          targetBoneName: boneName,
          metricValue: localRedundant,
          description: `${localRedundant} redundant flat keyframe(s) on "${track.name}".`,
          suggestedFix: 'Prune collinear keyframes within 1e-4 tolerance.'
        })
      }
    }

    // 3. Broken loop check (start vs end pose discrepancy)
    let loopSeamError = 0
    if (loop && options.clip.duration > 0.05) {
      const startPose = PoseAdapter.sample_clip_to_pose(options.clip, 0, false, options.restPose, options.skeleton, options.registry)
      const endPose = PoseAdapter.sample_clip_to_pose(options.clip, options.clip.duration, false, options.restPose, options.skeleton, options.registry)
      for (const bone of options.skeleton.bones) {
        const id = options.registry.get_bone_id(bone) ?? bone.name
        const a = startPose.get(id)
        const b = endPose.get(id)
        if (a === undefined || b === undefined) continue
        const qa = new Quaternion(...a.rotation)
        const qb = new Quaternion(...b.rotation)
        const angErr = 2 * Math.acos(Math.min(1, Math.abs(qa.dot(qb))))
        const posErr = new Vector3(...a.position).distanceTo(new Vector3(...b.position))
        loopSeamError = Math.max(loopSeamError, angErr + posErr)
      }
      if (loopSeamError > 0.15) {
        issues.push({
          issueId: 'iss_broken_loop',
          category: 'broken-loop',
          severity: loopSeamError > 0.5 ? 'critical' : 'warning',
          autoFixSafe: true,
          stylizedIntentWarning: false,
          timeRange: [Math.max(0, options.clip.duration - 0.1), options.clip.duration],
          metricValue: Number(loopSeamError.toFixed(3)),
          description: `Loop seam mismatch (${loopSeamError.toFixed(3)} rad/m) between start and end frames.`,
          suggestedFix: 'Blend final 10% of clip smoothly back toward frame 0 pose.'
        })
      }
    }

    // 4. Missing bone tracks for mapped support limbs & pelvis
    let missingTrackCount = 0
    const requiredIds = new Set<string>([
      options.profile.pelvisBoneId,
      ...options.profile.supportLimbs.flatMap((l) => l.orderedBoneIds)
    ])
    for (const id of requiredIds) {
      if (!id) continue
      const bone = options.registry.get_bone_by_id(id)
      if (bone !== undefined && !trackedBones.has(bone.name)) {
        missingTrackCount++
        issues.push({
          issueId: `iss_missing_${bone.name}`,
          category: 'missing-bone-track',
          severity: 'warning',
          autoFixSafe: true,
          stylizedIntentWarning: false,
          targetBoneName: bone.name,
          metricValue: 1,
          description: `Mapped rig bone "${bone.name}" has no animation tracks in "${options.clip.name}".`,
          suggestedFix: 'Populate missing bone track with rest-pose keyframes.'
        })
      }
    }

    // 5. Extreme joint bends (NEVER auto-fixed silently; flagged with stylizedIntentWarning)
    let extremeBendCount = 0
    const sampleSteps = 12
    for (let i = 0; i <= sampleSteps; i++) {
      const t = (i / sampleSteps) * options.clip.duration
      const pose = PoseAdapter.sample_clip_to_pose(options.clip, t, loop, options.restPose, options.skeleton, options.registry)
      for (const bone of options.skeleton.bones) {
        const id = options.registry.get_bone_id(bone) ?? bone.name
        const tr = pose.get(id)
        const rest = options.restPose.get(id)
        if (tr === undefined || rest === undefined) continue
        const qPose = new Quaternion(...tr.rotation)
        const qRest = new Quaternion(...rest.rotation)
        const relAngle = 2 * Math.acos(Math.min(1, Math.abs(qPose.dot(qRest))))
        if (relAngle > 2.65) { // > ~152 deg deviation from rest
          extremeBendCount++
          issues.push({
            issueId: `iss_extreme_${bone.name}_${i}`,
            category: 'extreme-joint-bend',
            severity: 'warning',
            autoFixSafe: false,
            stylizedIntentWarning: true,
            targetBoneName: bone.name,
            timeRange: [t, t],
            metricValue: Number(((relAngle * 180) / Math.PI).toFixed(1)),
            description: `Extreme joint bend (${((relAngle * 180) / Math.PI).toFixed(0)} deg) on "${bone.name}" at t=${t.toFixed(2)}s (may be intentional/stylized).`,
            suggestedFix: 'Review pose before clamping; stylized poses are preserved by default.'
          })
          break
        }
      }
    }

    const penalty = issues.reduce((acc, iss) => acc + (iss.severity === 'critical' ? 18 : iss.severity === 'warning' ? 7 : 2), 0)
    const overallScore = Math.max(0, Math.min(100, 100 - penalty))

    return {
      clipId: options.clipId,
      clipName: options.clip.name,
      overallScore,
      issues,
      metrics: {
        footSlipMeters: contactSummary.metrics.beforeSlipMeters,
        maxPenetrationMeters: contactSummary.metrics.maxPenetrationMeters,
        discontinuityCount,
        loopSeamError: Number(loopSeamError.toFixed(4)),
        redundantKeyCount,
        missingTrackCount,
        extremeBendCount
      }
    }
  }

  /**
   * Applies selected fixes non-destructively (returning a new repaired clip and before/after report).
   * Stylized / unsafe issues are skipped unless `allowStylizedOverride` is explicitly enabled.
   */
  public static apply_fixes (options: {
    clip: AnimationClip
    clipId: string
    report: AnimationQualityReport
    selectedIssueIds?: string[]
    allowStylizedOverride?: boolean
    skeleton: Skeleton
    registry: RigIdentityRegistry
    restPose: PoseBuffer
    profile: RigCapabilityProfile
  }): AnimationRepairResult {
    const selectedSet = options.selectedIssueIds !== undefined
      ? new Set(options.selectedIssueIds)
      : new Set(options.report.issues.filter((i) => i.autoFixSafe).map((i) => i.issueId))

    const appliedIssueIds: string[] = []
    const skippedUnsafeIds: string[] = []

    const clonedTracks: KeyframeTrack[] = options.clip.tracks.map((tr) => tr.clone())
    const duration = options.clip.duration

    // Order fixes so redundant-keyframe pruning runs after loop/continuity repairs
    const selectedIssues = options.report.issues.filter((i) => selectedSet.has(i.issueId))
    selectedIssues.sort((a, b) => (a.category === 'redundant-keyframes' ? 1 : 0) - (b.category === 'redundant-keyframes' ? 1 : 0))

    for (const iss of selectedIssues) {
      if (!iss.autoFixSafe && !options.allowStylizedOverride) {
        skippedUnsafeIds.push(iss.issueId)
        continue
      }

      if (iss.category === 'rotation-discontinuity') {
        for (const track of clonedTracks) {
          if (iss.targetBoneName !== undefined && !track.name.startsWith(`${iss.targetBoneName}.`)) continue
          if (!track.name.endsWith('.quaternion')) continue
          const count = Math.floor(track.values.length / 4)
          for (let i = 1; i < count; i++) {
            const dot =
              track.values[(i - 1) * 4] * track.values[i * 4] +
              track.values[(i - 1) * 4 + 1] * track.values[i * 4 + 1] +
              track.values[(i - 1) * 4 + 2] * track.values[i * 4 + 2] +
              track.values[(i - 1) * 4 + 3] * track.values[i * 4 + 3]
            if (dot < 0) {
              track.values[i * 4] *= -1
              track.values[i * 4 + 1] *= -1
              track.values[i * 4 + 2] *= -1
              track.values[i * 4 + 3] *= -1
            }
          }
        }
        appliedIssueIds.push(iss.issueId)
      } else if (iss.category === 'redundant-keyframes') {
        for (let tIdx = 0; tIdx < clonedTracks.length; tIdx++) {
          clonedTracks[tIdx] = this.prune_redundant_keyframes_in_track(clonedTracks[tIdx])
        }
        appliedIssueIds.push(iss.issueId)
      } else if (iss.category === 'broken-loop') {
        for (const track of clonedTracks) {
          const stride = track.name.endsWith('.quaternion') ? 4 : 3
          const count = track.times.length
          if (count < 2) continue
          // Blend last keyframe to match first keyframe cleanly
          if (track.name.endsWith('.quaternion')) {
            const q0 = new Quaternion(track.values[0], track.values[1], track.values[2], track.values[3])
            const qLastIdx = (count - 1) * 4
            const qLast = new Quaternion(track.values[qLastIdx], track.values[qLastIdx + 1], track.values[qLastIdx + 2], track.values[qLastIdx + 3])
            if (q0.dot(qLast) < 0) q0.set(-q0.x, -q0.y, -q0.z, -q0.w)
            track.values[qLastIdx] = q0.x
            track.values[qLastIdx + 1] = q0.y
            track.values[qLastIdx + 2] = q0.z
            track.values[qLastIdx + 3] = q0.w
          } else {
            for (let k = 0; k < stride; k++) {
              track.values[(count - 1) * stride + k] = track.values[k]
            }
          }
        }
        appliedIssueIds.push(iss.issueId)
      } else if (iss.category === 'ground-penetration') {
        const liftY = iss.metricValue
        const pelvisBone = options.registry.get_bone_by_id(options.profile.pelvisBoneId)
        if (pelvisBone !== undefined) {
          const posTrack = clonedTracks.find((t) => t.name === `${pelvisBone.name}.position`)
          if (posTrack !== undefined) {
            for (let i = 1; i < posTrack.values.length; i += 3) {
              posTrack.values[i] += liftY
            }
          }
        }
        appliedIssueIds.push(iss.issueId)
      } else if (iss.category === 'missing-bone-track' && iss.targetBoneName !== undefined) {
        const bone = options.skeleton.bones.find((b: Bone) => b.name === iss.targetBoneName)
        if (bone !== undefined) {
          const id = options.registry.get_bone_id(bone) ?? bone.name
          const rest = options.restPose.get(id)
          if (rest !== undefined) {
            clonedTracks.push(new QuaternionKeyframeTrack(
              `${bone.name}.quaternion`,
              [0, duration],
              [...rest.rotation, ...rest.rotation]
            ))
          }
        }
        appliedIssueIds.push(iss.issueId)
      }
    }

    const repairedClip = new AnimationClip(`${options.clip.name}_repaired`, duration, clonedTracks)
    const afterReport = this.analyze_animation({
      clip: repairedClip,
      clipId: options.clipId,
      skeleton: options.skeleton,
      registry: options.registry,
      restPose: options.restPose,
      profile: options.profile
    })

    return {
      repairedClip,
      appliedIssueIds,
      skippedUnsafeIds,
      beforeReport: options.report,
      afterReport
    }
  }

  private static prune_redundant_keyframes_in_track (track: KeyframeTrack): KeyframeTrack {
    const stride = track.name.endsWith('.quaternion') ? 4 : 3
    const count = Math.floor(track.times.length)
    if (count <= 2) return track

    const keptTimes: number[] = [track.times[0]]
    const keptValues: number[] = Array.from(track.values.slice(0, stride))
    for (let i = 1; i < count - 1; i++) {
      let samePrev = true
      let sameNext = true
      for (let k = 0; k < stride; k++) {
        const prevV = track.values[(i - 1) * stride + k]
        const currV = track.values[i * stride + k]
        const nextV = track.values[(i + 1) * stride + k]
        if (Math.abs(currV - prevV) > 1e-4) samePrev = false
        if (Math.abs(currV - nextV) > 1e-4) sameNext = false
      }
      if (!(samePrev && sameNext)) {
        keptTimes.push(track.times[i])
        for (let k = 0; k < stride; k++) keptValues.push(track.values[i * stride + k])
      }
    }
    keptTimes.push(track.times[count - 1])
    for (let k = 0; k < stride; k++) keptValues.push(track.values[(count - 1) * stride + k])

    return track.name.endsWith('.quaternion')
      ? new QuaternionKeyframeTrack(track.name, keptTimes, keptValues)
      : new VectorKeyframeTrack(track.name, keptTimes, keptValues)
  }
}
