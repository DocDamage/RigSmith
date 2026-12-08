export const WORKBENCH_TABS = {
  rig: 'Rig & Creatures',
  editor: 'Animation',
  contacts: 'Foot Placement',
  combat: 'Combat',
  test: 'Studio & Test',
  auto: 'Save & Export'
}

export type WorkbenchTab = keyof typeof WORKBENCH_TABS

export function is_workbench_tab (tab: string): tab is WorkbenchTab {
  return Object.prototype.hasOwnProperty.call(WORKBENCH_TABS, tab)
}

interface WorkbenchAction {
  label: string
  tab?: WorkbenchTab
  control?: string
  href?: string
  handler?: 'export-glb' | 'select-animation'
  search?: string
  needs?: 'rig' | 'clip' | 'idle'
}

/** Actions run through the same controls and validation used by their workspaces. */
export const ACTIONS = {
  'open-character': { label: 'Open Character', href: '/create.html', search: 'upload mesh auto rig' },
  'select-animation': { label: 'Browse Animations', handler: 'select-animation', search: 'play walk clip' },
  'play-animation': { label: 'Play Selected Animation', control: '#wb-preview-clip', needs: 'clip', search: 'preview video motion' },
  'review-rig': { label: 'Review Rig Mapping', tab: 'rig', control: '#wb-identity-review select, #wb-dangling-refs, #wb-analyze-anatomy' },
  'assign-clips': { label: 'Assign Animations to Characters', control: '#wb-clip-ownership select' },
  'analyze-motion': { label: 'Check Animation Quality', tab: 'editor', control: '#wb-repair-analyze', needs: 'clip', search: 'fix repair sliding loop' },
  'foot-plants': { label: 'Find Foot Plants', tab: 'contacts', control: '#wb-detect-contacts', needs: 'clip', search: 'plant feet sliding grounding contact' },
  'bake-clip': { label: 'Bake Grounded Clip', tab: 'contacts', control: '#wb-bake-clip', needs: 'clip' },
  'import-weapon': { label: 'Import Weapon GLB', tab: 'combat', control: '#wb-import-weapon-btn', needs: 'rig', search: 'attach sword attack' },
  'example-sword': { label: 'Use Bundled Sword', tab: 'combat', control: '#wb-example-sword', needs: 'rig', search: 'attach example weapon' },
  'prepare-attack': { label: 'Prepare an Attack', tab: 'combat', control: '#wb-prepare-weapon', needs: 'rig', search: 'weapon grip tip trace' },
  'apply-weapon': { label: 'Apply Weapon Setup', tab: 'combat', control: '#wb-confirm-weapon', needs: 'rig' },
  'attack-window': { label: 'Review Attack Window', tab: 'combat', control: '#wb-attack-start', needs: 'clip', search: 'attack timing start end' },
  'test-attack': { label: 'Test an Attack', tab: 'test', control: '#wb-start-test', needs: 'rig', search: 'combat play target hit' },
  'create-tail': { label: 'Create Tail', tab: 'rig', control: '#wb-add-tail', needs: 'rig', search: 'creature secondary motion' },
  'create-flight': { label: 'Create Flight Animation', tab: 'rig', control: '#wb-gen-flight', needs: 'rig', search: 'creature wings bird dragon' },
  'check-project': { label: 'Check Project', tab: 'auto', control: '#wb-preflight-val', needs: 'rig', search: 'validate problems' },
  'inspect-export': { label: 'Review Export Requirements', tab: 'auto', control: '#wb-inspect-export', needs: 'rig' },
  'export-glb': { label: 'Export Animated GLB', tab: 'auto', handler: 'export-glb', needs: 'clip', search: 'save download animated character' },
  'save-project': { label: 'Save Project ZIP', tab: 'auto', control: '#wb-save-project', needs: 'rig', search: 'keep editing download checkpoint' },
  'open-project': { label: 'Open Project ZIP', tab: 'auto', control: '#wb-load-project', needs: 'idle', search: 'restore import' },
  'retry-contacts': { label: 'Retry Foot Plant Analysis', tab: 'contacts', control: '#wb-fallback-contacts', needs: 'clip' },
  'retry-colliders': { label: 'Retry Collider Fitting', tab: 'combat', control: '#wb-fallback-colliders', needs: 'rig' },
  'retry-analyze': { label: 'Retry Automation Preview', tab: 'auto', control: '#wb-fallback-analyze', needs: 'rig' }
} satisfies Record<string, WorkbenchAction>

export function get_action (id: string): WorkbenchAction | undefined {
  return Object.prototype.hasOwnProperty.call(ACTIONS, id) ? ACTIONS[id as keyof typeof ACTIONS] : undefined
}
