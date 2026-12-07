import { describe, expect, it } from 'vitest'
import { Scene } from 'three'
import { DOMUtilities } from '../../DOMUtilities.ts'
import { HandSkeletonType, SkeletonType } from '../../enums/SkeletonType.js'
import { UI } from '../../UI.ts'
import { StepLoadSkeleton } from './StepLoadSkeleton.ts'

// The engine queries the skeleton type while it is being constructed, before the load-skeleton
// step has populated its drop-down; each page lays these controls out differently.
function step_for_page (markup: string): StepLoadSkeleton {
  document.body.innerHTML = markup
  UI.getInstance().initialize_dom_elements()
  return new StepLoadSkeleton(new Scene())
}

describe('StepLoadSkeleton type queries', () => {
  it('falls back to the page-set type when the page has no skeleton drop-downs (composer, retarget)', () => {
    const step = step_for_page('<div id="tool-panel"></div>')
    expect(step.skeleton_type()).toBe(SkeletonType.None)
    expect(step.get_hand_skeleton_type()).toBe(HandSkeletonType.AllFingers)
    step.set_skeleton_type(SkeletonType.Human)
    expect(step.skeleton_type()).toBe(SkeletonType.Human)
  })

  it('treats a drop-down that has not been populated yet as no selection (main page, auto-rigger)', () => {
    const step = step_for_page('<select id="skeleton-selection"></select><select id="hand-skeleton-selection"></select>')
    expect(step.skeleton_type()).toBe(SkeletonType.None)
    expect(step.get_hand_skeleton_type()).toBe(HandSkeletonType.AllFingers)
    step.set_skeleton_type(SkeletonType.Dragon)
    expect(step.skeleton_type()).toBe(SkeletonType.Dragon)
  })

  it('reads the selected skeleton and hand types once the drop-downs are populated', () => {
    const step = step_for_page(`
      <select id="skeleton-selection"></select>
      <select id="hand-skeleton-selection">
        <option value="all-fingers">All Fingers</option>
        <option value="single-bone" selected>Single Hand Bone</option>
      </select>`)
    const select = UI.getInstance().dom_skeleton_drop_type!
    DOMUtilities.populate_skeleton_select(select)
    step.set_skeleton_type(SkeletonType.Human)
    expect(step.skeleton_type()).toBe(SkeletonType.Human) // placeholder still selected
    select.value = SkeletonType.Fox
    expect(step.skeleton_type()).toBe(SkeletonType.Fox)
    expect(step.get_hand_skeleton_type()).toBe(HandSkeletonType.SingleBone)
  })
})
