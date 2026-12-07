import { describe, expect, it } from 'vitest'
import { AnimationClip, Bone, QuaternionKeyframeTrack, Skeleton } from 'three'
import { verify_package_references } from '../asset-validation/PackageReferenceValidator.ts'
import { create_default_motion_project } from '../project/ProjectSchema.ts'
import { clip_rig_id } from '../project/ProjectRigReferences.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { ClipOwnershipRegistry, type OwnershipRig } from './ClipOwnership.ts'

const rig = (rigId: string, names: string[]): OwnershipRig => ({ rigId, targetNames: new Set(names) })
const clip = (name: string, ...targets: string[]): AnimationClip => new AnimationClip(name, 1,
  targets.map((target) => new QuaternionKeyframeTrack(`${target}.quaternion`, [0, 1], [0, 0, 0, 1, 0, 0, 0, 1])))
const ids = (clips: Map<string, AnimationClip>): string[] => Array.from(clips.keys()).sort()

// Two characters that share the common humanoid trunk names.
const hero = rig('rig_hero', ['Hips', 'Spine', 'Head', 'hand_r'])
const dragon = rig('rig_dragon', ['Hips', 'Spine', 'Head', 'wing_r'])

describe('ClipOwnershipRegistry', () => {
  it('leaves clips that only use shared joint names unassigned instead of giving them to every character', () => {
    const registry = new ClipOwnershipRegistry()
    const clips = new Map([['idle', clip('Idle', 'Hips', 'Spine', 'Head')]])
    expect(ids(registry.clips_for_rig('rig_hero', clips, [hero, dragon]))).toEqual([])
    expect(ids(registry.clips_for_rig('rig_dragon', clips, [hero, dragon]))).toEqual([])
    expect(registry.unassigned(clips, [hero, dragon])).toEqual([
      { clipId: 'idle', name: 'Idle', reason: 'ambiguous', candidateRigIds: ['rig_hero', 'rig_dragon'] }
    ])
    expect(registry.get_binding('idle')).toBeUndefined()
  })

  it('binds a clip on unique evidence and never re-evaluates it when another character appears', () => {
    const registry = new ClipOwnershipRegistry()
    const clips = new Map([['slash', clip('Slash', 'Hips', 'hand_r')]])
    expect(ids(registry.clips_for_rig('rig_hero', clips, [hero, dragon]))).toEqual(['slash'])
    expect(registry.get_binding('slash')).toEqual({ clipId: 'slash', rigId: 'rig_hero', source: 'inferred' })

    // A newly loaded twin of the hero shares every name, but the clip must not migrate or become ambiguous.
    const twin = rig('rig_twin', ['Hips', 'Spine', 'Head', 'hand_r'])
    registry.reconcile_loaded_rigs(['rig_hero', 'rig_dragon', 'rig_twin'])
    expect(ids(registry.clips_for_rig('rig_twin', clips, [hero, dragon, twin]))).toEqual([])
    expect(ids(registry.clips_for_rig('rig_hero', clips, [hero, dragon, twin]))).toEqual(['slash'])
  })

  it('binds every clip to the only loaded character, then keeps it there when a same-named character joins', () => {
    const registry = new ClipOwnershipRegistry()
    const clips = new Map([['walk', clip('Walk', 'Hips', 'Spine')]])
    registry.reconcile_loaded_rigs(['rig_hero'])
    expect(ids(registry.clips_for_rig('rig_hero', clips, [hero]))).toEqual(['walk'])
    registry.reconcile_loaded_rigs(['rig_hero', 'rig_dragon'])
    expect(ids(registry.clips_for_rig('rig_dragon', clips, [hero, dragon]))).toEqual([])
    expect(ids(registry.clips_for_rig('rig_hero', clips, [hero, dragon]))).toEqual(['walk'])
    expect(registry.unassigned(clips, [hero, dragon])).toEqual([])
  })

  it('keeps a removed character\'s clips out of the remaining character and reports them', () => {
    const registry = new ClipOwnershipRegistry()
    const clips = new Map([['flap', clip('Flap', 'Hips', 'wing_r')], ['idle', clip('Idle', 'Hips')]])
    registry.reconcile_loaded_rigs(['rig_hero', 'rig_dragon'])
    registry.clips_for_rig('rig_dragon', clips, [hero, dragon])
    registry.bind('idle', 'rig_dragon')
    registry.reconcile_loaded_rigs(['rig_hero'])
    expect(ids(registry.clips_for_rig('rig_hero', clips, [hero]))).toEqual([])
    expect(registry.unassigned(clips, [hero]).map((entry) => [entry.clipId, entry.reason, entry.ownerRigId])).toEqual([
      ['flap', 'owner-unloaded', 'rig_dragon'],
      ['idle', 'owner-unloaded', 'rig_dragon']
    ])
  })

  it('drops bindings only when a new model replaces every loaded character, not for an empty scene', () => {
    const registry = new ClipOwnershipRegistry()
    const clips = new Map([['walk', clip('Walk', 'Hips')]])
    registry.reconcile_loaded_rigs(['rig_hero'])
    registry.clips_for_rig('rig_hero', clips, [hero])
    registry.reconcile_loaded_rigs([])
    expect(registry.get_binding('walk')?.rigId).toBe('rig_hero')

    const fox = rig('rig_fox', ['root', 'tail_01'])
    registry.reconcile_loaded_rigs(['rig_fox'])
    expect(registry.get_binding('walk')).toBeUndefined()
    expect(ids(registry.clips_for_rig('rig_fox', clips, [fox]))).toEqual(['walk'])
  })

  it('strips tracks that animate another loaded character from the owner\'s copy', () => {
    const registry = new ClipOwnershipRegistry()
    const paired = clip('Paired', 'Hips', 'hand_r', 'wing_r')
    registry.bind('paired', 'rig_hero')
    const owned = registry.clips_for_rig('rig_hero', new Map([['paired', paired]]), [hero, dragon]).get('paired')!
    expect(owned.tracks.map((track) => track.name)).toEqual(['Hips.quaternion', 'hand_r.quaternion'])
    expect(paired.tracks).toHaveLength(3)
  })

  it('adopts saved owners but leaves legacy clips listed under several rigs for the user to choose', () => {
    const project = create_default_motion_project('Legacy')
    const meta = (clipId: string, rigId: string) => ({ clipId, rigId, name: clipId, duration: 1, fps: 30, loop: true, rootMotion: false, sourceHash: '' })
    project.clips = [meta('slash', 'rig_hero'), meta('walk', 'rig_hero'), meta('walk', 'rig_dragon')]
    const registry = new ClipOwnershipRegistry()
    registry.reset(project)
    expect(registry.get_binding('slash')).toEqual({ clipId: 'slash', rigId: 'rig_hero', source: 'project' })
    expect(registry.get_binding('walk')).toBeUndefined()
  })
})

describe('clip asset bindings', () => {
  function two_rig_project () {
    const project = create_default_motion_project('Assets')
    for (const rigId of ['rig_hero', 'rig_dragon']) {
      const bone = new Bone()
      bone.name = 'Hips'
      project.rigs.push(new RigIdentityRegistry(rigId).register_skeleton(new Skeleton([bone]), []))
    }
    project.assets = [
      { assetId: 'asset_hero', kind: 'character', path: 'hero.glb', format: 'glb', hash: 'h', rigId: 'rig_hero', clipIds: ['walk'] },
      { assetId: 'asset_dragon', kind: 'character', path: 'dragon.glb', format: 'glb', hash: 'd', rigId: 'rig_dragon', clipIds: ['walk'] }
    ]
    project.clips = [{ clipId: 'walk', name: 'Walk', duration: 1, fps: 30, loop: true, rootMotion: false, sourceHash: '', assetId: 'asset_dragon' }]
    return project
  }

  it('resolves a clip\'s rig from its explicit asset even when other assets list the same clip ID', () => {
    const project = two_rig_project()
    expect(clip_rig_id(project, project.clips[0])).toBe('rig_dragon')
    delete project.clips[0].assetId
    expect(clip_rig_id(project, project.clips[0])).toBeUndefined()
  })

  it('rejects a clip whose explicit asset is missing or belongs to another rig', () => {
    const project = two_rig_project()
    const codes = (): string[] => verify_package_references({ project, glbs: new Map(), standalone: false, recordedInputs: [] })
      .filter((issue) => issue.target === 'walk').map((issue) => issue.code)
    project.assets[0].clipIds = []
    expect(codes()).not.toContain('UNRESOLVED_CLIP_ASSET')
    project.clips[0].rigId = 'rig_hero'
    expect(codes()).toContain('UNRESOLVED_CLIP_ASSET')
    project.clips[0].rigId = undefined
    project.clips[0].assetId = 'asset_missing'
    expect(codes()).toContain('UNRESOLVED_CLIP_ASSET')
  })
})
