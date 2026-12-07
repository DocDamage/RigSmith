import { type MotionProject } from '../project/ProjectSchema.ts'
import { attachment_rig_id, clip_rig_id, resolve_rig_owner, secondary_rig_id } from '../project/ProjectRigReferences.ts'

export function has_rig_project_data (project: MotionProject): boolean {
  return [
    project.rigs, project.rigProfiles, project.combatProfiles, project.combatGraphs, project.clips,
    project.contactTracks, project.attachments, project.secondaryMotionProfiles, project.bakes,
    project.anatomyReports, project.animationStacks, project.wingProfiles, project.tailConfigs
  ].some((records) => (records?.length ?? 0) > 0)
}

export function split_rig_project (project: MotionProject, rigId: string, keepRig: boolean): MotionProject {
  const keep = (owner: string | undefined): boolean => (owner === rigId) === keepRig
  const combatOwner = (profileId: string): string | undefined => project.combatProfiles.find((profile) => profile.profileId === profileId)?.rigId
  const clipOwner = (clipId: string, explicit?: string): string | undefined => resolve_rig_owner(project, explicit,
    project.clips.filter((clip) => clip.clipId === clipId).flatMap((clip) => clip_rig_id(project, clip) ?? []))
  return {
    ...project,
    rigs: project.rigs.filter((rig) => keep(rig.rigId)),
    rigProfiles: project.rigProfiles.filter((profile) => keep(profile.rigId)),
    combatProfiles: project.combatProfiles.filter((profile) => keep(profile.rigId)),
    combatGraphs: project.combatGraphs?.filter((graph) => keep(combatOwner(graph.profileId))),
    clips: project.clips.filter((clip) => keep(clip_rig_id(project, clip))),
    contactTracks: project.contactTracks.filter((track) => keep(clipOwner(track.clipId, track.rigId))),
    attachments: project.attachments.filter((anchor) => keep(attachment_rig_id(project, anchor))),
    secondaryMotionProfiles: project.secondaryMotionProfiles.filter((secondary) => keep(secondary_rig_id(project, secondary))),
    bakes: project.bakes.filter((bake) => keep(clipOwner(bake.clipId, bake.rigId))),
    anatomyReports: project.anatomyReports?.filter((report) => keep(report.rigId)),
    animationStacks: project.animationStacks?.filter((stack) => keep(clipOwner(stack.targetClipId, stack.rigId))),
    wingProfiles: project.wingProfiles?.filter((wing) => keep(resolve_rig_owner(project, wing.rigId))),
    tailConfigs: project.tailConfigs?.filter((tail) => keep(resolve_rig_owner(project, tail.rigId,
      project.rigProfiles.filter((profile) => profile.secondaryChainIds.includes(tail.chainId)).map((profile) => profile.rigId))))
  }
}

export function merge_rig_project (active: MotionProject, other: MotionProject, rigId: string): MotionProject {
  const own = <T extends { rigId?: string }>(records: T[]): T[] => records.map((record) => ({ ...record, rigId }))
  return {
    ...active,
    rigs: [...active.rigs, ...other.rigs],
    rigProfiles: [...active.rigProfiles, ...other.rigProfiles],
    combatProfiles: [...active.combatProfiles, ...other.combatProfiles],
    combatGraphs: [...(active.combatGraphs ?? []), ...(other.combatGraphs ?? [])],
    clips: [...own(active.clips), ...other.clips],
    contactTracks: [...own(active.contactTracks), ...other.contactTracks],
    attachments: [...own(active.attachments), ...other.attachments],
    secondaryMotionProfiles: [...own(active.secondaryMotionProfiles), ...other.secondaryMotionProfiles],
    bakes: [...own(active.bakes), ...other.bakes],
    anatomyReports: [...(active.anatomyReports ?? []), ...(other.anatomyReports ?? [])],
    animationStacks: [...own(active.animationStacks ?? []), ...(other.animationStacks ?? [])],
    wingProfiles: [...own(active.wingProfiles ?? []), ...(other.wingProfiles ?? [])],
    tailConfigs: [...own(active.tailConfigs ?? []), ...(other.tailConfigs ?? [])]
  }
}
