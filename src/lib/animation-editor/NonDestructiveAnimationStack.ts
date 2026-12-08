import {
  AnimationClip,
  type Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  type Skeleton,
  Vector3,
  VectorKeyframeTrack
} from 'three'
import { PoseAdapter, PoseBuffer } from '../motion-runtime/PoseBuffer.ts'
import { type TransformData } from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

export type KeyframeInterpolation = 'linear' | 'bezier' | 'step'
export type LayerBlendMode = 'override' | 'additive'
export type LayerLoopMode = 'repeat' | 'pingpong' | 'clamp'
export type AnimationLayerKind =
  | 'base'
  | 'override'
  | 'additive'
  | 'keyframe-edit'
  | 'procedural-ik'
  | 'procedural-tail'
  | 'procedural-wing'

export interface BoneMaskFilter {
  mode: 'all' | 'include' | 'exclude'
  boneIds: string[]
}

export interface LayerKeyframeEntry {
  keyId: string
  boneId: string
  property: 'position' | 'quaternion' | 'scale'
  time: number
  value: number[]
  interpolation: KeyframeInterpolation
  inTangent?: number[]
  outTangent?: number[]
}

export interface AnimationLayerDefinition {
  layerId: string
  label: string
  kind: AnimationLayerKind
  enabled: boolean
  weight: number
  blendMode: LayerBlendMode
  sourceClipId: string | null
  trimStart: number
  trimEnd: number | null
  offsetSeconds: number
  timeScale: number
  loopMode: LayerLoopMode
  boneMask: BoneMaskFilter
  keyframes: LayerKeyframeEntry[]
  activeTimeRange?: [number, number]
}

export interface AnimationLayerStackData {
  rigId?: string
  stackId: string
  targetClipId: string
  layers: AnimationLayerDefinition[]
}

export interface CopiedPoseSnapshot {
  sourceTime: number
  transforms: Record<string, TransformData>
}

function clone_stack_data (data: AnimationLayerStackData): AnimationLayerStackData {
  return JSON.parse(JSON.stringify(data)) as AnimationLayerStackData
}

function remap_layer_time (globalTime: number, layer: AnimationLayerDefinition, clipDuration: number): number {
  const start = Math.max(0, layer.trimStart)
  const end = layer.trimEnd !== null ? Math.max(start + 1e-4, Math.min(clipDuration, layer.trimEnd)) : Math.max(start + 1e-4, clipDuration)
  const span = Math.max(1e-4, end - start)
  const scaled = (globalTime - layer.offsetSeconds) * Math.max(0.01, layer.timeScale)

  if (layer.loopMode === 'clamp') {
    return start + Math.max(0, Math.min(span, scaled))
  }
  if (layer.loopMode === 'pingpong') {
    const cycle = span * 2
    const mod = ((scaled % cycle) + cycle) % cycle
    return start + (mod <= span ? mod : cycle - mod)
  }
  const mod = ((scaled % span) + span) % span
  return start + mod
}

function bone_passes_mask (boneId: string, mask: BoneMaskFilter): boolean {
  if (mask.mode === 'all') return true
  const listed = mask.boneIds.includes(boneId)
  return mask.mode === 'include' ? listed : !listed
}

function cubic_hermite (p0: number, p1: number, m0: number, m1: number, t: number): number {
  const t2 = t * t
  const t3 = t2 * t
  const h00 = 2 * t3 - 3 * t2 + 1
  const h10 = t3 - 2 * t2 + t
  const h01 = -2 * t3 + 3 * t2
  const h11 = t3 - t2
  return h00 * p0 + h10 * m0 + h01 * p1 + h11 * m1
}

function evaluate_keyframe_series (entries: LayerKeyframeEntry[], time: number): number[] | null {
  if (entries.length === 0) return null
  const sorted = [...entries].sort((a, b) => a.time - b.time)
  if (time <= sorted[0].time || sorted.length === 1) {
    return [...sorted[0].value]
  }
  const last = sorted[sorted.length - 1]
  if (time >= last.time) {
    return [...last.value]
  }

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]
    const b = sorted[i + 1]
    if (time >= a.time && time <= b.time) {
      if (a.interpolation === 'step') {
        return [...a.value]
      }
      const span = Math.max(1e-6, b.time - a.time)
      const alpha = (time - a.time) / span
      if (a.property === 'quaternion') {
        const qa = new Quaternion(a.value[0], a.value[1], a.value[2], a.value[3])
        const qb = new Quaternion(b.value[0], b.value[1], b.value[2], b.value[3])
        if (qa.dot(qb) < 0) qb.set(-qb.x, -qb.y, -qb.z, -qb.w)
        const ease = a.interpolation === 'bezier'
          ? alpha * alpha * (3 - 2 * alpha)
          : alpha
        const out = qa.clone().slerp(qb, ease)
        return [out.x, out.y, out.z, out.w]
      }
      const res: number[] = []
      for (let k = 0; k < a.value.length; k++) {
        if (a.interpolation === 'bezier') {
          const m0 = a.outTangent?.[k] ?? 0
          const m1 = b.inTangent?.[k] ?? 0
          res.push(cubic_hermite(a.value[k], b.value[k], m0, m1, alpha))
        } else {
          res.push(a.value[k] + (b.value[k] - a.value[k]) * alpha)
        }
      }
      return res
    }
  }
  return [...last.value]
}

/**
 * Priority 2: Non-destructive Animation Editor & Modifier Stack.
 * Preserves immutable source AnimationClips while supporting layered clips, additive blending,
 * per-bone masks, trimming, retiming, looping, curve keyframe edits, pose copy/paste,
 * full undo/redo, and deterministic baking.
 */
export class NonDestructiveAnimationStack {
  private data: AnimationLayerStackData
  private readonly undoStack: AnimationLayerStackData[] = []
  private readonly redoStack: AnimationLayerStackData[] = []

  constructor (targetClipId: string, initialData?: AnimationLayerStackData) {
    if (initialData !== undefined) {
      this.data = clone_stack_data(initialData)
    } else {
      this.data = {
        stackId: `stack_${targetClipId}`,
        targetClipId,
        layers: [
          {
            layerId: 'layer_base',
            label: 'Base Animation',
            kind: 'base',
            enabled: true,
            weight: 1,
            blendMode: 'override',
            sourceClipId: targetClipId,
            trimStart: 0,
            trimEnd: null,
            offsetSeconds: 0,
            timeScale: 1,
            loopMode: 'repeat',
            boneMask: { mode: 'all', boneIds: [] },
            keyframes: []
          }
        ]
      }
    }
  }

  public export_data (): AnimationLayerStackData {
    return clone_stack_data(this.data)
  }

  public can_undo (): boolean {
    return this.undoStack.length > 0
  }

  public can_redo (): boolean {
    return this.redoStack.length > 0
  }

  public undo (): boolean {
    const prev = this.undoStack.pop()
    if (prev === undefined) return false
    this.redoStack.push(clone_stack_data(this.data))
    this.data = prev
    return true
  }

  public redo (): boolean {
    const next = this.redoStack.pop()
    if (next === undefined) return false
    this.undoStack.push(clone_stack_data(this.data))
    this.data = next
    return true
  }

  public get_layers (): AnimationLayerDefinition[] {
    return this.data.layers.map((l) => ({
      ...l,
      boneMask: { ...l.boneMask, boneIds: [...l.boneMask.boneIds] },
      keyframes: l.keyframes.map((k) => ({ ...k, value: [...k.value] }))
    }))
  }

  public add_layer (layer: Partial<AnimationLayerDefinition> & { label: string }): AnimationLayerDefinition {
    this.push_undo()
    const created: AnimationLayerDefinition = {
      layerId: layer.layerId ?? `layer_${Math.random().toString(36).slice(2, 9)}`,
      label: layer.label,
      kind: layer.kind ?? 'override',
      enabled: layer.enabled ?? true,
      weight: layer.weight ?? 1,
      blendMode: layer.blendMode ?? (layer.kind === 'additive' ? 'additive' : 'override'),
      sourceClipId: layer.sourceClipId ?? null,
      trimStart: layer.trimStart ?? 0,
      trimEnd: layer.trimEnd ?? null,
      offsetSeconds: layer.offsetSeconds ?? 0,
      timeScale: layer.timeScale ?? 1,
      loopMode: layer.loopMode ?? 'repeat',
      boneMask: layer.boneMask ?? { mode: 'all', boneIds: [] },
      keyframes: layer.keyframes ? layer.keyframes.map((k) => ({ ...k, value: [...k.value] })) : [],
      activeTimeRange: layer.activeTimeRange === undefined ? undefined : [...layer.activeTimeRange]
    }
    this.data.layers.push(created)
    return created
  }

  public remove_layer (layerId: string): boolean {
    const idx = this.data.layers.findIndex((l) => l.layerId === layerId)
    if (idx === -1) return false
    this.push_undo()
    this.data.layers.splice(idx, 1)
    return true
  }

  public set_layer_enabled (layerId: string, enabled: boolean): void {
    const layer = this.data.layers.find((l) => l.layerId === layerId)
    if (layer === undefined || layer.enabled === enabled) return
    this.push_undo()
    layer.enabled = enabled
  }

  public set_layer_weight (layerId: string, weight: number): void {
    const layer = this.data.layers.find((l) => l.layerId === layerId)
    if (layer === undefined) return
    this.push_undo()
    layer.weight = Math.max(0, Math.min(1, weight))
  }

  public set_layer_timing (
    layerId: string,
    timing: Partial<Pick<AnimationLayerDefinition, 'trimStart' | 'trimEnd' | 'offsetSeconds' | 'timeScale' | 'loopMode'>>
  ): void {
    const layer = this.data.layers.find((l) => l.layerId === layerId)
    if (layer === undefined) return
    this.push_undo()
    Object.assign(layer, timing)
  }

  public set_bone_mask (layerId: string, mask: BoneMaskFilter): void {
    const layer = this.data.layers.find((l) => l.layerId === layerId)
    if (layer === undefined) return
    this.push_undo()
    layer.boneMask = { mode: mask.mode, boneIds: [...mask.boneIds] }
  }

  public set_keyframe (
    layerId: string,
    key: Omit<LayerKeyframeEntry, 'keyId'> & { keyId?: string }
  ): LayerKeyframeEntry {
    const layer = this.data.layers.find((l) => l.layerId === layerId)
    if (layer === undefined) {
      throw new Error(`Unknown animation layer "${layerId}".`)
    }
    this.push_undo()
    const existingIdx = layer.keyframes.findIndex(
      (k) => k.boneId === key.boneId && k.property === key.property && Math.abs(k.time - key.time) < 1e-4
    )
    const entry: LayerKeyframeEntry = {
      keyId: key.keyId ?? `kf_${Math.random().toString(36).slice(2, 9)}`,
      boneId: key.boneId,
      property: key.property,
      time: Math.max(0, key.time),
      value: [...key.value],
      interpolation: key.interpolation,
      inTangent: key.inTangent ? [...key.inTangent] : undefined,
      outTangent: key.outTangent ? [...key.outTangent] : undefined
    }
    if (existingIdx >= 0) {
      layer.keyframes[existingIdx] = entry
    } else {
      layer.keyframes.push(entry)
    }
    return entry
  }

  public move_keyframe (layerId: string, keyId: string, newTime: number): boolean {
    const layer = this.data.layers.find((l) => l.layerId === layerId)
    const entry = layer?.keyframes.find((k) => k.keyId === keyId)
    if (entry === undefined) return false
    this.push_undo()
    entry.time = Math.max(0, newTime)
    return true
  }

  public delete_keyframe (layerId: string, keyId: string): boolean {
    const layer = this.data.layers.find((l) => l.layerId === layerId)
    if (layer === undefined) return false
    const idx = layer.keyframes.findIndex((k) => k.keyId === keyId)
    if (idx === -1) return false
    this.push_undo()
    layer.keyframes.splice(idx, 1)
    return true
  }

  public copy_pose (pose: PoseBuffer, sourceTime: number, boneIdFilter?: Set<string>): CopiedPoseSnapshot {
    const transforms: Record<string, TransformData> = {}
    for (const [boneId, tr] of pose.entries()) {
      if (boneIdFilter !== undefined && !boneIdFilter.has(boneId)) continue
      transforms[boneId] = {
        position: [...tr.position],
        rotation: [...tr.rotation],
        scale: [...tr.scale]
      }
    }
    return { sourceTime, transforms }
  }

  public paste_pose (
    layerId: string,
    time: number,
    snapshot: CopiedPoseSnapshot,
    options?: { mirrorX?: boolean, registry?: RigIdentityRegistry }
  ): number {
    const layer = this.data.layers.find((l) => l.layerId === layerId)
    if (layer === undefined) {
      throw new Error(`Unknown animation layer "${layerId}".`)
    }
    this.push_undo()
    let pasted = 0
    for (const [srcBoneId, tr] of Object.entries(snapshot.transforms)) {
      let targetBoneId = srcBoneId
      let pos = [...tr.position]
      let rot = [...tr.rotation]

      if (options?.mirrorX) {
        if (options.registry !== undefined) {
          const bone = options.registry.get_bone_by_id(srcBoneId)
          if (bone !== undefined) {
            const swappedName = bone.name
              .replace(/(_l\b|\.l\b|left)/gi, (m) => (m[0] === 'L' ? 'Right' : m[0] === 'l' ? 'right' : m[0] + (m[1] === 'L' ? 'R' : 'r')))
            const mirrorMatch = options.registry.find_bone_by_name_or_id(swappedName)
            if (mirrorMatch !== undefined) {
              targetBoneId = options.registry.get_bone_id(mirrorMatch) ?? srcBoneId
            }
          }
        }
        pos = [-pos[0], pos[1], pos[2]]
        rot = [rot[0], -rot[1], -rot[2], rot[3]]
      }

      layer.keyframes.push({
        keyId: `kf_${Math.random().toString(36).slice(2, 9)}`,
        boneId: targetBoneId,
        property: 'quaternion',
        time,
        value: rot,
        interpolation: 'linear'
      })
      layer.keyframes.push({
        keyId: `kf_${Math.random().toString(36).slice(2, 9)}`,
        boneId: targetBoneId,
        property: 'position',
        time,
        value: pos,
        interpolation: 'linear'
      })
      pasted++
    }
    return pasted
  }

  /**
   * Builds an anatomical bone-mask ID list from a skeleton (upper-body, lower-body, tail, wings).
   */
  public static build_region_mask_ids (
    skeleton: Skeleton,
    registry: RigIdentityRegistry,
    region: 'upper-body' | 'lower-body' | 'tail' | 'wings'
  ): string[] {
    const out: string[] = []
    for (const bone of skeleton.bones) {
      const id = registry.get_bone_id(bone) ?? bone.name
      const n = bone.name.toLowerCase()
      if (region === 'upper-body' && /spine|chest|neck|head|jaw|clavicle|shoulder|arm|hand|finger|wing/.test(n)) {
        out.push(id)
      } else if (region === 'lower-body' && /pelvis|hips|thigh|upleg|calf|shin|leg|foot|toe/.test(n)) {
        out.push(id)
      } else if (region === 'tail' && /tail|caudal/.test(n)) {
        out.push(id)
      } else if (region === 'wings' && /wing|pinion|feather/.test(n)) {
        out.push(id)
      }
    }
    return out
  }

  /**
   * Evaluates the full non-destructive layer stack at `globalTime` without modifying any source AnimationClip.
   */
  public evaluate_pose_at (options: {
    time: number
    clips: Map<string, AnimationClip>
    restPose: PoseBuffer
    skeleton: Skeleton
    registry: RigIdentityRegistry
  }): PoseBuffer {
    const result = options.restPose.clone()

    for (const layer of this.data.layers) {
      if (!layer.enabled || layer.weight <= 1e-4) continue
      if (layer.activeTimeRange !== undefined &&
        (options.time < layer.activeTimeRange[0] || options.time > layer.activeTimeRange[1])) continue

      const srcClip = layer.sourceClipId !== null ? options.clips.get(layer.sourceClipId) : undefined
      const clipDuration = srcClip?.duration ?? this.compute_effective_duration(options.clips)
      const localTime = remap_layer_time(options.time, layer, clipDuration)

      let layerPose: PoseBuffer
      if (srcClip !== undefined) {
        layerPose = PoseAdapter.sample_clip_to_pose(
          srcClip,
          localTime,
          layer.loopMode === 'repeat',
          options.restPose,
          options.skeleton,
          options.registry
        )
      } else {
        layerPose = result.clone()
      }

      // Apply layer's non-destructive keyframe edits over `layerPose`
      if (layer.keyframes.length > 0) {
        const grouped = new Map<string, LayerKeyframeEntry[]>()
        for (const kf of layer.keyframes) {
          const gKey = `${kf.boneId}::${kf.property}`
          const arr = grouped.get(gKey) ?? []
          arr.push(kf)
          grouped.set(gKey, arr)
        }
        for (const [gKey, entries] of grouped.entries()) {
          const [boneId, prop] = gKey.split('::')
          const evaluated = evaluate_keyframe_series(entries, localTime)
          if (evaluated === null) continue
          const curr = layerPose.get(boneId) ?? options.restPose.get(boneId)
          if (curr === undefined) continue
          if (prop === 'position' && evaluated.length >= 3) {
            curr.position = [evaluated[0], evaluated[1], evaluated[2]]
          } else if (prop === 'quaternion' && evaluated.length >= 4) {
            const q = new Quaternion(evaluated[0], evaluated[1], evaluated[2], evaluated[3]).normalize()
            curr.rotation = [q.x, q.y, q.z, q.w]
          } else if (prop === 'scale' && evaluated.length >= 3) {
            curr.scale = [evaluated[0], evaluated[1], evaluated[2]]
          }
          layerPose.set(boneId, curr)
        }
      }

      // Blend layerPose onto result respecting boneMask and blendMode
      for (const bone of options.skeleton.bones) {
        const boneId = options.registry.get_bone_id(bone) ?? bone.name
        if (!bone_passes_mask(boneId, layer.boneMask)) continue

        const baseTr = result.get(boneId)
        const layerTr = layerPose.get(boneId)
        const restTr = options.restPose.get(boneId)
        if (baseTr === undefined || layerTr === undefined) continue

        const w = layer.weight
        if (layer.blendMode === 'additive' && restTr !== undefined) {
          const basePos = new Vector3(...baseTr.position)
          const deltaPos = new Vector3(...layerTr.position).sub(new Vector3(...restTr.position))
          basePos.addScaledVector(deltaPos, w)

          const restQ = new Quaternion(...restTr.rotation).normalize()
          const layerQ = new Quaternion(...layerTr.rotation).normalize()
          const deltaQ = restQ.clone().invert().multiply(layerQ)
          const scaledDeltaQ = new Quaternion().slerpQuaternions(new Quaternion(), deltaQ, w)
          const outQ = new Quaternion(...baseTr.rotation).multiply(scaledDeltaQ).normalize()

          result.set(boneId, {
            position: [basePos.x, basePos.y, basePos.z],
            rotation: [outQ.x, outQ.y, outQ.z, outQ.w],
            scale: [...baseTr.scale]
          })
        } else {
          const outPos = new Vector3(...baseTr.position).lerp(new Vector3(...layerTr.position), w)
          const qA = new Quaternion(...baseTr.rotation)
          const qB = new Quaternion(...layerTr.rotation)
          if (qA.dot(qB) < 0) qB.set(-qB.x, -qB.y, -qB.z, -qB.w)
          const outQ = qA.clone().slerp(qB, w).normalize()
          const outScale = new Vector3(...baseTr.scale).lerp(new Vector3(...layerTr.scale), w)
          result.set(boneId, {
            position: [outPos.x, outPos.y, outPos.z],
            rotation: [outQ.x, outQ.y, outQ.z, outQ.w],
            scale: [outScale.x, outScale.y, outScale.z]
          })
        }
      }
    }

    return result
  }

  public compute_effective_duration (clips: Map<string, AnimationClip>): number {
    let maxDur = 0
    for (const layer of this.data.layers) {
      if (!layer.enabled) continue
      if (layer.sourceClipId !== null) {
        const clipDur = clips.get(layer.sourceClipId)?.duration ?? 1
        const end = layer.trimEnd !== null ? Math.min(clipDur, layer.trimEnd) : clipDur
        const span = Math.max(0.05, (end - layer.trimStart) / Math.max(0.01, layer.timeScale))
        maxDur = Math.max(maxDur, layer.offsetSeconds + span)
      } else if (layer.keyframes.length > 0) {
        const maxKfTime = layer.keyframes.reduce((m, k) => Math.max(m, k.time), 0)
        const span = Math.max(0, (maxKfTime - layer.trimStart) / Math.max(0.01, layer.timeScale))
        if (span > 0) maxDur = Math.max(maxDur, layer.offsetSeconds + span)
      }
    }
    return Math.max(0.1, maxDur)
  }

  public bake_to_clip (options: {
    outputName: string
    fps?: number
    clips: Map<string, AnimationClip>
    restPose: PoseBuffer
    skeleton: Skeleton
    registry: RigIdentityRegistry
  }): AnimationClip {
    const fps = Math.max(10, Math.min(120, options.fps ?? 30))
    const duration = this.compute_effective_duration(options.clips)
    const sampleTimes: number[] = []
    const steps = Math.max(1, Math.round(duration * fps))
    for (let i = 0; i <= steps; i++) {
      sampleTimes.push(Math.min(duration, (i / steps) * duration))
    }

    const posBuckets = new Map<Bone, number[]>()
    const rotBuckets = new Map<Bone, number[]>()
    for (const bone of options.skeleton.bones) {
      posBuckets.set(bone, [])
      rotBuckets.set(bone, [])
    }

    for (const t of sampleTimes) {
      const pose = this.evaluate_pose_at({
        time: t,
        clips: options.clips,
        restPose: options.restPose,
        skeleton: options.skeleton,
        registry: options.registry
      })
      for (const bone of options.skeleton.bones) {
        const boneId = options.registry.get_bone_id(bone) ?? bone.name
        const tr = pose.get(boneId) ?? options.restPose.get(boneId)
        if (tr === undefined) continue
        posBuckets.get(bone)!.push(tr.position[0], tr.position[1], tr.position[2])
        rotBuckets.get(bone)!.push(tr.rotation[0], tr.rotation[1], tr.rotation[2], tr.rotation[3])
      }
    }

    const tracks = []
    for (const bone of options.skeleton.bones) {
      const boneId = options.registry.get_bone_id(bone) ?? bone.name
      const exportName = options.registry.get_export_name(boneId) ?? bone.name
      tracks.push(new VectorKeyframeTrack(`${exportName}.position`, sampleTimes, posBuckets.get(bone)!))
      tracks.push(new QuaternionKeyframeTrack(`${exportName}.quaternion`, sampleTimes, rotBuckets.get(bone)!))
    }

    return new AnimationClip(options.outputName, duration, tracks)
  }

  private push_undo (): void {
    this.undoStack.push(clone_stack_data(this.data))
    this.redoStack.length = 0
  }
}
