import { describe, expect, it } from 'vitest'
import { animation_pack_names } from './AnimationPacks'

describe('animation_pack_names', () => {
  it('keeps clips in a named pack even when actions and folder layouts differ', () => {
    expect(animation_pack_names([
      { name: 'A_Cast1Var1', path: '/Game/FishingPack/Animations/Casts/A_Cast1Var1' },
      { name: 'A_Bite', path: '/Game/FishingPack/Animations/A_Bite' },
      { name: 'Pull Out', path: 'FishingA89c60b942771V6/RigSmith GLB/FishingPack-Animations.glb' },
      { name: 'MM_Walk', path: '/Game/FishingPack/Characters/Mannequins/Animations/Manny/MM_Walk' },
      { name: 'Manny_Calf', path: '/Game/FishingPack/Characters/Mannequins/Rigs/Poses/Manny/Manny_Calf' }
    ])).toEqual(['Fishing Pack', 'Fishing Pack', 'Fishing Pack', 'Manny', 'Manny Poses'])
  })

  it('groups repeated actions in a flat folder and leaves unique motions together', () => {
    const names = ['Walk_01', 'walk_02', 'SwordStrike_01', 'SwordStrike_02', 'Idle']
    expect(animation_pack_names(names.map(name => ({ name, path: `Motion Archive/${name}.fbx` }))))
      .toEqual(['Walk', 'Walk', 'Sword Strike', 'Sword Strike', 'Motion Archive'])
  })

  it('uses meaningful subfolders and ignores common export wrappers', () => {
    expect(animation_pack_names([
      { name: 'Jump', path: 'Downloads/Locomotion/FBX/Jump.fbx' },
      { name: 'Run', path: 'Downloads/Locomotion/Animations/Run.glb' },
      { name: 'Wave', path: 'Downloads/Gestures/glTF/Wave.gltf' }
    ])).toEqual(['Locomotion', 'Locomotion', 'Gestures'])
  })
})
