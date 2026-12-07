import { type MotionProject } from '../project/ProjectSchema.ts'
import {
  attachment_rig_id, clip_rig_id, resolve_rig_owner, secondary_rig_id
} from '../project/ProjectRigReferences.ts'

/**
 * Single source of truth for every persistent bone-ID reference in a project. The package
 * validator checks these, the bone-identity review shows what depends on a disputed joint,
 * and reconciliation re-verifies them, so all three always agree on what "depends on" means.
 */

export type BoneReferenceCategory =
  'animation' | 'skin' | 'attachment' | 'collider' | 'secondary-motion' | 'locomotion' | 'structure'

export interface BoneReference {
  /** Owning rig, resolved the same way the validator resolves it; undefined when ambiguous. */
  rigId: string | undefined
  boneId: string
  category: BoneReferenceCategory
  /** ID of the record holding the reference; used as the validator issue target. */
  ownerId: string
  label: string
  /** Validator issue code when the reference does not resolve. */
  code: string
  /** The rig's own hierarchy/export-name entries, rather than a record that depends on the joint. */
  bookkeeping?: true
}

export const BONE_REFERENCE_CATEGORY_LABELS: Record<BoneReferenceCategory, string> = {
  animation: 'Animations',
  skin: 'Skin bindings',
  attachment: 'Attachments',
  collider: 'Colliders & hurtboxes',
  'secondary-motion': 'Wings & secondary chains',
  locomotion: 'Limbs',
  structure: 'Rig profile & analysis'
}

export function collect_bone_references (project: MotionProject): BoneReference[] {
  const refs: BoneReference[] = []
  const add = (rigId: string | undefined, boneId: string | null | undefined, category: BoneReferenceCategory,
    ownerId: string, label: string, code = 'UNRESOLVED_BONE_REF'): void => {
    if (boneId !== null && boneId !== undefined) refs.push({ rigId, boneId, category, ownerId, label, code })
  }
  const clipOwner = (clipId: string, explicit?: string): string | undefined => resolve_rig_owner(project, explicit,
    project.clips.filter((clip) => clip.clipId === clipId).flatMap((clip) => clip_rig_id(project, clip) ?? []))

  for (const rig of project.rigs) {
    const start = refs.length
    for (const bone of rig.bones) add(rig.rigId, bone.parentBoneId, 'structure', bone.boneId, `Child joint "${bone.name}"`)
    for (const id of Object.keys(rig.exportNameMap)) add(rig.rigId, id, 'structure', rig.rigId, 'Export name map')
    for (const ref of refs.slice(start)) ref.bookkeeping = true
    for (const skin of rig.skins) {
      for (const id of skin.jointBoneIds) add(rig.rigId, id, 'skin', skin.skinId, `Skin "${skin.meshName || skin.skinId}"`)
    }
  }
  for (const anchor of project.attachments) {
    add(attachment_rig_id(project, anchor), anchor.parentBoneId, 'attachment', anchor.anchorId,
      `Attachment "${anchor.label}"`, 'UNRESOLVED_ATTACHMENT_BONE_REF')
  }
  for (const profile of project.secondaryMotionProfiles) {
    const rigId = secondary_rig_id(project, profile)
    for (const chain of profile.chains) {
      for (const id of chain.boneIds) add(rigId, id, 'secondary-motion', chain.chainId, `Secondary chain "${chain.label}"`)
      for (const collider of chain.colliders) {
        add(rigId, collider.boneId, 'collider', chain.chainId, `Collider "${collider.colliderId}" on "${chain.label}"`)
      }
      add(rigId, chain.terminalBoneId, 'secondary-motion', chain.chainId, `Secondary chain "${chain.label}" tip`)
    }
  }
  for (const wing of project.wingProfiles ?? []) {
    const rigId = resolve_rig_owner(project, wing.rigId)
    for (const id of [wing.shoulderBoneId, wing.elbowBoneId, wing.wristBoneId, ...wing.digitBoneIds.flat()]) {
      add(rigId, id, 'secondary-motion', wing.wingId, `Wing "${wing.wingId}" (${wing.side})`)
    }
  }
  for (const report of project.anatomyReports ?? []) {
    const ids = new Set([
      report.rootBoneId, report.pelvisBoneId, ...report.proposedAttachmentBoneIds,
      ...report.chains.flatMap((chain) => chain.boneIds),
      ...report.ambiguousJoints.map((joint) => joint.boneId),
      ...report.meshStats.map((stats) => stats.boneId),
      ...report.proposedProfile.supportLimbs.flatMap((limb) => limb.orderedBoneIds),
      ...report.proposedSecondaryChains.flatMap((chain) => [
        ...chain.boneIds, ...(chain.terminalBoneId === null ? [] : [chain.terminalBoneId]),
        ...chain.colliders.map((collider) => collider.boneId)
      ]),
      ...report.proposedWings.flatMap((wing) => [...wing.mainChainBoneIds, ...wing.digitChainsBoneIds.flat()])
    ])
    for (const id of ids) add(report.rigId, id, 'structure', report.reportId, 'Anatomy analysis report')
  }
  for (const profile of project.rigProfiles) {
    add(profile.rigId, profile.rootBoneId, 'structure', profile.profileId, 'Rig profile root')
    add(profile.rigId, profile.pelvisBoneId, 'structure', profile.profileId, 'Rig profile pelvis')
    for (const limb of profile.supportLimbs) {
      for (const id of [...limb.orderedBoneIds, ...limb.jointLimits.map((limit) => limit.boneId)]) {
        add(profile.rigId, id, 'locomotion', limb.limbId, `Limb "${limb.label}"`, 'UNRESOLVED_LIMB_BONE_REF')
      }
    }
  }
  for (const stack of project.animationStacks ?? []) {
    const rigId = clipOwner(stack.targetClipId, stack.rigId)
    for (const layer of stack.layers) {
      for (const id of [...layer.boneMask.boneIds, ...layer.keyframes.map((key) => key.boneId)]) {
        add(rigId, id, 'animation', layer.layerId, `Animation layer "${layer.label}"`)
      }
    }
  }
  for (const bake of project.bakes) {
    const rigId = clipOwner(bake.clipId, bake.rigId)
    for (const id of bake.bakedBoneIds) add(rigId, id, 'animation', bake.bakeId, `Baked clip "${bake.clipId}"`)
  }
  for (const profile of project.combatProfiles) {
    for (const hurtbox of profile.hurtboxes) {
      add(profile.rigId, hurtbox.boneId, 'collider', hurtbox.hurtboxId, `Hurtbox "${hurtbox.label}"`)
    }
  }
  return refs
}

/** References owned by `rigId` whose bone ID is not a joint of that rig's current identity data. */
export function find_dangling_bone_references (project: MotionProject, rigId: string): BoneReference[] {
  const rig = project.rigs.find((entry) => entry.rigId === rigId)
  const ids = new Set(rig?.bones.map((bone) => bone.boneId) ?? [])
  return collect_bone_references(project).filter((ref) => ref.rigId === rigId && !ids.has(ref.boneId))
}

export interface BoneDependencies {
  boneId: string
  /** ID-based references, excluding the rig's own hierarchy bookkeeping. */
  references: BoneReference[]
  /** Clips with tracks that animate this joint by its saved name or export name. */
  animations: string[]
}

/**
 * What depends on each saved bone identity of a rig: records that reference the ID, plus
 * clips that animate the joint by name (clips bind by name, so they follow whichever joint
 * keeps that name, but they still describe what the identity means to the user).
 */
export function describe_bone_dependencies (
  project: MotionProject,
  rigId: string,
  boneIds: readonly string[],
  clips: ReadonlyArray<{ name: string, targets: ReadonlySet<string> }> = []
): Map<string, BoneDependencies> {
  const wanted = new Set(boneIds)
  const rig = project.rigs.find((entry) => entry.rigId === rigId)
  const out = new Map<string, BoneDependencies>(boneIds.map((boneId) => [boneId, { boneId, references: [], animations: [] }]))
  for (const ref of collect_bone_references(project)) {
    if (ref.rigId === rigId && wanted.has(ref.boneId) && ref.bookkeeping !== true) out.get(ref.boneId)!.references.push(ref)
  }
  for (const boneId of boneIds) {
    const record = rig?.bones.find((bone) => bone.boneId === boneId)
    if (record === undefined) continue
    const names = new Set([record.name, record.exportName, rig?.exportNameMap[boneId]].filter((name): name is string => name !== undefined && name !== ''))
    out.get(boneId)!.animations = clips.filter((clip) => Array.from(names).some((name) => clip.targets.has(name))).map((clip) => clip.name)
  }
  return out
}

export interface BoneDependencyGroup {
  category: BoneReferenceCategory
  label: string
  /** Distinct dependents; a record that references the joint twice is listed once. */
  items: string[]
}

/** Dependents grouped by category, with clips listed under animations. */
export function group_bone_dependencies (dependencies: BoneDependencies): BoneDependencyGroup[] {
  const groups = new Map<BoneReferenceCategory, Set<string>>()
  const push = (category: BoneReferenceCategory, item: string): void => {
    groups.set(category, (groups.get(category) ?? new Set()).add(item))
  }
  for (const ref of dependencies.references) push(ref.category, ref.label)
  for (const name of dependencies.animations) push('animation', `Clip "${name}"`)
  return Array.from(groups, ([category, items]) => ({ category, label: BONE_REFERENCE_CATEGORY_LABELS[category], items: Array.from(items) }))
}

export function count_bone_dependents (dependencies: BoneDependencies | undefined): number {
  return dependencies === undefined ? 0 : group_bone_dependencies(dependencies).reduce((sum, group) => sum + group.items.length, 0)
}

/** Short "Attachments: 1 · Animations: 2"-style summary grouped by category. */
export function summarize_bone_dependencies (dependencies: BoneDependencies): string {
  const groups = group_bone_dependencies(dependencies)
  if (groups.length === 0) return 'nothing depends on it'
  return groups.map((group) => `${group.label}: ${group.items.length}`).join(' · ')
}
