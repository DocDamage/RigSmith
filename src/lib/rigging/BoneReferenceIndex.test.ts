import { describe, expect, it } from 'vitest'
import { verify_package_references } from '../asset-validation/PackageReferenceValidator.ts'
import { type MotionProject } from '../project/ProjectSchema.ts'
import {
  collect_bone_references, count_bone_dependents, describe_bone_dependencies, find_dangling_bone_references,
  group_bone_dependencies, summarize_bone_dependencies
} from './BoneReferenceIndex.ts'
import { build_bone_reference_project } from './BoneReferenceIndex.fixture.ts'

/** Gives one saved joint a fresh identity in the rig data only, as keeping it "as a new joint" does. */
function reissue_identity (project: MotionProject, oldId: string, newId: string): void {
  const rig = project.rigs[0]
  for (const bone of rig.bones) {
    if (bone.boneId === oldId) bone.boneId = newId
    if (bone.parentBoneId === oldId) bone.parentBoneId = newId
  }
  rig.exportNameMap[newId] = rig.exportNameMap[oldId]
  delete rig.exportNameMap[oldId]
  for (const skin of rig.skins) skin.jointBoneIds = skin.jointBoneIds.map((id) => id === oldId ? newId : id)
}

const issueKeys = (project: MotionProject): string[] =>
  verify_package_references({ project, glbs: new Map(), standalone: false, recordedInputs: [] })
    .filter((issue) => issue.code.endsWith('BONE_REF'))
    .map((issue) => `${issue.code}|${issue.target}`).sort()

describe('BoneReferenceIndex', () => {
  it('indexes every persistent bone-reference kind against the owning rig', () => {
    const { project, rigId } = build_bone_reference_project()
    const refs = collect_bone_references(project)

    expect(new Set(refs.map((ref) => ref.category))).toEqual(new Set([
      'animation', 'skin', 'attachment', 'collider', 'secondary-motion', 'locomotion', 'structure'
    ]))
    expect(refs.every((ref) => ref.rigId === rigId)).toBe(true)
    const owners = new Set(refs.map((ref) => ref.ownerId))
    for (const owner of [
      'anc_wing', 'chain_wing', 'wing_right', 'layer_tweak', 'bake_walk', 'hb_body',
      project.rigs[0].skins[0].skinId, project.anatomyReports![0].reportId, project.rigProfiles[0].profileId,
      ...project.rigProfiles[0].supportLimbs.map((limb) => limb.limbId)
    ]) expect(owners).toContain(owner)
    expect(find_dangling_bone_references(project, rigId)).toEqual([])
    expect(issueKeys(project)).toEqual([])
  })

  it('reports every dependent of each saved joint once that identity disappears, exactly as the export check does', () => {
    const { project: original, rigId } = build_bone_reference_project()
    for (const bone of original.rigs[0].bones) {
      const project = structuredClone(original)
      // Skin bindings are rebuilt from the live meshes on registration, so they follow the joint.
      const dependents = collect_bone_references(project)
        .filter((ref) => ref.boneId === bone.boneId && ref.bookkeeping !== true && ref.category !== 'skin')
      reissue_identity(project, bone.boneId, `${bone.boneId}_new`)

      const dangling = find_dangling_bone_references(project, rigId)
      expect(dangling.map((ref) => `${ref.ownerId}|${ref.label}`).sort(), bone.name)
        .toEqual(dependents.map((ref) => `${ref.ownerId}|${ref.label}`).sort())
      expect(dangling.map((ref) => `${ref.code}|${ref.ownerId}`).sort(), bone.name).toEqual(issueKeys(project))
    }
  })

  it('lists what depends on a joint by category, including clips that animate it by name', () => {
    const { project, rigId, registry, skeleton } = build_bone_reference_project()
    const id = (name: string): string => registry.get_bone_id(skeleton.getBoneByName(name)!)!
    const clips = [
      { name: 'Flap', targets: new Set(['wing_r', 'wing_r_tip']) },
      { name: 'Walk', targets: new Set(['thigh_l', 'shin_l']) }
    ]
    const deps = describe_bone_dependencies(project, rigId, [id('wing_r'), id('shin_l'), id('wing_r_tip'), 'bone_unknown'], clips)

    const wing = deps.get(id('wing_r'))!
    expect(wing.animations).toEqual(['Flap'])
    expect(Object.fromEntries(group_bone_dependencies(wing).map((group) => [group.category, group.items]))).toMatchObject({
      attachment: ['Attachment "Wing socket"'],
      'secondary-motion': ['Secondary chain "Wing chain"', 'Wing "wing_right" (right)'],
      animation: ['Clip "Flap"']
    })
    expect(summarize_bone_dependencies(wing)).toContain('Attachments: 1')
    expect(summarize_bone_dependencies(wing)).toContain('Animations: 1')
    expect(group_bone_dependencies(deps.get(id('shin_l'))!).find((group) => group.category === 'animation')?.items)
      .toEqual(['Animation layer "Leg tweak"', 'Clip "Walk"'])
    // A limb that names the joint in both its chain and its joint limits counts once.
    const tipDependents = count_bone_dependents(deps.get(id('wing_r_tip')))
    expect(tipDependents).toBe(group_bone_dependencies(deps.get(id('wing_r_tip'))!).reduce((sum, group) => sum + group.items.length, 0))
    expect(summarize_bone_dependencies(deps.get('bone_unknown')!)).toBe('nothing depends on it')
    expect(count_bone_dependents(undefined)).toBe(0)
  })
})
