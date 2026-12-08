import { create_default_automation_recipe } from './AutomationEngine.ts'
import { type AutomationStageId } from '../project/ProjectSchema.ts'

export const editable_automation_stages = {
  'rig-mapping': 'Suggest joint mapping',
  'contact-analysis': 'Find foot plants',
  'collider-fitting': 'Fit colliders',
  validation: 'Check project'
} satisfies Partial<Record<AutomationStageId, string>>

type EditableStage = keyof typeof editable_automation_stages

export const automation_presets: Record<string, { stages: EditableStage[], description: string }> = {
  'Clean Walk Cycles': { stages: ['contact-analysis', 'validation'], description: 'Find where feet should stay planted. Review uncertain clips before applying.' },
  'Prepare Creature': { stages: ['rig-mapping', 'contact-analysis', 'collider-fitting', 'validation'], description: 'Suggest limb mapping, foot plants and colliders for a rigged creature.' },
  'Rig + Bind + Check': { stages: ['rig-mapping', 'validation'], description: 'Check an existing skin binding. Use Auto-Rigger first to bind an unrigged model.' },
  'Combat-Ready Character': { stages: ['rig-mapping', 'collider-fitting', 'validation'], description: 'Suggest body colliders and check that the character is ready for attack setup.' },
  'Validate Export Batch': { stages: ['validation'], description: 'Check rig and clip compatibility and collect errors for review.' }
}

export function create_automation_preset (name: string) {
  const preset = automation_presets[name]
  const recipe = create_default_automation_recipe(name)
  return {
    ...recipe,
    presetName: name,
    stages: recipe.stages.map((stage) => ({ ...stage, enabled: preset.stages.includes(stage.stageId as EditableStage) }))
  }
}
