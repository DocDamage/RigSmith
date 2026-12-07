import { AnimationClip, PropertyBinding } from 'three'
import { type MotionProject } from '../project/ProjectSchema.ts'
import { clip_rig_id } from '../project/ProjectRigReferences.ts'

/**
 * Explicit clip-to-rig ownership for clips shared through the host animation library.
 *
 * A clip is bound to exactly one rig the first time the Workbench sees it, and the binding
 * never changes implicitly afterwards: adding, removing, or editing characters cannot move a
 * clip between them just because their skeletons share joint names. Owners come from, in order:
 * saved project metadata naming a single owner, the only loaded rig, unique evidence (exactly
 * one loaded rig has a targeted joint that no other loaded rig has), or the user. Clips whose
 * tracks only target names shared by several rigs stay unassigned until the user picks an owner.
 */

export type ClipBindingSource = 'project' | 'single-rig' | 'inferred' | 'manual'

export interface ClipBinding {
  clipId: string
  rigId: string
  source: ClipBindingSource
}

export interface OwnershipRig {
  rigId: string
  /** Bone and mesh names that a track may target on this rig. */
  targetNames: ReadonlySet<string>
}

export type UnassignedClipReason = 'ambiguous' | 'unmatched' | 'owner-unloaded'

export interface UnassignedClip {
  clipId: string
  name: string
  reason: UnassignedClipReason
  /** Loaded rigs the clip's tracks could belong to; empty when no track matches any rig. */
  candidateRigIds: string[]
  /** Bound owner of an `owner-unloaded` clip. */
  ownerRigId?: string
}

/** Node or bone name each track animates, or null when the track name cannot be parsed. */
export function clip_track_targets (clip: AnimationClip): Array<string | null> {
  return clip.tracks.map((track) => {
    try {
      const binding = PropertyBinding.parseTrackName(track.name)
      return binding.objectName === 'bones' ? binding.objectIndex : binding.nodeName
    } catch {
      return null
    }
  })
}

function infer_owner (clip: AnimationClip, rigs: readonly OwnershipRig[]): { rigId?: string, candidates: string[] } {
  const targets = Array.from(new Set(clip_track_targets(clip))).filter((name): name is string => name !== null)
  const touching = rigs.filter((rig) => targets.some((name) => rig.targetNames.has(name)))
  const exclusive = touching.filter((rig) => targets.some((name) =>
    rig.targetNames.has(name) && !rigs.some((other) => other !== rig && other.targetNames.has(name))))
  if (exclusive.length === 1) return { rigId: exclusive[0].rigId, candidates: [exclusive[0].rigId] }
  return { candidates: (exclusive.length > 1 ? exclusive : touching).map((rig) => rig.rigId) }
}

export class ClipOwnershipRegistry {
  private readonly bindings = new Map<string, ClipBinding>()
  private loadedRigIds = new Set<string>()

  /** Clears every binding, then adopts owners that saved clip metadata names unambiguously. */
  public reset (project?: MotionProject): void {
    this.bindings.clear()
    this.loadedRigIds = new Set()
    const owners = new Map<string, Set<string>>()
    for (const clip of project?.clips ?? []) {
      const rigId = clip_rig_id(project!, clip)
      if (rigId !== undefined) owners.set(clip.clipId, (owners.get(clip.clipId) ?? new Set<string>()).add(rigId))
    }
    for (const [clipId, rigIds] of owners) {
      // Older projects may list one clip under several rigs; those need an explicit choice.
      if (rigIds.size === 1) this.bindings.set(clipId, { clipId, rigId: Array.from(rigIds)[0], source: 'project' })
    }
  }

  /**
   * Records the rigs currently loaded. If a new set replaces every previously loaded rig (a new
   * model was loaded), the host library was rebuilt for it, so bindings to rigs that are gone are
   * discarded. Partial changes keep every binding, and an empty scene changes nothing.
   */
  public reconcile_loaded_rigs (rigIds: Iterable<string>): void {
    const next = new Set(rigIds)
    if (next.size === 0) return
    const replaced = this.loadedRigIds.size > 0 && !Array.from(next).some((id) => this.loadedRigIds.has(id))
    if (replaced) {
      for (const [clipId, binding] of this.bindings) {
        if (!next.has(binding.rigId)) this.bindings.delete(clipId)
      }
    }
    this.loadedRigIds = next
  }

  public bind (clipId: string, rigId: string, source: ClipBindingSource = 'manual'): void {
    this.bindings.set(clipId, { clipId, rigId, source })
  }

  public get_binding (clipId: string): ClipBinding | undefined {
    return this.bindings.get(clipId)
  }

  /**
   * Clips owned by `rigId`. Clips seen for the first time are bound when ownership is
   * unambiguous. With several rigs loaded, tracks targeting names outside the owner are dropped.
   */
  public clips_for_rig (rigId: string, clips: ReadonlyMap<string, AnimationClip>, rigs: readonly OwnershipRig[]): Map<string, AnimationClip> {
    if (rigs.length === 0) return new Map(clips)
    const rig = rigs.find((candidate) => candidate.rigId === rigId)
    const owned = new Map<string, AnimationClip>()
    for (const [clipId, clip] of clips) {
      if (this.owner_of(clipId, clip, rigs) !== rigId) continue
      if (rigs.length === 1 || rig === undefined) {
        owned.set(clipId, clip)
        continue
      }
      const targets = clip_track_targets(clip)
      const tracks = clip.tracks.filter((_, index) => targets[index] !== null && rig.targetNames.has(targets[index]!))
      owned.set(clipId, tracks.length === clip.tracks.length ? clip : new AnimationClip(clip.name, clip.duration, tracks, clip.blendMode))
    }
    return owned
  }

  /** Clips that no loaded rig owns, so the user can bind them explicitly. */
  public unassigned (clips: ReadonlyMap<string, AnimationClip>, rigs: readonly OwnershipRig[]): UnassignedClip[] {
    if (rigs.length === 0) return []
    const loaded = new Set(rigs.map((rig) => rig.rigId))
    const out: UnassignedClip[] = []
    for (const [clipId, clip] of clips) {
      const owner = this.owner_of(clipId, clip, rigs)
      if (owner !== undefined && loaded.has(owner)) continue
      const { candidates } = infer_owner(clip, rigs)
      out.push(owner !== undefined
        ? { clipId, name: clip.name, reason: 'owner-unloaded', candidateRigIds: candidates, ownerRigId: owner }
        : { clipId, name: clip.name, reason: candidates.length > 0 ? 'ambiguous' : 'unmatched', candidateRigIds: candidates })
    }
    return out
  }

  private owner_of (clipId: string, clip: AnimationClip, rigs: readonly OwnershipRig[]): string | undefined {
    const bound = this.bindings.get(clipId)
    if (bound !== undefined) return bound.rigId
    if (rigs.length === 1) {
      this.bind(clipId, rigs[0].rigId, 'single-rig')
      return rigs[0].rigId
    }
    const { rigId } = infer_owner(clip, rigs)
    if (rigId !== undefined) this.bind(clipId, rigId, 'inferred')
    return rigId
  }
}
