import {
  type AnimationClip,
  Bone,
  type KeyframeTrack,
  type Matrix4,
  Quaternion,
  type Skeleton,
  Vector3
} from 'three'
import { type TransformData } from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

function update_bone_subtree_world (bone: Bone): void {
  for (const child of bone.children) {
    if (child instanceof Bone) {
      child.updateMatrix()
      child.matrixWorld.multiplyMatrices(bone.matrixWorld, child.matrix)
      update_bone_subtree_world(child)
    }
  }
}

/**
 * Updates `matrixWorld` for every bone in `skeleton`, optionally rooted at `actorRootMatrix`
 * without mutating `rootBone.parent` or scene graph parenting.
 */
export function update_skeleton_world_matrices (skeleton: Skeleton, actorRootMatrix?: Matrix4): void {
  const boneSet = new Set<Bone>(skeleton.bones)
  for (const bone of skeleton.bones) {
    const isRoot = bone.parent === null || !boneSet.has(bone.parent as Bone)
    if (!isRoot) continue
    bone.updateMatrix()
    if (actorRootMatrix !== undefined) {
      bone.matrixWorld.multiplyMatrices(actorRootMatrix, bone.matrix)
    } else if (bone.parent !== null) {
      bone.parent.updateMatrixWorld(true)
      bone.matrixWorld.multiplyMatrices(bone.parent.matrixWorld, bone.matrix)
    } else {
      bone.matrixWorld.copy(bone.matrix)
    }
    update_bone_subtree_world(bone)
  }
}

export class PoseBuffer {
  private readonly transforms = new Map<string, TransformData>()

  public set (boneId: string, transform: TransformData): void {
    this.transforms.set(boneId, {
      position: [...transform.position],
      rotation: [...transform.rotation],
      scale: [...transform.scale]
    })
  }

  public get (boneId: string): TransformData | undefined {
    return this.transforms.get(boneId)
  }

  public clone (): PoseBuffer {
    const copy = new PoseBuffer()
    for (const [id, tr] of this.transforms.entries()) {
      copy.set(id, tr)
    }
    return copy
  }

  public entries (): IterableIterator<[string, TransformData]> {
    return this.transforms.entries()
  }

  public size (): number {
    return this.transforms.size
  }
}

function sample_track_linear (
  times: ArrayLike<number>,
  values: ArrayLike<number>,
  valueSize: number,
  time: number,
  isQuaternion: boolean
): number[] {
  const n = times.length
  if (n === 0) {
    return isQuaternion ? [0, 0, 0, 1] : new Array<number>(valueSize).fill(0)
  }
  if (n === 1 || time <= times[0]) {
    const out: number[] = []
    for (let k = 0; k < valueSize; k++) out.push(values[k])
    return out
  }
  if (time >= times[n - 1]) {
    const start = (n - 1) * valueSize
    const out: number[] = []
    for (let k = 0; k < valueSize; k++) out.push(values[start + k])
    return out
  }

  let lo = 0
  let hi = n - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (times[mid] <= time) lo = mid
    else hi = mid
  }

  const t0 = times[lo]
  const t1 = times[hi]
  const alpha = t1 > t0 ? (time - t0) / (t1 - t0) : 0
  const o0 = lo * valueSize
  const o1 = hi * valueSize

  if (isQuaternion && valueSize === 4) {
    const q0 = new Quaternion(values[o0], values[o0 + 1], values[o0 + 2], values[o0 + 3])
    const q1 = new Quaternion(values[o1], values[o1 + 1], values[o1 + 2], values[o1 + 3])
    q0.slerp(q1, alpha)
    return [q0.x, q0.y, q0.z, q0.w]
  }

  const out: number[] = []
  for (let k = 0; k < valueSize; k++) {
    out.push(values[o0 + k] * (1 - alpha) + values[o1 + k] * alpha)
  }
  return out
}

function parse_track_target (track: KeyframeTrack): { nodeName: string, property: 'position' | 'quaternion' | 'scale' | null } {
  const dotIdx = track.name.lastIndexOf('.')
  if (dotIdx === -1) {
    return { nodeName: track.name, property: null }
  }
  let nodeName = track.name.slice(0, dotIdx)
  // Strip Three.js path prefixes like `Armature/` or `.bones[name]`
  const bracketMatch = nodeName.match(/\.bones\[(.+?)\]$/)
  if (bracketMatch !== null) {
    nodeName = bracketMatch[1]
  } else if (nodeName.includes('/')) {
    nodeName = nodeName.slice(nodeName.lastIndexOf('/') + 1)
  }
  const prop = track.name.slice(dotIdx + 1)
  if (prop === 'position' || prop === 'quaternion' || prop === 'scale') {
    return { nodeName, property: prop }
  }
  return { nodeName, property: null }
}

/**
 * Pure clip-sampling and skeleton-buffer adapter.
 * Evaluates AnimationClip directly at an explicit sourceClipTime so Three.js AnimationMixer.timeScale
 * never interferes with gameplay or deterministic baking clocks.
 */
export class PoseAdapter {
  public static capture_rest_pose (skeleton: Skeleton, registry: RigIdentityRegistry): PoseBuffer {
    const buf = new PoseBuffer()
    for (const bone of skeleton.bones) {
      const id = registry.get_bone_id(bone) ?? bone.name
      buf.set(id, {
        position: [bone.position.x, bone.position.y, bone.position.z],
        rotation: [bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w],
        scale: [bone.scale.x, bone.scale.y, bone.scale.z]
      })
    }
    return buf
  }

  public static sample_clip_to_pose (
    clip: AnimationClip,
    sourceTime: number,
    loop: boolean,
    restPose: PoseBuffer,
    skeleton: Skeleton,
    registry: RigIdentityRegistry
  ): PoseBuffer {
    const out = restPose.clone()
    const duration = Math.max(0, clip.duration)
    const evalTime = duration <= 0
      ? 0
      : loop
        ? ((sourceTime % duration) + duration) % duration
        : Math.max(0, Math.min(duration, sourceTime))

    const nameToId = new Map<string, string>()
    for (const bone of skeleton.bones) {
      const id = registry.get_bone_id(bone) ?? bone.name
      nameToId.set(bone.name, id)
      const exportName = registry.get_export_name(id)
      if (exportName !== undefined) {
        nameToId.set(exportName, id)
      }
    }

    for (const track of clip.tracks) {
      const parsed = parse_track_target(track)
      if (parsed.property === null) {
        continue
      }
      const boneId = nameToId.get(parsed.nodeName)
      if (boneId === undefined) {
        continue
      }
      const existing = out.get(boneId)
      if (existing === undefined) {
        continue
      }
      const sampled = sample_track_linear(
        track.times,
        track.values,
        track.getValueSize(),
        evalTime,
        parsed.property === 'quaternion'
      )
      if (parsed.property === 'position' && sampled.length >= 3) {
        existing.position = [sampled[0], sampled[1], sampled[2]]
      } else if (parsed.property === 'quaternion' && sampled.length >= 4) {
        existing.rotation = [sampled[0], sampled[1], sampled[2], sampled[3]]
      } else if (parsed.property === 'scale' && sampled.length >= 3) {
        existing.scale = [sampled[0], sampled[1], sampled[2]]
      }
    }

    return out
  }

  public static apply_pose_to_skeleton (
    pose: PoseBuffer,
    skeleton: Skeleton,
    registry: RigIdentityRegistry
  ): void {
    for (const bone of skeleton.bones) {
      const id = registry.get_bone_id(bone) ?? bone.name
      const tr = pose.get(id)
      if (tr === undefined) {
        continue
      }
      bone.position.set(tr.position[0], tr.position[1], tr.position[2])
      bone.quaternion.set(tr.rotation[0], tr.rotation[1], tr.rotation[2], tr.rotation[3])
      bone.scale.set(tr.scale[0], tr.scale[1], tr.scale[2])
    }
    skeleton.bones.forEach((b: Bone) => { b.updateMatrixWorld(true) })
  }

  public static interpolate_poses (a: PoseBuffer, b: PoseBuffer, alpha: number): PoseBuffer {
    const t = Math.max(0, Math.min(1, alpha))
    const out = new PoseBuffer()
    const va = new Vector3()
    const vb = new Vector3()
    const qa = new Quaternion()
    const qb = new Quaternion()

    for (const [boneId, trA] of a.entries()) {
      const trB = b.get(boneId)
      if (trB === undefined) {
        out.set(boneId, trA)
        continue
      }
      va.set(trA.position[0], trA.position[1], trA.position[2])
      vb.set(trB.position[0], trB.position[1], trB.position[2])
      va.lerp(vb, t)

      qa.set(trA.rotation[0], trA.rotation[1], trA.rotation[2], trA.rotation[3])
      qb.set(trB.rotation[0], trB.rotation[1], trB.rotation[2], trB.rotation[3])
      qa.slerp(qb, t)

      const s = [
        trA.scale[0] * (1 - t) + trB.scale[0] * t,
        trA.scale[1] * (1 - t) + trB.scale[1] * t,
        trA.scale[2] * (1 - t) + trB.scale[2] * t
      ] as [number, number, number]

      out.set(boneId, {
        position: [va.x, va.y, va.z],
        rotation: [qa.x, qa.y, qa.z, qa.w],
        scale: s
      })
    }
    return out
  }
}
