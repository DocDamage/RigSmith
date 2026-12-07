import {
  AnimationClip,
  QuaternionKeyframeTrack,
  type Skeleton,
  Vector3,
  VectorKeyframeTrack
} from 'three'
import { GroundingSolver } from '../contacts/GroundingSolver.ts'
import { FIXED_SIMULATION_DT } from '../motion-runtime/MotionClock.ts'
import { PoseAdapter, PoseBuffer } from '../motion-runtime/PoseBuffer.ts'
import {
  MOTION_RUNTIME_VERSION,
  type BakeRecord,
  type ContactTrack,
  type RigCapabilityProfile,
  type SecondaryMotionProfile,
  type TestScenarioObstacle
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { KawaiiChainSolver } from '../secondary-motion/KawaiiChainSolver.ts'
import { WorldCollisionBackend } from '../world/WorldCollisionBackend.ts'

export interface BakeOptions {
  clip: AnimationClip
  clipId: string
  skeleton: Skeleton
  registry: RigIdentityRegistry
  restPose: PoseBuffer
  rigProfile: RigCapabilityProfile
  contactTracks: Map<string, ContactTrack>
  secondaryProfile: SecondaryMotionProfile
  obstacles: TestScenarioObstacle[]
  loop: boolean
  inPlaceOutput: boolean
  enableGrounding: boolean
  enableSecondaryMotion: boolean
  sampleFps?: number
  inputHash?: string
  signal?: AbortSignal
}

export interface BakeResult {
  bakedClip: AnimationClip
  record: BakeRecord
}

/**
 * Isolated deterministic motion baker.
 * Evaluates a frozen rig + clip + contacts + dynamics snapshot at fixed 60 Hz steps,
 * handles non-grid endpoints and continuous looping cycles, and exports clean local tracks.
 */
export class AnimationBaker {
  public static bake_clip (options: BakeOptions): BakeResult {
    const duration = Math.max(FIXED_SIMULATION_DT, options.clip.duration)
    const sampleFps = options.sampleFps ?? 30
    const sampleDt = 1 / sampleFps

    // Clone skeleton pose so baking never mutates live editor state
    const savedEditorPose = PoseAdapter.capture_rest_pose(options.skeleton, options.registry)
    const world = new WorldCollisionBackend(options.obstacles)
    const grounding = new GroundingSolver()
    const chainSolver = new KawaiiChainSolver()

    const simStep = FIXED_SIMULATION_DT
    const totalSimTime = options.loop ? duration * 2 : duration
    const simSteps = Math.max(1, Math.ceil(totalSimTime / simStep))

    const simulatedPoses: Array<{ time: number, pose: PoseBuffer }> = []

    try {
      for (let step = 0; step <= simSteps; step++) {
        if (options.signal?.aborted) {
          throw new Error('Bake cancelled by caller.')
        }
        const t = Math.min(totalSimTime, step * simStep)
        const prevT = Math.max(0, t - simStep)

        const basePose = PoseAdapter.sample_clip_to_pose(
          options.clip,
          t,
          options.loop,
          options.restPose,
          options.skeleton,
          options.registry
        )
        PoseAdapter.apply_pose_to_skeleton(basePose, options.skeleton, options.registry)

        grounding.solve({
          skeleton: options.skeleton,
          registry: options.registry,
          profile: options.rigProfile,
          contactTracks: options.contactTracks,
          world,
          prevClipTime: prevT,
          nextClipTime: t,
          loopDuration: options.loop ? duration : undefined,
          enabled: options.enableGrounding
        })

        chainSolver.step_chains({
          chains: options.secondaryProfile.chains,
          roleFilter: 'authoritative',
          skeleton: options.skeleton,
          registry: options.registry,
          dt: simStep,
          enabled: options.enableSecondaryMotion,
          deliberateActionActive: false
        })
        chainSolver.step_chains({
          chains: options.secondaryProfile.chains,
          roleFilter: 'cosmetic',
          skeleton: options.skeleton,
          registry: options.registry,
          dt: simStep,
          enabled: options.enableSecondaryMotion,
          deliberateActionActive: false
        })

        const solved = PoseAdapter.capture_rest_pose(options.skeleton, options.registry)

        // For looping clips, keep the second warmed-up cycle [duration, 2*duration] shifted to [0, duration]
        if (!options.loop) {
          simulatedPoses.push({ time: t, pose: solved })
        } else if (t >= duration - 1e-6) {
          simulatedPoses.push({ time: Math.max(0, t - duration), pose: solved })
        }
      }
    } finally {
      PoseAdapter.apply_pose_to_skeleton(savedEditorPose, options.skeleton, options.registry)
    }

    // Build exact output sample times including non-grid endpoint `duration`
    const outTimes: number[] = []
    const stepsOut = Math.floor(duration / sampleDt + 1e-6)
    for (let i = 0; i <= stepsOut; i++) {
      outTimes.push(Math.min(duration, i * sampleDt))
    }
    if (duration - outTimes[outTimes.length - 1] > 1e-4) {
      outTimes.push(duration)
    }

    const sampledPoses: PoseBuffer[] = outTimes.map((targetT) =>
      this.sample_simulated_pose(simulatedPoses, targetT)
    )

    // Measure loop endpoint continuity error
    let endpointErrorMax = 0
    if (sampledPoses.length >= 2) {
      const first = sampledPoses[0]
      const last = sampledPoses[sampledPoses.length - 1]
      for (const [boneId, trA] of first.entries()) {
        const trB = last.get(boneId)
        if (trB !== undefined) {
          const d = new Vector3(...trA.position).distanceTo(new Vector3(...trB.position))
          endpointErrorMax = Math.max(endpointErrorMax, d)
        }
      }
    }

    const tracks: Array<VectorKeyframeTrack | QuaternionKeyframeTrack> = []
    const bakedBoneIds: string[] = []

    for (const bone of options.skeleton.bones) {
      const boneId = options.registry.get_bone_id(bone) ?? bone.name
      const trackName = options.registry.get_export_name(boneId) ?? bone.name
      bakedBoneIds.push(boneId)

      const posValues: number[] = []
      const quatValues: number[] = []
      for (const pose of sampledPoses) {
        const tr = pose.get(boneId)
        if (tr !== undefined) {
          posValues.push(tr.position[0], tr.position[1], tr.position[2])
          quatValues.push(tr.rotation[0], tr.rotation[1], tr.rotation[2], tr.rotation[3])
        } else {
          posValues.push(bone.position.x, bone.position.y, bone.position.z)
          quatValues.push(bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w)
        }
      }

      tracks.push(new VectorKeyframeTrack(`${trackName}.position`, outTimes, posValues))
      tracks.push(new QuaternionKeyframeTrack(`${trackName}.quaternion`, outTimes, quatValues))
    }

    const bakedClip = new AnimationClip(`${options.clip.name}_baked`, duration, tracks)
    const record: BakeRecord = {
      bakeId: `bake_${Math.random().toString(36).slice(2, 9)}`,
      clipId: options.clipId,
      inputHash: options.inputHash ?? `${options.clip.name}_${duration.toFixed(4)}`,
      runtimeVersion: MOTION_RUNTIME_VERSION,
      sampleIntervalSeconds: sampleDt,
      bakedBoneIds,
      groundAssumption: options.obstacles.length > 1 ? 'scenario' : 'flat-floor',
      inPlaceOutput: options.inPlaceOutput,
      endpointErrorMax: Number(endpointErrorMax.toFixed(5)),
      createdAtIso: new Date().toISOString()
    }

    return { bakedClip, record }
  }

  private static sample_simulated_pose (
    frames: Array<{ time: number, pose: PoseBuffer }>,
    targetTime: number
  ): PoseBuffer {
    if (frames.length === 0) return new PoseBuffer()
    if (frames.length === 1 || targetTime <= frames[0].time) return frames[0].pose
    if (targetTime >= frames[frames.length - 1].time) return frames[frames.length - 1].pose

    let lo = 0
    let hi = frames.length - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (frames[mid].time <= targetTime) lo = mid
      else hi = mid
    }

    const f0 = frames[lo]
    const f1 = frames[hi]
    const span = f1.time - f0.time
    const alpha = span > 1e-6 ? (targetTime - f0.time) / span : 0
    return PoseAdapter.interpolate_poses(f0.pose, f1.pose, alpha)
  }
}
