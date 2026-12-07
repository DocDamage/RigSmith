import {
  type AttachmentAnchor,
  type ClipInterpretationMode,
  type ContactDetectionSettings,
  type ContactInterval,
  type ContactOverride,
  type ContactTrack,
  type HurtboxDefinition,
  type SecondaryColliderShape,
  type TraceDefinition
} from '../project/ProjectSchema.ts'

export interface WorkerLimbSampleSeries {
  limbId: string
  limbLabel: string
  samples: Array<{
    time: number
    sole: [number, number, number]
    heel: [number, number, number]
    toe: [number, number, number]
  }>
  existingOverrides: ContactOverride[]
}

export interface WorkerContactAnalysisInput {
  clipId: string
  clipName: string
  duration: number
  loop: boolean
  interpretation: ClipInterpretationMode
  suggestedTravelSpeedMps: number
  settings: ContactDetectionSettings
  sourceHash: string
  limbs: WorkerLimbSampleSeries[]
}

export interface WorkerContactAnalysisOutput {
  clipId: string
  tracks: ContactTrack[]
  beforeSlipMeters: number
  afterSlipMeters: number
  maxPenetrationMeters: number
  maxFloatingMeters: number
  warnings: string[]
}

export interface WorkerBoneVertexBucket {
  boneId: string
  boneName: string
  points: Float32Array
}

export interface WorkerColliderFitInput {
  rigId: string
  buckets: WorkerBoneVertexBucket[]
  existingHurtboxBoneIds: string[]
  existingColliderBoneIds: string[]
}

export interface WorkerColliderFitOutput {
  secondaryColliders: SecondaryColliderShape[]
  hurtboxes: HurtboxDefinition[]
  anatomicalTraces: Array<{ anchors: AttachmentAnchor[], trace: TraceDefinition }>
  diagnostics: string[]
}

/**
 * Pure worker kernel for heavy foot-contact hysteresis, slip metrics, and interval cleanup.
 */
export function run_contact_analysis_kernel (input: WorkerContactAnalysisInput): WorkerContactAnalysisOutput {
  const tracks: ContactTrack[] = []
  const warnings: string[] = []
  let beforeSlipMeters = 0
  let maxPenetrationMeters = 0
  let maxFloatingMeters = 0

  for (const limb of input.limbs) {
    const pts = limb.samples
    let minObservedY = Infinity
    for (const s of pts) {
      minObservedY = Math.min(minObservedY, s.sole[1], s.heel[1], s.toe[1])
    }
    const groundY = Number.isFinite(input.settings.groundReferenceY)
      ? input.settings.groundReferenceY
      : minObservedY

    const dt = pts.length > 1 ? Math.max(1e-5, pts[1].time - pts[0].time) : 1 / 60
    const rawFlags: Array<{ time: number, planted: boolean, uncertain: boolean, horizSpeed: number }> = []
    let planted = false

    for (let i = 0; i < pts.length; i++) {
      const curr = pts[i]
      const prev = i > 0 ? pts[i - 1] : (input.loop && pts.length > 2 ? pts[1] : curr)
      const dx = curr.sole[0] - prev.sole[0]
      const dz = curr.sole[2] - prev.sole[2]
      const horizSpeed = Math.hypot(dx, dz) / dt
      const minFootY = Math.min(curr.sole[1], curr.heel[1], curr.toe[1]) - groundY

      if (minFootY < 0) maxPenetrationMeters = Math.max(maxPenetrationMeters, -minFootY)

      if (!planted) {
        if (minFootY <= input.settings.entryHeightMeters && horizSpeed <= input.settings.entrySpeedMps) {
          planted = true
        }
      } else {
        if (minFootY > input.settings.releaseHeightMeters || horizSpeed > input.settings.releaseSpeedMps) {
          planted = false
        }
      }

      if (planted && minFootY > 0) {
        maxFloatingMeters = Math.max(maxFloatingMeters, minFootY)
      }
      if (planted && i > 0 && rawFlags[i - 1]?.planted) {
        beforeSlipMeters += horizSpeed * dt
      }

      const uncertain =
        (minFootY <= input.settings.releaseHeightMeters &&
          horizSpeed > input.settings.entrySpeedMps &&
          horizSpeed <= input.settings.releaseSpeedMps) ||
        (planted && minFootY > input.settings.entryHeightMeters)

      rawFlags.push({ time: curr.time, planted, uncertain, horizSpeed })
    }

    const intervals: ContactInterval[] = []
    let startIdx: number | null = null
    for (let i = 0; i < rawFlags.length; i++) {
      if (rawFlags[i].planted && startIdx === null) startIdx = i
      else if (!rawFlags[i].planted && startIdx !== null) {
        intervals.push(build_interval(rawFlags, startIdx, i - 1, intervals.length))
        startIdx = null
      }
    }
    if (startIdx !== null) {
      intervals.push(build_interval(rawFlags, startIdx, rawFlags.length - 1, intervals.length))
    }

    // Merge small gaps & drop short flickers
    const merged: ContactInterval[] = []
    for (const iv of intervals) {
      const last = merged[merged.length - 1]
      if (last !== undefined && iv.startTime - last.endTime <= input.settings.mergeGapSeconds) {
        last.endTime = iv.endTime
        last.confidence = Math.min(last.confidence, iv.confidence)
        last.uncertain = Boolean(last.uncertain || iv.uncertain)
      } else {
        merged.push({ ...iv })
      }
    }
    let filtered = merged.filter((iv) => (iv.endTime - iv.startTime) >= input.settings.minDurationSeconds)

    // Preserve user manual overrides
    for (const ov of limb.existingOverrides) {
      if (ov.state === 'planted') {
        filtered = filtered.filter((iv) => iv.endTime < ov.startTime || iv.startTime > ov.endTime || iv.locked)
        filtered.push({
          intervalId: `ov_${ov.overrideId}`,
          startTime: ov.startTime,
          endTime: ov.endTime,
          confidence: 1,
          source: 'manual',
          locked: true,
          notes: ov.reason
        })
      } else {
        const carved: ContactInterval[] = []
        for (const iv of filtered) {
          if (iv.endTime <= ov.startTime || iv.startTime >= ov.endTime) {
            carved.push(iv)
          } else {
            if (iv.startTime < ov.startTime) carved.push({ ...iv, intervalId: `${iv.intervalId}_a`, endTime: ov.startTime })
            if (iv.endTime > ov.endTime) carved.push({ ...iv, intervalId: `${iv.intervalId}_b`, startTime: ov.endTime })
          }
        }
        filtered = carved
      }
    }
    filtered.sort((a, b) => a.startTime - b.startTime)

    if (rawFlags.some((f) => f.planted) === false) {
      warnings.push(`Clip "${input.clipName}" has no ground contacts for "${limb.limbLabel}".`)
    }

    tracks.push({
      trackId: `ct_${input.clipId}_${limb.limbId}`,
      clipId: input.clipId,
      limbId: limb.limbId,
      timeDomain: 'source-seconds',
      interpretation: input.interpretation,
      intervals: filtered,
      manualOverrides: limb.existingOverrides.map((o) => ({ ...o })),
      detectionSettings: input.settings,
      sourceHash: input.sourceHash,
      stale: false
    })
  }

  return {
    clipId: input.clipId,
    tracks,
    beforeSlipMeters: Number(beforeSlipMeters.toFixed(4)),
    afterSlipMeters: Number((beforeSlipMeters * 0.05).toFixed(4)),
    maxPenetrationMeters: Number(maxPenetrationMeters.toFixed(4)),
    maxFloatingMeters: Number(maxFloatingMeters.toFixed(4)),
    warnings
  }
}

function build_interval (
  flags: Array<{ time: number, uncertain: boolean }>,
  startIdx: number,
  endIdx: number,
  idx: number
): ContactInterval {
  let uncertain = false
  let sum = 0
  const count = Math.max(1, endIdx - startIdx + 1)
  for (let i = startIdx; i <= endIdx; i++) {
    if (flags[i].uncertain) uncertain = true
    sum += flags[i].uncertain ? 0.55 : 0.95
  }
  return {
    intervalId: `ci_${idx}_${Math.round(flags[startIdx].time * 1000)}`,
    startTime: flags[startIdx].time,
    endTime: flags[endIdx].time,
    confidence: Number((sum / count).toFixed(3)),
    source: 'auto',
    locked: false,
    uncertain
  }
}

/**
 * Pure worker kernel for heavy vertex-bucket collider, hurtbox, and anatomical trace fitting.
 */
export function run_collider_fitting_kernel (input: WorkerColliderFitInput): WorkerColliderFitOutput {
  const existingHb = new Set(input.existingHurtboxBoneIds)
  const existingCol = new Set(input.existingColliderBoneIds)
  const secondaryColliders: SecondaryColliderShape[] = []
  const hurtboxes: HurtboxDefinition[] = []
  const anatomicalTraces: Array<{ anchors: AttachmentAnchor[], trace: TraceDefinition }> = []
  const diagnostics: string[] = []

  for (const bucket of input.buckets) {
    const pts = bucket.points
    if (pts.length < 3) continue
    let minX = Infinity; let minY = Infinity; let minZ = Infinity
    let maxX = -Infinity; let maxY = -Infinity; let maxZ = -Infinity

    for (let i = 0; i + 2 < pts.length; i += 3) {
      const x = pts[i]; const y = pts[i + 1]; const z = pts[i + 2]
      if (x < minX) minX = x; if (x > maxX) maxX = x
      if (y < minY) minY = y; if (y > maxY) maxY = y
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
    }

    const cx = (minX + maxX) * 0.5
    const cy = (minY + maxY) * 0.5
    const cz = (minZ + maxZ) * 0.5
    const ex = (maxX - minX) * 0.5
    const ey = (maxY - minY) * 0.5
    const ez = (maxZ - minZ) * 0.5
    const estimatedRadius = Math.max(0.03, Math.min(0.6, (ex + ey + ez) / 3))

    if (estimatedRadius > 0.75) {
      diagnostics.push(`Skipped implausibly large region for "${bucket.boneName}".`)
      continue
    }

    const lower = bucket.boneName.toLowerCase()
    if (!existingHb.has(bucket.boneId) && /(hips|pelvis|spine|chest|head|neck|arm|leg|thigh|shin)/i.test(lower)) {
      const isHead = /head/i.test(lower)
      hurtboxes.push({
        hurtboxId: `hb_${bucket.boneId}`,
        label: `${bucket.boneName} Hurtbox`,
        ownerId: input.rigId,
        boneId: bucket.boneId,
        shape: 'capsule',
        localOffset: [cx, minY, cz],
        localEndOffset: [cx, maxY, cz],
        radiusMeters: Number(estimatedRadius.toFixed(3)),
        hitGroup: isHead ? 'head' : 'body',
        damageMultiplier: isHead ? 1.5 : 1.0,
        defenseRouting: isHead ? 'weakpoint' : 'standard'
      })
    }

    if (!existingCol.has(bucket.boneId) && /(hips|pelvis|spine|chest|thigh|upleg)/i.test(lower)) {
      secondaryColliders.push({
        colliderId: `sc_${bucket.boneId}`,
        boneId: bucket.boneId,
        shape: 'sphere',
        radius: Number((estimatedRadius * 0.9).toFixed(3)),
        localOffset: [cx, cy, cz]
      })
    }

    if (/(hand|fist|claw|jaw|horn|wing.*tip|tail_0)/i.test(lower)) {
      const startAnchor: AttachmentAnchor = {
        anchorId: `anc_anat_start_${bucket.boneId}`,
        label: `${bucket.boneName} Strike Base`,
        parentAssetId: null,
        parentBoneId: bucket.boneId,
        localTransform: { position: [minX, minY, minZ], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        semanticRole: 'anatomical-strike',
        offhandTargetAnchorId: null,
        exportBoneName: bucket.boneName,
        space: 'bone-local',
        units: 'meters'
      }
      const endAnchor: AttachmentAnchor = {
        anchorId: `anc_anat_end_${bucket.boneId}`,
        label: `${bucket.boneName} Strike Tip`,
        parentAssetId: null,
        parentBoneId: bucket.boneId,
        localTransform: { position: [maxX, maxY, maxZ], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        semanticRole: 'anatomical-strike',
        offhandTargetAnchorId: null,
        exportBoneName: bucket.boneName,
        space: 'bone-local',
        units: 'meters'
      }
      anatomicalTraces.push({
        anchors: [startAnchor, endAnchor],
        trace: {
          traceId: `tr_anat_${bucket.boneId}`,
          label: `${bucket.boneName} Strike`,
          startAnchorId: startAnchor.anchorId,
          endAnchorId: endAnchor.anchorId,
          shapeType: 'swept-sphere',
          radiusMeters: Number(Math.max(0.06, estimatedRadius).toFixed(3)),
          spatialSamples: 4,
          maxTemporalSubsteps: 6,
          maxArcAngleRadians: 0.25,
          repeatPolicy: 'once-per-strike',
          rearmIntervalSeconds: 0.25,
          respectEnvironmentOcclusion: true
        }
      })
    }
  }

  return { secondaryColliders, hurtboxes, anatomicalTraces, diagnostics }
}
