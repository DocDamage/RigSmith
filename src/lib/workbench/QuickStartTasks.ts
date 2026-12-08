import { type WorkbenchTab } from './ActionRegistry.ts'

interface WorkbenchTask {
  tab: WorkbenchTab
  guide: string
  action: string
}

export function get_workbench_task (task: string | null): WorkbenchTask | undefined {
  switch (task) {
    case 'repair':
      return { tab: 'editor', guide: 'Choose an animation, check it for problems, then review the fixes. Use Foot Placement to find where feet should stay planted.', action: 'analyze-motion' }
    case 'attack':
      return { tab: 'combat', guide: 'Import a weapon or use the bundled sword. Suggest and apply the grip and tip, then test the attack in Studio & Test.', action: 'prepare-attack' }
    case 'creature':
      return { tab: 'rig', guide: 'Check which joints your rig supports. Create a tail or make a flight animation when wing joints are mapped.', action: 'review-rig' }
    default:
      return undefined
  }
}
