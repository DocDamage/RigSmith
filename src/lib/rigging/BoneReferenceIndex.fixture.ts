import { Bone, BufferGeometry, Float32BufferAttribute, MeshBasicMaterial, Skeleton, SkinnedMesh } from 'three'
import { create_default_motion_project, type MotionProject } from '../project/ProjectSchema.ts'
import { CharacterAnatomyAnalyzer } from './CharacterAnatomyAnalyzer.ts'
import { RigCapabilityMapper } from './RigCapabilityMapper.ts'
import { RigIdentityRegistry } from './RigIdentityRegistry.ts'

export interface BoneReferenceFixture {
  project: MotionProject
  rigId: string
  skeleton: Skeleton
  mesh: SkinnedMesh
  registry: RigIdentityRegistry
}

/** Test fixture: one rig whose project records cover every persistent bone-reference kind. */
export function build_bone_reference_project (): BoneReferenceFixture {
  const named = (name: string, x: number, y: number, z: number, parent?: Bone): Bone => {
    const bone = new Bone()
    bone.name = name
    bone.position.set(x, y, z)
    parent?.add(bone)
    return bone
  }
  const root = named('root', 0, 0, 0)
  const pelvis = named('pelvis', 0, 1, 0, root)
  const thigh = named('thigh_l', 0.15, 0, 0, pelvis)
  const shin = named('shin_l', 0, -0.45, 0, thigh)
  const foot = named('foot_l', 0, -0.45, 0, shin)
  const wing = named('wing_r', -0.3, 0.3, 0, pelvis)
  const tip = named('wing_r_tip', -0.6, 0, 0, wing)
  root.updateMatrixWorld(true)
  const skeleton = new Skeleton([root, pelvis, thigh, shin, foot, wing, tip])
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute([0, 1, 0, 0.15, 0.5, 0, -0.5, 1.3, 0], 3))
  geometry.setAttribute('skinIndex', new Float32BufferAttribute([1, 0, 0, 0, 3, 0, 0, 0, 5, 0, 0, 0], 4))
  geometry.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4))
  const mesh = new SkinnedMesh(geometry, new MeshBasicMaterial())
  mesh.name = 'Body'
  mesh.bind(skeleton)

  const rigId = 'rig_fixture'
  const registry = new RigIdentityRegistry(rigId)
  const project = create_default_motion_project('Bone references')
  project.rigs.push(registry.register_skeleton(skeleton, [mesh]))
  project.rigProfiles.push(RigCapabilityMapper.build_profile(skeleton, registry))
  project.anatomyReports = [CharacterAnatomyAnalyzer.analyze(skeleton, registry, [mesh])]
  const id = (bone: Bone): string => registry.get_bone_id(bone)!
  const transform = { position: [0, 0, 0] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number], scale: [1, 1, 1] as [number, number, number] }

  project.clips = [{ clipId: 'clip_walk', rigId, name: 'Walk', duration: 1, fps: 30, loop: true, rootMotion: false, sourceHash: '' }]
  project.attachments = [{
    rigId, anchorId: 'anc_wing', label: 'Wing socket', parentAssetId: null, parentBoneId: id(wing), localTransform: transform,
    semanticRole: 'custom', exportBoneName: 'wing_r', space: 'bone-local', units: 'meters'
  }]
  project.secondaryMotionProfiles = [{
    rigId, profileId: 'sec_fixture', solverVersion: '1', units: 'meters', space: 'world',
    chains: [{
      chainId: 'chain_wing', label: 'Wing chain', boneIds: [id(wing)], terminalBoneId: id(tip), virtualEndOffset: null,
      role: 'cosmetic', damping: 0.1, stiffness: 0.3, worldDamping: 0.1, drag: 0.1, gravity: [0, -1, 0], wind: [0, 0, 0],
      radiusMeters: 0.05, maxAngleRadians: 1, preserveSegmentLengths: true, resetOnTeleport: true, deliberateActionBlendDown: true,
      colliders: [{ colliderId: 'col_pelvis', boneId: id(pelvis), shape: 'sphere', radius: 0.2, localOffset: [0, 0, 0] }]
    }]
  }]
  project.wingProfiles = [{
    rigId, wingId: 'wing_right', side: 'right', shoulderBoneId: id(wing), elbowBoneId: null, wristBoneId: id(tip), digitBoneIds: [],
    wingSpanMeters: 1, flapFrequencyHz: 1, strokeAmplitudeRad: 0.4, upstrokeFoldRatio: 0.5, fingerSpreadAmount: 0,
    membraneTension: 0.5, tipFollowThroughLag: 0, bodyBobMeters: 0, flightMode: 'flap'
  }]
  project.animationStacks = [{
    rigId, stackId: 'stack_walk', targetClipId: 'clip_walk',
    layers: [{
      layerId: 'layer_tweak', label: 'Leg tweak', kind: 'keyframe-edit', enabled: true, weight: 1, blendMode: 'additive',
      sourceClipId: null, trimStart: 0, trimEnd: null, offsetSeconds: 0, timeScale: 1, loopMode: 'repeat',
      boneMask: { mode: 'include', boneIds: [id(thigh)] },
      keyframes: [{ keyId: 'k1', boneId: id(shin), property: 'quaternion', time: 0, value: [0, 0, 0, 1], interpolation: 'linear' }]
    }]
  }]
  project.bakes = [{
    rigId, bakeId: 'bake_walk', clipId: 'clip_walk', inputHash: '', runtimeVersion: '1', sampleIntervalSeconds: 1 / 30,
    bakedBoneIds: [id(foot)], groundAssumption: 'flat-floor', inPlaceOutput: true, endpointErrorMax: 0
  } as MotionProject['bakes'][number]]
  project.combatProfiles = [{
    profileId: 'cp_fixture', rigId, defaultActionId: '', actions: [], traces: [], maxHealth: 100, maxStamina: 100,
    staminaRegenPerSecond: 10, simultaneousTradePolicy: 'allow-trade',
    hurtboxes: [{
      hurtboxId: 'hb_body', label: 'Body', ownerId: rigId, boneId: id(pelvis), shape: 'sphere', localOffset: [0, 0, 0],
      radiusMeters: 0.3, hitGroup: 'body', damageMultiplier: 1, defenseRouting: 'standard'
    }]
  }]
  return { project, rigId, skeleton, mesh, registry }
}
