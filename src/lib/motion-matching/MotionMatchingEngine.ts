import { type AnimationClip, Quaternion, type Skeleton, Vector3 } from 'three'
import { PoseAdapter, PoseBuffer, update_skeleton_world_matrices } from '../motion-runtime/PoseBuffer.ts'
import { type RigCapabilityProfile } from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

export interface MotionTrajectorySample {
  dtSeconds: number
  localPosXZ: [number, number]
  localYawRad: number
}

export interface MotionFeatureFrame {
  frameId: string
  clipId: string
  timeSeconds: number
  clipDuration: number
  rootVelocity: [number, number, number]
  facingYawRad: number
  futureTrajectory: MotionTrajectorySample[]
  footPositionsLocal: Array<[number, number, number]>
  footVelocitiesLocal: Array<[number, number, number]>
}

export interface MotionMatchingDatabase {
  databaseId: string
  sampleRateHz: number
  frames: MotionFeatureFrame[]
  clipIds: string[]
}

export interface MotionMatchQuery {
  desiredVelocity: [number, number, number]
  desiredTrajectory: MotionTrajectorySample[]
  currentFootPositionsLocal?: Array<[number, number, number]>
  currentFootVelocitiesLocal?: Array<[number, number, number]>
  weights?: {
    trajectory?: number
    velocity?: number
    pose?: number
    stayOnCurrentClipBias?: number
  }
}

export interface MotionMatchCandidateScore {
  frame: MotionFeatureFrame
  totalCost: number
  trajectoryCost: number
  velocityCost: number
  poseCost: number
}

export interface MotionMatchSelection {
  selected: MotionMatchCandidateScore
  switchedClip: boolean
  alternatives: MotionMatchCandidateScore[]
}

export interface AnimationLayerBlendInput {
  pose: PoseBuffer
  weight: number
  blendMode: 'override' | 'additive'
  boneMaskIds?: Set<string>
}

/**
 * Layered animation blending helper supporting override, additive, per-bone masks,
 * and crossfade blending across pose buffers.
 */
export class AnimationLayerBlender {
  public static blend_layers (
    basePose: PoseBuffer,
    restPose: PoseBuffer,
    layers: AnimationLayerBlendInput[]
  ): PoseBuffer {
    const out = basePose.clone()

    for (const layer of layers) {
      const w = Math.max(0, Math.min(1, layer.weight))
      if (w <= 1e-4) continue

      for (const [boneId, layerTr] of layer.pose.entries()) {
        if (layer.boneMaskIds !== undefined && !layer.boneMaskIds.has(boneId)) continue
        const curr = out.get(boneId)
        const rest = restPose.get(boneId)
        if (curr === undefined) continue

        if (layer.blendMode === 'additive' && rest !== undefined) {
          const pos = new Vector3(...curr.position).addScaledVector(
            new Vector3(...layerTr.position).sub(new Vector3(...rest.position)),
            w
          )
          const deltaQ = new Quaternion(...rest.rotation).invert().multiply(new Quaternion(...layerTr.rotation))
          const scaledDelta = new Quaternion().slerpQuaternions(new Quaternion(), deltaQ, w)
          const rot = new Quaternion(...curr.rotation).multiply(scaledDelta).normalize()
          out.set(boneId, {
            position: [pos.x, pos.y, pos.z],
            rotation: [rot.x, rot.y, rot.z, rot.w],
            scale: [...curr.scale]
          })
        } else {
          const pos = new Vector3(...curr.position).lerp(new Vector3(...layerTr.position), w)
          const qa = new Quaternion(...curr.rotation)
          const qb = new Quaternion(...layerTr.rotation)
          if (qa.dot(qb) < 0) qb.set(-qb.x, -qb.y, -qb.z, -qb.w)
          const rot = qa.slerp(qb, w).normalize()
          out.set(boneId, {
            position: [pos.x, pos.y, pos.z],
            rotation: [rot.x, rot.y, rot.z, rot.w],
            scale: [...curr.scale]
          })
        }
      }
    }

    return out
  }
}

/**
 * Priority 9: Motion Matching & Layered Animation Engine.
 * Preprocesses animation clips into a searchable feature database (trajectory, velocity,
 * foot pose features), evaluates matching cost against movement intent, and blends smoothly
 * across selected motion segments.
 */
export class MotionMatchingEngine {
  private database: MotionMatchingDatabase = {
    databaseId: 'mm_empty',
    sampleRateHz: 30,
    frames: [],
    clipIds: []
  }

  private activeClipId: string | null = null
  private activeTime: number = 0
  private previousPose: PoseBuffer | null = null
  private crossfadeRemaining: number = 0
  private readonly crossfadeDurationSeconds = 0.18
  private timeSinceLastSwitch: number = 999
  private readonly minSwitchCooldownSeconds = 0.12

  public get_database (): MotionMatchingDatabase {
    return this.database
  }

  public get_active_state (): { clipId: string | null, timeSeconds: number } {
    return { clipId: this.activeClipId, timeSeconds: this.activeTime }
  }

  public build_database (options: {
    clips: Map<string, AnimationClip>
    skeleton: Skeleton
    registry: RigIdentityRegistry
    restPose: PoseBuffer
    profile: RigCapabilityProfile
    sampleRateHz?: number
  }): MotionMatchingDatabase {
    const sampleRateHz = Math.max(10, Math.min(60, options.sampleRateHz ?? 30))
    const dt = 1 / sampleRateHz
    const frames: MotionFeatureFrame[] = []
    const clipIds: string[] = []

    const pelvisBone = options.registry.get_bone_by_id(options.profile.pelvisBoneId) ?? options.skeleton.bones[0]
    const footBones = options.profile.supportLimbs.slice(0, 2).map((l) =>
      options.registry.get_bone_by_id(l.orderedBoneIds[l.orderedBoneIds.length - 1])
    )
    const saved = PoseAdapter.capture_rest_pose(options.skeleton, options.registry)

    const sample_world_features = (clip: AnimationClip, t: number): {
      pelvisPos: Vector3
      pelvisYaw: number
      feetLocal: Vector3[]
    } => {
      const pose = PoseAdapter.sample_clip_to_pose(clip, t, true, options.restPose, options.skeleton, options.registry)
      PoseAdapter.apply_pose_to_skeleton(pose, options.skeleton, options.registry)
      update_skeleton_world_matrices(options.skeleton)
      const pelvisPos = pelvisBone.getWorldPosition(new Vector3())
      const pelvisFwd = new Vector3(0, 0, 1).applyQuaternion(pelvisBone.getWorldQuaternion(new Quaternion()))
      const pelvisYaw = Math.atan2(pelvisFwd.x, pelvisFwd.z)
      const feetLocal = footBones.map((fb) => {
        if (fb === undefined) return new Vector3()
        return fb.getWorldPosition(new Vector3()).sub(pelvisPos)
      })
      return { pelvisPos, pelvisYaw, feetLocal }
    }

    try {
      for (const [clipId, clip] of options.clips.entries()) {
        clipIds.push(clipId)
        const duration = Math.max(dt, clip.duration)
        const stepCount = Math.max(2, Math.floor(duration * sampleRateHz))

        for (let i = 0; i < stepCount; i++) {
          const t = (i / stepCount) * duration
          const curr = sample_world_features(clip, t)
          const next = sample_world_features(clip, t + dt)

          const rootVel = next.pelvisPos.clone().sub(curr.pelvisPos).divideScalar(dt)
          const footVels = curr.feetLocal.map((fl, fIdx) =>
            next.feetLocal[fIdx].clone().sub(fl).divideScalar(dt)
          )

          const futureTrajectory: MotionTrajectorySample[] = [0.2, 0.4, 0.6].map((offset) => {
            const fut = sample_world_features(clip, t + offset)
            const rel = fut.pelvisPos.clone().sub(curr.pelvisPos)
            return {
              dtSeconds: offset,
              localPosXZ: [Number(rel.x.toFixed(4)), Number(rel.z.toFixed(4))],
              localYawRad: Number((fut.pelvisYaw - curr.pelvisYaw).toFixed(4))
            }
          })

          frames.push({
            frameId: `${clipId}@${i}`,
            clipId,
            timeSeconds: Number(t.toFixed(4)),
            clipDuration: duration,
            rootVelocity: [Number(rootVel.x.toFixed(4)), Number(rootVel.y.toFixed(4)), Number(rootVel.z.toFixed(4))],
            facingYawRad: Number(curr.pelvisYaw.toFixed(4)),
            futureTrajectory,
            footPositionsLocal: curr.feetLocal.map((f) => [Number(f.x.toFixed(4)), Number(f.y.toFixed(4)), Number(f.z.toFixed(4))]),
            footVelocitiesLocal: footVels.map((v) => [Number(v.x.toFixed(4)), Number(v.y.toFixed(4)), Number(v.z.toFixed(4))])
          })
        }
      }
    } finally {
      PoseAdapter.apply_pose_to_skeleton(saved, options.skeleton, options.registry)
    }

    this.database = {
      databaseId: `mm_${Date.now().toString(36)}`,
      sampleRateHz,
      frames,
      clipIds
    }
    if (clipIds.length > 0 && this.activeClipId === null) {
      this.activeClipId = clipIds[0]
      this.activeTime = 0
    }
    return this.database
  }

  public query_best_match (query: MotionMatchQuery): MotionMatchSelection {
    if (this.database.frames.length === 0) {
      throw new Error('MotionMatchingEngine database is empty; call build_database first.')
    }

    const wTraj = query.weights?.trajectory ?? 1.5
    const wVel = query.weights?.velocity ?? 1.0
    const wPose = query.weights?.pose ?? 0.8
    const stayBias = query.weights?.stayOnCurrentClipBias ?? 0.15

    const scored: MotionMatchCandidateScore[] = this.database.frames.map((frame) => {
      // Trajectory cost
      let trajErr = 0
      const count = Math.min(frame.futureTrajectory.length, query.desiredTrajectory.length)
      for (let i = 0; i < count; i++) {
        const a = frame.futureTrajectory[i]
        const b = query.desiredTrajectory[i]
        trajErr += Math.hypot(a.localPosXZ[0] - b.localPosXZ[0], a.localPosXZ[1] - b.localPosXZ[1])
        trajErr += Math.abs(a.localYawRad - b.localYawRad) * 0.35
      }
      if (count > 0) trajErr /= count

      // Velocity cost
      const velErr = Math.hypot(
        frame.rootVelocity[0] - query.desiredVelocity[0],
        frame.rootVelocity[1] - query.desiredVelocity[1],
        frame.rootVelocity[2] - query.desiredVelocity[2]
      )

      // Pose (foot positions + velocities) cost
      let poseErr = 0
      if (query.currentFootPositionsLocal !== undefined) {
        const fCount = Math.min(frame.footPositionsLocal.length, query.currentFootPositionsLocal.length)
        for (let i = 0; i < fCount; i++) {
          const fa = frame.footPositionsLocal[i]
          const fb = query.currentFootPositionsLocal[i]
          poseErr += Math.hypot(fa[0] - fb[0], fa[1] - fb[1], fa[2] - fb[2])
          if (query.currentFootVelocitiesLocal?.[i] !== undefined) {
            const va = frame.footVelocitiesLocal[i]
            const vb = query.currentFootVelocitiesLocal[i]
            poseErr += Math.hypot(va[0] - vb[0], va[1] - vb[1], va[2] - vb[2]) * 0.25
          }
        }
        if (fCount > 0) poseErr /= fCount
      }

      const biasPenalty = frame.clipId === this.activeClipId ? 0 : stayBias
      const trajectoryCost = Number((trajErr * wTraj).toFixed(4))
      const velocityCost = Number((velErr * wVel).toFixed(4))
      const poseCost = Number((poseErr * wPose).toFixed(4))
      const totalCost = Number((trajectoryCost + velocityCost + poseCost + biasPenalty).toFixed(4))

      return { frame, totalCost, trajectoryCost, velocityCost, poseCost }
    })

    scored.sort((a, b) => a.totalCost - b.totalCost)
    const best = scored[0]
    const switchedClip = best.frame.clipId !== this.activeClipId &&
      this.timeSinceLastSwitch >= this.minSwitchCooldownSeconds

    return {
      selected: best,
      switchedClip,
      alternatives: scored.slice(1, 4)
    }
  }

  public step_and_evaluate (options: {
    dtSeconds: number
    query: MotionMatchQuery
    clips: Map<string, AnimationClip>
    restPose: PoseBuffer
    skeleton: Skeleton
    registry: RigIdentityRegistry
  }): { pose: PoseBuffer, selection: MotionMatchSelection } {
    this.timeSinceLastSwitch += options.dtSeconds
    const selection = this.query_best_match(options.query)

    if (selection.switchedClip || this.activeClipId === null) {
      if (this.activeClipId !== null) {
        const prevClip = options.clips.get(this.activeClipId)
        if (prevClip !== undefined) {
          this.previousPose = PoseAdapter.sample_clip_to_pose(
            prevClip,
            this.activeTime,
            true,
            options.restPose,
            options.skeleton,
            options.registry
          )
          this.crossfadeRemaining = this.crossfadeDurationSeconds
        }
      }
      this.activeClipId = selection.selected.frame.clipId
      this.activeTime = selection.selected.frame.timeSeconds
      this.timeSinceLastSwitch = 0
    } else {
      const clip = options.clips.get(this.activeClipId)
      const dur = Math.max(0.05, clip?.duration ?? 1)
      this.activeTime = (this.activeTime + options.dtSeconds) % dur
    }

    const activeClip = options.clips.get(this.activeClipId)
    let pose = activeClip !== undefined
      ? PoseAdapter.sample_clip_to_pose(activeClip, this.activeTime, true, options.restPose, options.skeleton, options.registry)
      : options.restPose.clone()

    if (this.crossfadeRemaining > 0 && this.previousPose !== null) {
      this.crossfadeRemaining = Math.max(0, this.crossfadeRemaining - options.dtSeconds)
      const alpha = 1 - this.crossfadeRemaining / this.crossfadeDurationSeconds
      pose = PoseAdapter.interpolate_poses(this.previousPose, pose, alpha)
    }

    return { pose, selection }
  }
}
