import { describe, expect, it } from 'vitest'
import {
  Bone,
  BufferGeometry,
  Float32BufferAttribute,
  MeshBasicMaterial,
  Skeleton,
  SkinnedMesh,
  Vector3
} from 'three'
import { BoneChainEditor } from './BoneChainEditor.ts'
import { CharacterAnatomyAnalyzer } from './CharacterAnatomyAnalyzer.ts'
import { RigCapabilityMapper } from './RigCapabilityMapper.ts'
import { RigIdentityRegistry } from './RigIdentityRegistry.ts'

function create_opaque_dragon_skeleton (): { skeleton: Skeleton, mesh: SkinnedMesh, bonesByTag: Record<string, Bone> } {
  const b = (name: string, parent: Bone | null, x: number, y: number, z: number): Bone => {
    const bone = new Bone()
    bone.name = name
    bone.position.set(x, y, z)
    if (parent !== null) parent.add(bone)
    return bone
  }

  // Intentionally opaque/non-standard bone names (`j_00`..`j_30`)
  const j00 = b('j_00', null, 0, 0, 0)
  const j01 = b('j_01', j00, 0, 1.1, 0) // pelvis/body hub

  // 4 support legs (2 rear, 2 front)
  const rl0 = b('j_rl0', j01, 0.35, -0.05, -0.3)
  const rl1 = b('j_rl1', rl0, 0, -0.5, 0.1)
  const rl2 = b('j_rl2', rl1, 0, -0.55, -0.05)

  const rr0 = b('j_rr0', j01, -0.35, -0.05, -0.3)
  const rr1 = b('j_rr1', rr0, 0, -0.5, 0.1)
  const rr2 = b('j_rr2', rr1, 0, -0.55, -0.05)

  const fl0 = b('j_fl0', j01, 0.35, -0.05, 0.55)
  const fl1 = b('j_fl1', fl0, 0, -0.5, -0.08)
  const fl2 = b('j_fl2', fl1, 0, -0.55, 0.05)

  const fr0 = b('j_fr0', j01, -0.35, -0.05, 0.55)
  const fr1 = b('j_fr1', fr0, 0, -0.5, -0.08)
  const fr2 = b('j_fr2', fr1, 0, -0.55, 0.05)

  // Caudal tail extending along -Z
  const t0 = b('j_t0', j01, 0, 0.05, -0.5)
  const t1 = b('j_t1', t0, 0, -0.05, -0.6)
  const t2 = b('j_t2', t1, 0, -0.05, -0.6)

  // Upper chest hub -> neck/head + 2 dorsal wings with 3 membrane digits each
  const sp0 = b('j_sp0', j01, 0, 0.28, 0.45)
  const nk0 = b('j_nk0', sp0, 0, 0.35, 0.35)
  const hd0 = b('j_hd0', nk0, 0, 0.2, 0.25)

  const wl0 = b('j_wl0', sp0, 0.4, 0.35, -0.05)
  const wl1 = b('j_wl1', wl0, 0.9, 0.2, -0.15)
  const wld0 = b('j_wld0', wl1, 0.7, 0.1, -0.25)
  const wld1 = b('j_wld1', wl1, 0.65, -0.15, -0.35)
  const wld2 = b('j_wld2', wl1, 0.45, -0.3, -0.45)

  const wr0 = b('j_wr0', sp0, -0.4, 0.35, -0.05)
  const wr1 = b('j_wr1', wr0, -0.9, 0.2, -0.15)
  const wrd0 = b('j_wrd0', wr1, -0.7, 0.1, -0.25)
  const wrd1 = b('j_wrd1', wr1, -0.65, -0.15, -0.35)
  const wrd2 = b('j_wrd2', wr1, -0.45, -0.3, -0.45)

  const allBones = [
    j00, j01,
    rl0, rl1, rl2,
    rr0, rr1, rr2,
    fl0, fl1, fl2,
    fr0, fr1, fr2,
    t0, t1, t2,
    sp0, nk0, hd0,
    wl0, wl1, wld0, wld1, wld2,
    wr0, wr1, wrd0, wrd1, wrd2
  ]
  allBones.forEach((bn) => { bn.updateMatrixWorld(true) })
  const skeleton = new Skeleton(allBones)

  const geo = new BufferGeometry()
  const positions = new Float32Array(allBones.length * 3)
  const skinIdx = new Float32Array(allBones.length * 4)
  const skinWt = new Float32Array(allBones.length * 4)
  allBones.forEach((bn, idx) => {
    const wp = bn.getWorldPosition(new Vector3())
    positions[idx * 3] = wp.x
    positions[idx * 3 + 1] = wp.y
    positions[idx * 3 + 2] = wp.z
    skinIdx[idx * 4] = idx
    skinWt[idx * 4] = 1
  })
  geo.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geo.setAttribute('skinIndex', new Float32BufferAttribute(skinIdx, 4))
  geo.setAttribute('skinWeight', new Float32BufferAttribute(skinWt, 4))
  const mesh = new SkinnedMesh(geo, new MeshBasicMaterial())
  mesh.bind(new Skeleton([...allBones]))

  return {
    skeleton,
    mesh,
    bonesByTag: { root: j00, pelvis: j01, rearLeft: rl0, tailRoot: t0, leftWing: wl0 }
  }
}

describe('Priority 1: Universal Rig Intelligence & Bone Chain Editor', () => {
  it('detects 4 support limbs, 2 dorsal wings with digits, and tail on an opaquely named dragon skeleton', () => {
    const { skeleton, mesh } = create_opaque_dragon_skeleton()
    const registry = new RigIdentityRegistry('rig_dragon', 'custom')
    registry.register_skeleton(skeleton, [mesh])

    const report = CharacterAnatomyAnalyzer.analyze(skeleton, registry, [mesh])

    expect(report.archetype).toBe('dragon')
    expect(report.proposedProfile.supportLimbs.length).toBe(4)
    expect(report.proposedWings.length).toBe(2)
    expect(report.proposedSecondaryChains.length).toBe(1)
    expect(report.proposedProfile.validation.supportedCapabilities).toContain('grounding')
    expect(report.overallConfidence).toBeGreaterThan(0.6)

    // Verify RigCapabilityMapper integrates the analyzer automatically when names are opaque
    const autoProfile = RigCapabilityMapper.build_profile(skeleton, registry, { skinnedMeshes: [mesh] })
    expect(autoProfile.supportLimbs.length).toBe(4)
  })

  it('splits, merges, extends, mirrors, reparents bone chains and supports full undo/redo', () => {
    const { skeleton, mesh, bonesByTag } = create_opaque_dragon_skeleton()
    const registry = new RigIdentityRegistry('rig_edit', 'custom')
    registry.register_skeleton(skeleton, [mesh])

    const initialCount = skeleton.bones.length
    const editor = new BoneChainEditor()

    // 1. Split rear-left thigh bone
    const midBone = editor.split_bone(skeleton, [mesh], registry, bonesByTag.rearLeft, 0.5, 'j_rl_mid')
    expect(skeleton.bones.length).toBe(initialCount + 1)
    expect(bonesByTag.rearLeft.children).toContain(midBone)

    // 2. Extend tail tip
    const tailTip = bonesByTag.tailRoot.children[0].children[0] as Bone
    const ext = editor.extend_chain(skeleton, [mesh], registry, tailTip, [0, 0, -0.4], 'j_t_ext')
    expect(skeleton.bones.length).toBe(initialCount + 2)
    expect(tailTip.children).toContain(ext)

    // 3. Mirror extended tail branch
    const mirrored = editor.mirror_chain(skeleton, [mesh], registry, ext, 'x')
    expect(mirrored.length).toBe(1)
    expect(skeleton.bones.length).toBe(initialCount + 3)

    // 4. Reparent mirrored bone onto pelvis preserving world position
    const worldBefore = mirrored[0].getWorldPosition(new Vector3())
    editor.reparent_chain(skeleton, [mesh], registry, mirrored[0], bonesByTag.pelvis)
    const worldAfter = mirrored[0].getWorldPosition(new Vector3())
    expect(worldBefore.distanceTo(worldAfter)).toBeLessThan(1e-4)
    expect(mirrored[0].parent).toBe(bonesByTag.pelvis)

    // 5. Merge midBone back into rearLeft
    editor.merge_bones(skeleton, [mesh], registry, midBone)
    expect(skeleton.bones).not.toContain(midBone)

    // 6. Undo all 5 steps back to pristine initial count
    while (editor.can_undo()) {
      editor.undo(skeleton, [mesh], registry)
    }
    expect(skeleton.bones.length).toBe(initialCount)
    expect(editor.can_redo()).toBe(true)

    // 7. Redo 1 step
    editor.redo(skeleton, [mesh], registry)
    expect(skeleton.bones.length).toBe(initialCount + 1)
  })
})
