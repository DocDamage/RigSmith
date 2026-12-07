import { describe, expect, it } from 'vitest'
import {
  Bone,
  BufferGeometry,
  Float32BufferAttribute,
  Skeleton,
  SkinnedMesh,
  MeshBasicMaterial,
  Vector3
} from 'three'
import { RigCapabilityMapper } from './RigCapabilityMapper.ts'
import { RigIdentityRegistry } from './RigIdentityRegistry.ts'
import { TailBuilder } from './TailBuilder.ts'

function create_character_mesh_and_skeleton (): {
  skeleton: Skeleton
  meshA: SkinnedMesh
  meshB: SkinnedMesh
  pelvis: Bone
} {
  const root = new Bone()
  root.name = 'root'
  const pelvis = new Bone()
  pelvis.name = 'pelvis'
  pelvis.position.set(0, 1.0, 0)
  root.add(pelvis)

  const thighL = new Bone()
  thighL.name = 'thigh_l'
  thighL.position.set(0.15, -0.05, 0)
  pelvis.add(thighL)

  const shinL = new Bone()
  shinL.name = 'shin_l'
  shinL.position.set(0, -0.45, 0)
  thighL.add(shinL)

  const footL = new Bone()
  footL.name = 'foot_l'
  footL.position.set(0, -0.45, 0)
  shinL.add(footL)

  const weightedTip = new Bone()
  weightedTip.name = 'horn_tip'
  weightedTip.position.set(0, 0.8, 0.1)
  pelvis.add(weightedTip)

  const allBones = [root, pelvis, thighL, shinL, footL, weightedTip]
  allBones.forEach((b) => { b.updateMatrixWorld(true) })
  const skeleton = new Skeleton(allBones)

  // Mesh A has body + tail vertices (tail extending along -Z behind pelvis)
  const positions = new Float32Array([
    0, 1.0, 0,       // v0: torso (near pelvis)
    0, 0.95, -0.35,  // v1: tail base
    0, 0.90, -0.65,  // v2: tail mid
    0, 0.85, -0.95,  // v3: tail end
    0, 1.8, 0.1      // v4: weighted horn_tip vertex
  ])
  const geoA = new BufferGeometry()
  geoA.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geoA.setAttribute('skinIndex', new Float32BufferAttribute([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    5, 0, 0, 0
  ], 4))
  geoA.setAttribute('skinWeight', new Float32BufferAttribute([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0
  ], 4))

  const meshA = new SkinnedMesh(geoA, new MeshBasicMaterial())
  meshA.name = 'BodyMesh'
  meshA.bind(new Skeleton([...allBones]))

  // Mesh B shares bones in DIFFERENT joint order to verify per-binding remapping
  const geoB = new BufferGeometry()
  geoB.setAttribute('position', new Float32BufferAttribute([0, 1.0, 0], 3))
  geoB.setAttribute('skinIndex', new Float32BufferAttribute([2, 0, 0, 0], 4))
  geoB.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0], 4))
  const meshB = new SkinnedMesh(geoB, new MeshBasicMaterial())
  meshB.name = 'ArmorMesh'
  meshB.bind(new Skeleton([footL, shinL, thighL, pelvis, root, weightedTip]))

  return { skeleton, meshA, meshB, pelvis }
}

describe('RigIdentityRegistry, TailBuilder, and RigCapabilityMapper', () => {
  it('assigns persistent IDs, remaps joint indices across bindings, and honors weighted leaf role over name', () => {
    const { skeleton, meshA, meshB } = create_character_mesh_and_skeleton()
    const registry = new RigIdentityRegistry('rig_test', 'human')
    const data = registry.register_skeleton(skeleton, [meshA, meshB])

    expect(data.skins).toHaveLength(2)
    expect(data.skins[0].jointBoneIds).not.toEqual(data.skins[1].jointBoneIds)

    // In meshA index 2 is thighL; in meshB thighL is at index 2 too, whereas pelvis is 1 vs 3
    const remappedPelvis = registry.remap_joint_index(meshA.skeleton, meshB.skeleton, 1)
    expect(remappedPelvis).toBe(3)

    // horn_tip has skinWeight = 1.0 so it must stay 'deforming' despite its name
    const tipRecord = data.bones.find((b) => b.name === 'horn_tip')
    expect(tipRecord?.role).toBe('deforming')
  })

  it('requires tail geometry, isolates body weights, and undoes/redoes tail topology cleanly', () => {
    const { skeleton, meshA, pelvis } = create_character_mesh_and_skeleton()
    const registry = new RigIdentityRegistry('rig_tail', 'dragon')
    registry.register_skeleton(skeleton, [meshA])

    const tailBuilder = new TailBuilder()
    // Reject curve where no geometry exists
    expect(() =>
      tailBuilder.create_tail(skeleton, [meshA], registry, {
        parentBone: pelvis,
        curvePoints: [new Vector3(5, 5, 5), new Vector3(5, 5, 6)],
        segmentCount: 3,
        influenceRadiusMeters: 0.25,
        includeTerminalTipBone: true
      })
    ).toThrow(/No tail geometry/i)

    const initialBoneCount = skeleton.bones.length
    const res = tailBuilder.create_tail(skeleton, [meshA], registry, {
      parentBone: pelvis,
      curvePoints: [
        new Vector3(0, 0.95, -0.35),
        new Vector3(0, 0.90, -0.65),
        new Vector3(0, 0.85, -0.95)
      ],
      segmentCount: 3,
      influenceRadiusMeters: 0.25,
      includeTerminalTipBone: true
    })

    expect(res.createdBones.map((b) => b.name)).toEqual(['tail_01', 'tail_02', 'tail_03', 'tail_tip'])
    expect(res.virtualEndOffset).toBeNull()
    expect(res.affectedVertexCount).toBe(3)
    expect(skeleton.bones).toHaveLength(initialBoneCount + 4)

    // Body vertex v0 (idx 0, at z=0) must remain 100% bound to pelvis (joint 1)
    const skinIdxAttr = meshA.geometry.getAttribute('skinIndex')
    const skinWtAttr = meshA.geometry.getAttribute('skinWeight')
    expect(skinIdxAttr.getComponent(0, 0)).toBe(1)
    expect(skinWtAttr.getComponent(0, 0)).toBeCloseTo(1, 5)

    // Undo restores exact bone count and body-only weights
    expect(tailBuilder.undo(skeleton, [meshA], registry)).toBe(true)
    expect(skeleton.bones).toHaveLength(initialBoneCount)
    expect(tailBuilder.get_chains()).toHaveLength(0)

    // Redo restores tail bones
    expect(tailBuilder.redo(skeleton, [meshA], registry)).toBe(true)
    expect(skeleton.bones).toHaveLength(initialBoneCount + 4)
    expect(tailBuilder.get_chains()).toHaveLength(1)
  })

  it('validates RigCapabilityProfile and flags missing limb requirements honestly', () => {
    const { skeleton, meshA } = create_character_mesh_and_skeleton()
    const registry = new RigIdentityRegistry('rig_cap', 'human')
    registry.register_skeleton(skeleton, [meshA])

    const profile = RigCapabilityMapper.build_profile(skeleton, registry)
    expect(profile.supportLimbs).toHaveLength(1)
    expect(profile.validation.supportedCapabilities).toContain('grounding')

    // Arbitrary single-bone rig cannot support grounding
    const singleRoot = new Bone()
    singleRoot.name = 'prop_root'
    const propSkel = new Skeleton([singleRoot])
    const propReg = new RigIdentityRegistry('rig_prop', 'custom')
    propReg.register_skeleton(propSkel)
    const propProfile = RigCapabilityMapper.build_profile(propSkel, propReg)
    expect(propProfile.validation.supportedCapabilities).not.toContain('grounding')
    expect(propProfile.validation.missingRequirements.length).toBeGreaterThan(0)
  })
})
