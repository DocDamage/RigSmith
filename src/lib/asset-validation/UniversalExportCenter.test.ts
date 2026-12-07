import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  BufferGeometry,
  Float32BufferAttribute,
  MeshBasicMaterial,
  QuaternionKeyframeTrack,
  Skeleton,
  SkinnedMesh
} from 'three'
import { create_default_motion_project } from '../project/ProjectSchema.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { UniversalExportCenter } from './UniversalExportCenter.ts'

describe('Priority 10: Universal Export & Validation Center', () => {
  it('validates bone mappings, skin weights, attachments, and separates portable baked motion from runtime behavior per preset', () => {
    const root = new Bone(); root.name = 'root'
    const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1, 0); root.add(pelvis)
    const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, 0, 0); pelvis.add(thighL)
    const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45, 0); thighL.add(shinL)
    const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45, 0); shinL.add(footL)
    root.updateMatrixWorld(true)

    const skeleton = new Skeleton([root, pelvis, thighL, shinL, footL])
    const geo = new BufferGeometry()
    geo.setAttribute('position', new Float32BufferAttribute([0, 1, 0], 3))
    geo.setAttribute('skinIndex', new Float32BufferAttribute([1, 0, 0, 0], 4))
    geo.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0], 4))
    const mesh = new SkinnedMesh(geo, new MeshBasicMaterial())
    mesh.bind(new Skeleton([...skeleton.bones]))

    const registry = new RigIdentityRegistry('rig_exp', 'human')
    const rigData = registry.register_skeleton(skeleton, [mesh])
    const profile = RigCapabilityMapper.build_profile(skeleton, registry)

    const project = create_default_motion_project('Export Test')
    project.rigs = [rigData]
    project.rigProfiles = [profile]

    const clip = new AnimationClip('walk', 1.0, [
      new QuaternionKeyframeTrack('pelvis.quaternion', [0, 1], [0, 0, 0, 1, 0, 0, 0, 1])
    ])

    const glbReport = UniversalExportCenter.inspect_for_export({
      preset: 'glb-standard',
      project,
      skinnedMeshes: [mesh],
      skeleton,
      registry,
      clips: [clip],
      profile
    })
    expect(glbReport.readyToExport).toBe(true)
    expect(glbReport.boundary.portableBakedAnimation.included).toBe(true)
    expect(glbReport.boundary.runtimeBehaviorData.included).toBe(false)
    expect(glbReport.boundary.portableBakedAnimation.limitations.length).toBeGreaterThan(0)

    const playerReport = UniversalExportCenter.inspect_for_export({
      preset: 'standalone-player',
      project,
      skinnedMeshes: [mesh],
      skeleton,
      registry,
      clips: [clip],
      profile
    })
    expect(playerReport.readyToExport).toBe(true)
    expect(playerReport.boundary.runtimeBehaviorData.included).toBe(true)
    expect(playerReport.checklist.every((c) => c.passed)).toBe(true)
  })
})
