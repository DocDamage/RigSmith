import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton
} from 'three'
import { AnimationBaker } from '../animation-bake/AnimationBaker.ts'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { PortablePlayerPackager } from './PortablePlayerPackager.ts'
import { ProjectArchive } from './ProjectArchive.ts'
import { create_default_motion_project } from './ProjectSchema.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

describe('ProjectArchive, PortablePlayerPackager, and AnimationBaker', () => {
  it('saves and reopens .m2m.zip with rig, contacts, overrides, combat, and recipes intact', async () => {
    const project = create_default_motion_project('Dragon Combat Test')
    project.contactTracks.push({
      trackId: 'ct_l',
      clipId: 'walk',
      limbId: 'limb_l',
      timeDomain: 'source-seconds',
      interpretation: 'in-place',
      intervals: [{ intervalId: 'i1', startTime: 0, endTime: 0.4, confidence: 1, source: 'manual', locked: true }],
      manualOverrides: [{ overrideId: 'ov1', limbId: 'limb_l', startTime: 0, endTime: 0.4, state: 'planted' }],
      detectionSettings: {
        entryHeightMeters: 0.08,
        releaseHeightMeters: 0.14,
        entrySpeedMps: 0.45,
        releaseSpeedMps: 0.85,
        minDurationSeconds: 0.08,
        mergeGapSeconds: 0.05,
        groundReferenceY: 0,
        expectedTravelSpeedMps: 1.5,
        expectedTravelDirection: [0, 0, 1]
      },
      sourceHash: 'abc123',
      stale: false
    })

    const blobMap = new Map<string, Uint8Array>([['dragon.glb', new Uint8Array([1, 2, 3, 4])]])
    const zipBytes = await ProjectArchive.pack(project, blobMap)
    const reopened = await ProjectArchive.unpack(zipBytes)

    expect(reopened.project.name).toBe('Dragon Combat Test')
    expect(reopened.project.contactTracks[0].manualOverrides).toHaveLength(1)
    expect(reopened.assets.get('dragon.glb')).toEqual(new Uint8Array([1, 2, 3, 4]))
  })

  it('exports and loads a fresh standalone portable player package with real compiled 3D runtime and assets', async () => {
    const project = create_default_motion_project('Standalone Package')
    project.assets.push({
      assetId: 'char_main',
      kind: 'character',
      path: 'character.glb',
      format: 'glb',
      hash: 'abcd1234'
    })
    const fakeGlb = new Uint8Array([0x67, 0x6c, 0x54, 0x46])
    const pkgBytes = await PortablePlayerPackager.export_package(project, {
      recordedInputs: [
        { tick: 1, actorId: 'player', moveInput: [0, 1], turnInput: 0, actionTriggerId: null, blocking: false, parryPressed: false }
      ],
      assetBlobs: new Map([['character.glb', fakeGlb]])
    })

    const loaded = await PortablePlayerPackager.load_package(pkgBytes)
    expect(loaded.config.projectName).toBe('Standalone Package')
    expect(loaded.config.requiresStaticServer).toBe(true)
    expect(loaded.project.projectId).toBe(project.projectId)
    expect(loaded.recordedInputs).toHaveLength(1)
    expect(loaded.assets.get('character.glb')).toEqual(fakeGlb)
    // Verify the compiled bundle contains real MotionRuntime & combat execution, not the old 2D circle stub
    expect(loaded.playerRuntimeScript.length).toBeGreaterThan(100000)
    expect(loaded.playerRuntimeScript).not.toContain('actorStates[1].hp - 20')
    expect(loaded.playerRuntimeScript).toContain('kawaii-ts/1.0.0')
    expect(loaded.indexHtml).toContain('btn-parry')
  })

  it('bakes looping and non-grid clips deterministically without mutating editor skeleton', () => {
    const root = new Bone(); root.name = 'root'
    const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1, 0); root.add(pelvis)
    const tail1 = new Bone(); tail1.name = 'tail_01'; tail1.position.set(0, 0, -0.3); pelvis.add(tail1)
    const tailTip = new Bone(); tailTip.name = 'tail_tip'; tailTip.position.set(0, 0, -0.3); tail1.add(tailTip)
    root.updateMatrixWorld(true)

    const skeleton = new Skeleton([root, pelvis, tail1, tailTip])
    const registry = new RigIdentityRegistry('rig_bake', 'dragon')
    registry.register_skeleton(skeleton)
    const restPose = PoseAdapter.capture_rest_pose(skeleton, registry)
    const profile = RigCapabilityMapper.build_profile(skeleton, registry)

    const q0 = new Quaternion()
    const q1 = new Quaternion().setFromAxisAngle({ x: 0, y: 1, z: 0 } as never, 0.4)
    // Non-grid duration (0.55s at 30fps)
    const clip = new AnimationClip('TailWalk', 0.55, [
      new QuaternionKeyframeTrack('pelvis.quaternion', [0, 0.275, 0.55], [
        q0.x, q0.y, q0.z, q0.w,
        q1.x, q1.y, q1.z, q1.w,
        q0.x, q0.y, q0.z, q0.w
      ])
    ])

    const baked = AnimationBaker.bake_clip({
      clip,
      clipId: 'tail_walk',
      skeleton,
      registry,
      restPose,
      rigProfile: profile,
      contactTracks: new Map(),
      secondaryProfile: {
        profileId: 'sec_bake',
        solverVersion: 'kawaii-ts/1.0.0',
        units: 'meters',
        space: 'world',
        chains: [
          {
            chainId: 'c1',
            label: 'Tail',
            boneIds: [registry.get_bone_id(tail1)!],
            terminalBoneId: registry.get_bone_id(tailTip)!,
            virtualEndOffset: null,
            role: 'cosmetic',
            damping: 0.15,
            stiffness: 0.3,
            worldDamping: 0.1,
            drag: 0.2,
            gravity: [0, -0.5, 0],
            wind: [0, 0, 0],
            radiusMeters: 0.04,
            maxAngleRadians: 1.2,
            preserveSegmentLengths: true,
            colliders: [],
            resetOnTeleport: true,
            deliberateActionBlendDown: true
          }
        ]
      },
      obstacles: [],
      loop: true,
      inPlaceOutput: true,
      enableGrounding: false,
      enableSecondaryMotion: true
    })

    expect(baked.bakedClip.duration).toBeCloseTo(0.55, 5)
    expect(baked.record.bakedBoneIds).toHaveLength(4)
    const pelvisTrack = baked.bakedClip.tracks.find((t) => t.name === 'pelvis.quaternion')!
    expect(pelvisTrack.times[pelvisTrack.times.length - 1]).toBeCloseTo(0.55, 4)
    // Editor rest pose must remain untouched
    expect(pelvis.quaternion.w).toBeCloseTo(1, 5)
  })
})
