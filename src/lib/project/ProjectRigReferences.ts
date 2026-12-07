import { type MotionProject, type TestScenarioActor } from './ProjectSchema.ts'

type Asset = MotionProject['assets'][number]

export function resolve_character_asset (project: MotionProject, actor: TestScenarioActor): Asset | undefined {
  const assets = project.assets.filter((asset) => asset.kind === 'character')
  if (actor.characterAssetId !== undefined) {
    return assets.find((asset) => asset.assetId === actor.characterAssetId &&
      (asset.rigId === actor.rigId || asset.rigId === undefined))
  }
  const matching = assets.filter((asset) => asset.rigId === actor.rigId)
  if (matching.length === 1) return matching[0]
  const named = assets.find((asset) => asset.assetId === actor.rigId && asset.rigId === undefined)
  return named ?? (assets.length === 1 && assets[0].rigId === undefined && project.rigs.length <= 1 ? assets[0] : undefined)
}

export function resolve_rig_owner (
  project: MotionProject,
  explicitRigId: string | undefined,
  linkedRigIds: string[] = []
): string | undefined {
  if (explicitRigId !== undefined) return explicitRigId
  const linked = new Set(linkedRigIds)
  if (linked.size === 1) return linkedRigIds[0]
  return linked.size === 0 && project.rigs.length === 1 ? project.rigs[0].rigId : undefined
}

export function attachment_rig_id (project: MotionProject, anchor: MotionProject['attachments'][number]): string | undefined {
  return resolve_rig_owner(project, anchor.rigId ?? project.assets.find((asset) => asset.assetId === anchor.parentAssetId)?.rigId,
    project.rigProfiles.filter((profile) => profile.attachmentAnchorIds.includes(anchor.anchorId)).map((profile) => profile.rigId))
}

export function secondary_rig_id (project: MotionProject, secondary: MotionProject['secondaryMotionProfiles'][number]): string | undefined {
  return resolve_rig_owner(project, secondary.rigId, project.rigProfiles.filter((profile) =>
    secondary.chains.some((chain) => profile.secondaryChainIds.includes(chain.chainId))).map((profile) => profile.rigId))
}

export function clip_rig_id (project: MotionProject, clip: MotionProject['clips'][number]): string | undefined {
  const linked = clip.assetId !== undefined
    ? project.assets.filter((asset) => asset.assetId === clip.assetId)
    : project.assets.filter((asset) => asset.path === clip.assetPath || asset.clipIds?.includes(clip.clipId) === true)
  return resolve_rig_owner(project, clip.rigId, linked.flatMap((asset) => asset.rigId ?? []))
}

export function matching_animation_assets (project: MotionProject, rigId: string, character?: Asset): Asset[] {
  return project.assets.filter((asset) => asset.kind === 'animation' &&
    (asset.rigId === rigId || (asset.rigId === undefined && (project.rigs.length <= 1 ||
      asset.clipIds?.some((id) => character?.clipIds?.includes(id) === true) === true))))
}
