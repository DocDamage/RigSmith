import { describe, expect, it } from 'vitest'
import { Document, WebIO } from '@gltf-transform/core'
import {
  AnimationClip,
  Bone,
  BoxGeometry,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  SkinnedMesh,
  VectorKeyframeTrack
} from 'three'
import { ColliderFitter } from '../asset-analysis/ColliderFitter.ts'
import { ContactAnalyzer } from '../asset-analysis/ContactAnalyzer.ts'
import { AssetValidator } from '../asset-validation/AssetValidator.ts'
import { GltfOptimizer } from '../asset-validation/GltfOptimizer.ts'
import { AutomationEngine, create_default_automation_recipe } from './AutomationEngine.ts'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { create_default_motion_project } from '../project/ProjectSchema.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

function create_automation_fixture (): {
  skeleton: Skeleton
  skinnedMesh: SkinnedMesh
  registry: RigIdentityRegistry
  clips: Map<string, AnimationClip>
} {
  const root = new Bone(); root.name = 'root'
  const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1, 0); root.add(pelvis)
  const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, 0, 0); pelvis.add(thighL)
  const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45, 0); thighL.add(shinL)
  const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45, 0); shinL.add(footL)
  const handR = new Bone(); handR.name = 'hand_r'; handR.position.set(-0.3, 0.2, 0.2); pelvis.add(handR)
  root.updateMatrixWorld(true)

  const bones = [root, pelvis, thighL, shinL, footL, handR]
  const skeleton = new Skeleton(bones)

  const geo = new BufferGeometry()
  geo.setAttribute('position', new Float32BufferAttribute([
    0, 1.0, 0,
    0, 1.3, 0,
    0.15, 0.5, 0,
    -0.3, 1.2, 0.2
  ], 3))
  geo.setAttribute('skinIndex', new Float32BufferAttribute([
    1, 0, 0, 0,
    1, 0, 0, 0,
    2, 0, 0, 0,
    5, 0, 0, 0
  ], 4))
  geo.setAttribute('skinWeight', new Float32BufferAttribute([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0
  ], 4))
  const skinnedMesh = new SkinnedMesh(geo, new MeshBasicMaterial())
  skinnedMesh.name = 'Hero'
  skinnedMesh.bind(skeleton)

  const registry = new RigIdentityRegistry('rig_auto', 'human')
  registry.register_skeleton(skeleton, [skinnedMesh])

  const clips = new Map<string, AnimationClip>()
  for (let i = 0; i < 10; i++) {
    clips.set(`clip_${i}`, new AnimationClip(`Walk_${i}`, 0.8, [
      new QuaternionKeyframeTrack('thigh_l.quaternion', [0, 0.4, 0.8], [
        0, 0, 0, 1,
        0.2, 0, 0, 0.98,
        0, 0, 0, 1
      ])
    ]))
  }

  return { skeleton, skinnedMesh, registry, clips }
}

describe('Automation A1-A4: Recipes/Batch, ContactAnalyzer, ColliderFitter, and AssetValidator/GltfOptimizer', () => {
  it('A1: runs recipe preview/apply/undo, rejects stale skeleton proposals, batches 10+ clips, and keeps original untouched on cancellation', async () => {
    const { skeleton, skinnedMesh, registry, clips } = create_automation_fixture()
    const project = create_default_motion_project('Automation Test')
    const engine = new AutomationEngine()
    const recipe = create_default_automation_recipe('Batch 10 Clips')
    const context = {
      project,
      skeleton,
      skinnedMeshes: [skinnedMesh],
      registry,
      restPose: PoseAdapter.capture_rest_pose(skeleton, registry),
      clips
    }

    const proposal = engine.preview(context, recipe)
    expect(proposal.contactAnalyses).toHaveLength(10)

    // Deterministic apply + undo
    const applied1 = engine.apply(context, proposal)
    expect(applied1.project.contactTracks.length).toBeGreaterThan(0)
    const applied2 = engine.apply({ ...context, project: applied1.project }, proposal)
    expect(applied2.project.contactTracks.length).toBe(applied1.project.contactTracks.length)
    expect(engine.undo_last_apply()).not.toBeNull()

    // Batch 10 clips
    const batchRes = await engine.batch({
      context,
      recipe,
      itemClipIds: Array.from(clips.keys()),
      maxConcurrency: 2
    })
    expect(batchRes.report.successCount).toBe(10)
    expect(batchRes.report.failureCount).toBe(0)

    // Cancelled batch leaves original project untouched
    const ac = new AbortController()
    ac.abort()
    const cancelledRes = await engine.batch({
      context,
      recipe,
      itemClipIds: Array.from(clips.keys()),
      signal: ac.signal
    })
    expect(cancelledRes.report.cancelled).toBe(true)
    expect(cancelledRes.updatedProject.contactTracks).toHaveLength(0)

    // Stale skeleton proposal must be rejected
    skeleton.bones[1].position.y += 0.5
    expect(() => engine.apply(context, proposal)).toThrow(/Stale automation proposal/i)
  })

  it('A2 & A3: analyzes contacts, fits separated hurtboxes/colliders, and prepares weapon trace + speed-peak windows', () => {
    const { skeleton, skinnedMesh, registry, clips } = create_automation_fixture()
    const restPose = PoseAdapter.capture_rest_pose(skeleton, registry)
    const engine = new AutomationEngine()
    const profile = engine.preview({
      project: create_default_motion_project(),
      skeleton,
      skinnedMeshes: [skinnedMesh],
      registry,
      restPose,
      clips
    }, create_default_automation_recipe()).rigProfile!

    const analysis = ContactAnalyzer.analyze_clip({
      clip: clips.get('clip_0')!,
      clipId: 'clip_0',
      skeleton,
      registry,
      restPose,
      profile
    })
    expect(analysis.tracks.length).toBe(profile.supportLimbs.length)

    const fitted = ColliderFitter.propose_colliders_and_hurtboxes({
      meshes: [skinnedMesh],
      skeleton,
      registry
    })
    expect(fitted.hurtboxes.length).toBeGreaterThan(0)
    expect(fitted.secondaryColliders.length).toBeGreaterThan(0)
    expect(fitted.anatomicalTraces.length).toBeGreaterThan(0)

    // Prepare Weapon with fast hand swing clip
    const qA = new Quaternion().setFromAxisAngle({ x: 0, y: 1, z: 0 } as never, -1.2)
    const qB = new Quaternion().setFromAxisAngle({ x: 0, y: 1, z: 0 } as never, 1.2)
    const swing = new AnimationClip('Swing', 0.4, [
      new QuaternionKeyframeTrack('pelvis.quaternion', [0, 0.2, 0.4], [
        qA.x, qA.y, qA.z, qA.w,
        qB.x, qB.y, qB.z, qB.w,
        qB.x, qB.y, qB.z, qB.w
      ])
    ])
    const weaponGroup = new Group()
    const bladeMesh = new Mesh(new BoxGeometry(0.06, 0.95, 0.04), new MeshBasicMaterial())
    const guardMesh = new Mesh(new BoxGeometry(0.24, 0.05, 0.05), new MeshBasicMaterial())
    guardMesh.position.set(0, -0.35, 0)
    weaponGroup.add(bladeMesh, guardMesh)

    const hand = skeleton.bones.find((b) => b.name === 'hand_r')!
    const prep = ColliderFitter.prepare_weapon({
      weaponMesh: weaponGroup,
      weaponId: 'longsword',
      weaponClass: 'sword',
      parentBoneId: registry.get_bone_id(hand)!,
      parentBoneName: 'hand_r',
      sampleClip: swing,
      skeleton,
      registry,
      restPose,
      radiusOverride: 0.11
    })
    expect(prep.principalAxisLocal).toEqual([0, 1, 0])
    expect(prep.traceDefinition.radiusMeters).toBe(0.11)
    expect(prep.traceDefinition.spatialSamples).toBeGreaterThanOrEqual(4)
    expect(prep.suggestedAttackWindows.length).toBeGreaterThan(0)
  })

  it('runs async worker-backed contact analysis and collider fitting with cancellation support', async () => {
    const { skeleton, skinnedMesh, registry, clips } = create_automation_fixture()
    const project = create_default_motion_project('Worker Test')
    const engine = new AutomationEngine()
    const recipe = create_default_automation_recipe('Worker Recipe')
    const context = {
      project,
      skeleton,
      skinnedMeshes: [skinnedMesh],
      registry,
      restPose: PoseAdapter.capture_rest_pose(skeleton, registry),
      clips
    }

    const proposal = await engine.preview_async(context, recipe, undefined, true)
    expect(proposal.contactAnalyses).toHaveLength(10)
    expect(proposal.colliderProposals?.hurtboxes.length).toBeGreaterThan(0)

    const ac = new AbortController()
    ac.abort()
    await expect(engine.preview_async(context, recipe, ac.signal, true)).rejects.toThrow(/cancelled/i)
  })

  it('A4: flags bad preflight fixtures and optimizes + validates GLB via gltf-transform and Khronos gltf-validator', async () => {
    const { skeleton, skinnedMesh, registry } = create_automation_fixture()
    // Bad clip: non-increasing keyframe times + NaN value
    const badClip = new AnimationClip('BadClip', 1.0, [
      new VectorKeyframeTrack('pelvis.position', [0, 0.5, 0.5], [0, 1, 0, 0, NaN, 0, 0, 1, 0])
    ])
    const report = AssetValidator.run_preflight_check({
      skinnedMeshes: [skinnedMesh],
      skeleton,
      registry,
      clips: [badClip]
    })
    expect(report.passed).toBe(false)
    expect(report.issues.some((i) => i.code === 'NON_INCREASING_KEY_TIMES')).toBe(true)
    expect(report.issues.some((i) => i.code === 'NAN_KEYFRAME_VALUE')).toBe(true)

    // Build a minimal valid GLB with protected tail_tip, weapon_socket, and custom extras
    const doc = new Document()
    const buffer = doc.createBuffer()
    const scene = doc.createScene('Scene')
    const rootNode = doc.createNode('root')
    const tailTip = doc.createNode('tail_tip')
    const weaponSocket = doc.createNode('weapon_socket')
    rootNode.addChild(tailTip).addChild(weaponSocket)
    scene.addChild(rootNode)

    const posAcc = doc.createAccessor()
      .setType('VEC3')
      .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]))
      .setBuffer(buffer)
    const prim = doc.createPrimitive().setAttribute('POSITION', posAcc)
    const mesh = doc.createMesh('Triangle').addPrimitive(prim)
    rootNode.setMesh(mesh)

    doc.getRoot().setDefaultScene(scene)
    doc.getRoot().setExtras({ mesh2motion: { schemaVersion: 1 } })

    const io = new WebIO()
    const rawGlb = await io.writeBinary(doc)
    const opt = await GltfOptimizer.optimize_and_verify(rawGlb, {
      enableDeduplication: true,
      enableSafePruning: true,
      enableAnimationResample: false,
      protectedNodeNames: ['tail_tip', 'weapon_socket'],
      expectedCustomMetadataKey: 'mesh2motion'
    })

    expect(opt.report.passed).toBe(true)
    expect(opt.report.khronosValidation.passed).toBe(true)
    expect(opt.report.preservedProtectedNodes).toEqual(['tail_tip', 'weapon_socket'])
    expect(opt.report.preservedMetadata).toBe(true)
  })
})
