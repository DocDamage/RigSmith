import { describe, it, expect, afterEach } from 'vitest'
import { AnimationClip, Bone, VectorKeyframeTrack } from 'three'
import { ArmExtensionControl } from './processes/animations-listing/ArmExtensionControl'
import { AnimationUtility } from './processes/animations-listing/AnimationUtility'
import { Utility } from './Utilities'

/**
 * Creates a Bone with the given name, optionally with a child bone attached so
 * it is no longer childless.
 */
function make_bone (name: string, with_child = false): Bone {
  const bone = new Bone()
  bone.name = name
  if (with_child) {
    bone.add(new Bone())
  }
  return bone
}

describe('Utility.is_leaf_bone', () => {
  it('treats childless, name-marked tips as leaf bones', () => {
    expect(Utility.is_leaf_bone(make_bone('head_leaf'))).toBe(true)
    expect(Utility.is_leaf_bone(make_bone('thumb_04_leaf_l'))).toBe(true)
    expect(Utility.is_leaf_bone(make_bone('Ear_Tip_L'))).toBe(true)
    expect(Utility.is_leaf_bone(make_bone('tip'))).toBe(true)
  })

  it('keeps a name-marked bone that still has an animated child', () => {
    // e.g. a snake `tail_tip` whose child is the true chain-end `tip`
    expect(Utility.is_leaf_bone(make_bone('tail_tip', true))).toBe(false)
  })

  it('keeps a childless bone without a leaf/tip marker', () => {
    // e.g. simplified-hand mode where `finger_03` becomes the childless end
    expect(Utility.is_leaf_bone(make_bone('finger_03'))).toBe(false)
  })

  it('keeps a normal animatable bone', () => {
    expect(Utility.is_leaf_bone(make_bone('upperarm_l', true))).toBe(false)
    expect(Utility.is_leaf_bone(make_bone('upperarm_l'))).toBe(false)
  })
})

describe('ArmExtensionControl.set_value', () => {
  it('stores the variation arm extension and notifies listeners', () => {
    const control = ArmExtensionControl.getInstance()
    let value = -1

    ;(control as any).on_change = (next_value: number) => {
      value = next_value
    }

    control.set_value(24)

    expect(control.value()).toBe(24)
    expect(value).toBe(24)
  })
})

describe('AnimationUtility.apply_in_place', () => {
  it('locks X and Z translation on the tracking bone while keeping Y bounce', () => {
    const pelvisTrack = new VectorKeyframeTrack(
      'pelvis.position',
      [0, 0.5, 1.0],
      [1, 10, 2, 4, 12, 6, 8, 10, 12]
    )
    const handTrack = new VectorKeyframeTrack(
      'hand_l.position',
      [0, 0.5, 1.0],
      [0, 1, 2, 3, 4, 5, 6, 7, 8]
    )
    const clip = new AnimationClip('Walk', 1.0, [pelvisTrack, handTrack])

    AnimationUtility.apply_in_place([{
      original_animation_clip: clip.clone(),
      display_animation_clip: clip,
      metadata: { source_type: 'default-library', tags: [] }
    }], 'pelvis')

    expect(Array.from(pelvisTrack.values)).toEqual([1, 10, 2, 1, 12, 2, 1, 10, 2])
    expect(Array.from(handTrack.values)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
  })
})

describe('Utility.normalized_mouse_position', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('computes NDC coordinates relative to the canvas bounding rect when present', () => {
    const canvas = document.createElement('canvas')
    canvas.getBoundingClientRect = () => ({
      left: 390,
      top: 48,
      width: 600,
      height: 400,
      right: 990,
      bottom: 448,
      x: 390,
      y: 48,
      toJSON: () => ({})
    })
    document.body.appendChild(canvas)

    const ndc = Utility.normalized_mouse_position({ clientX: 690, clientY: 248 } as MouseEvent)
    expect(ndc.x).toBeCloseTo(0, 5)
    expect(ndc.y).toBeCloseTo(0, 5)
  })
})
