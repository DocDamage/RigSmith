import { SkeletonType } from '../../enums/SkeletonType.ts'
import { ProModeManager } from '../../ProModeManager.ts'

const DOWNLOAD_SETTINGS_STORAGE_KEY = 'mixamo-offline-download-settings'

export enum BoneNamingStructure {
  Default = 'default',
  Mixamo = 'mixamo'
}

export enum ExportContents {
  Full = 'full',
  Skeleton = 'skeleton'
}

export enum ExportFormat {
  GLB = 'glb',
  FBX = 'fbx'
}

export enum ExportFps {
  Fps24 = '24',
  Fps30 = '30',
  Fps60 = '60'
}

export enum KeyframeReduction {
  None = 'none',
  Uniform = 'uniform',
  Keyframes = 'keyframes'
}

export enum FbxExportPreset {
  Unreal = 'unreal',
  // Blender = 'blender',
  // ThreeJS = 'threejs',
  Unity = 'unity',
  // Maya = 'maya'
}

// The exporter's 'unity' preset writes FrontAxisSign/CoordAxisSign = -1, which Unity reads
// as a 180° turn, so exports faced backwards. '-Z' writes the standard Maya/Mixamo header.
export function fbx_export_axis_overrides (preset: FbxExportPreset): { axisForward?: '-Z' } {
  return preset === FbxExportPreset.Unity ? { axisForward: '-Z' } : {}
}

export class DownloadSettings extends EventTarget {
  private selected_bone_naming_structure: BoneNamingStructure = this.get_default_bone_naming_structure()
  private selected_export_contents: ExportContents = this.get_default_export_contents()
  private selected_export_format: ExportFormat = this.get_default_export_format()
  private selected_fbx_export_preset: FbxExportPreset = this.get_default_fbx_export_preset()
  private selected_export_fps: ExportFps = ExportFps.Fps30
  private selected_keyframe_reduction: KeyframeReduction = KeyframeReduction.None
  private dom_download_settings_popup: HTMLElement | null = null
  private dom_download_settings_toggle: HTMLButtonElement | null = null
  private dom_download_settings_panel: HTMLElement | null = null
  private dom_bone_naming_section: HTMLElement | null = null
  private dom_bone_naming_group: HTMLElement | null = null
  private dom_export_contents_group: HTMLElement | null = null
  private dom_export_format_group: HTMLElement | null = null
  private dom_fbx_preset_section: HTMLElement | null = null
  private dom_fbx_preset_group: HTMLElement | null = null
  private dom_fps_group: HTMLElement | null = null
  private dom_keyframe_reduction_group: HTMLElement | null = null

  constructor () {
    super()
    this.initialize_dom_elements()
    this.restore_persisted_preferences()
    this.sync_all_radio_inputs()
    this.update_fbx_preset_ui_visibility()
    this.add_event_listeners()
  }

  private restore_persisted_preferences (): void {
    try {
      if (typeof localStorage === 'undefined') return
      const raw = localStorage.getItem(DOWNLOAD_SETTINGS_STORAGE_KEY)
      if (raw === null) return
      const parsed = JSON.parse(raw) as Partial<Record<string, string>>
      if (parsed.bone_naming_structure !== undefined && this.is_bone_naming_structure(parsed.bone_naming_structure)) {
        this.selected_bone_naming_structure = parsed.bone_naming_structure
      }
      if (parsed.export_contents !== undefined && this.is_export_contents(parsed.export_contents)) {
        this.selected_export_contents = parsed.export_contents
      }
      if (parsed.export_format !== undefined && this.is_export_format(parsed.export_format)) {
        this.selected_export_format = parsed.export_format
      }
      if (parsed.fbx_export_preset !== undefined && this.is_fbx_export_preset(parsed.fbx_export_preset)) {
        this.selected_fbx_export_preset = parsed.fbx_export_preset
      }
      if (parsed.export_fps !== undefined && Object.values(ExportFps).includes(parsed.export_fps as ExportFps)) {
        this.selected_export_fps = parsed.export_fps as ExportFps
      }
      if (parsed.keyframe_reduction !== undefined && Object.values(KeyframeReduction).includes(parsed.keyframe_reduction as KeyframeReduction)) {
        this.selected_keyframe_reduction = parsed.keyframe_reduction as KeyframeReduction
      }
    } catch {
      // ignore invalid stored settings
    }
  }

  private persist_preferences (): void {
    try {
      if (typeof localStorage === 'undefined') return
      localStorage.setItem(DOWNLOAD_SETTINGS_STORAGE_KEY, JSON.stringify({
        bone_naming_structure: this.selected_bone_naming_structure,
        export_contents: this.selected_export_contents,
        export_format: this.selected_export_format,
        fbx_export_preset: this.selected_fbx_export_preset,
        export_fps: this.selected_export_fps,
        keyframe_reduction: this.selected_keyframe_reduction
      }))
    } catch {
      // ignore storage errors
    }
  }

  private sync_all_radio_inputs (): void {
    this.set_radio_group_value(this.dom_bone_naming_group, 'bone-naming-structure', this.selected_bone_naming_structure)
    this.set_radio_group_value(this.dom_export_contents_group, 'export-contents', this.selected_export_contents)
    this.set_radio_group_value(this.dom_export_format_group, 'export-format', this.selected_export_format)
    this.set_radio_group_value(this.dom_fbx_preset_group, 'fbx-export-preset', this.selected_fbx_export_preset)
    this.set_radio_group_value(this.dom_fps_group, 'export-fps', this.selected_export_fps)
    this.set_radio_group_value(this.dom_keyframe_reduction_group, 'keyframe-reduction', this.selected_keyframe_reduction)
  }

  public bone_naming_structure (): BoneNamingStructure {
    return this.selected_bone_naming_structure
  }

  public export_contents (): ExportContents {
    return this.selected_export_contents
  }

  public export_format (): ExportFormat {
    return this.selected_export_format
  }

  public fbx_export_preset (): FbxExportPreset {
    return this.selected_fbx_export_preset
  }

  public export_fps (): number {
    const parsed = Number(this.selected_export_fps)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 30
  }

  public export_fps_option (): ExportFps {
    return this.selected_export_fps
  }

  public set_export_fps (fps: ExportFps): void {
    this.selected_export_fps = fps
    this.set_radio_group_value(this.dom_fps_group, 'export-fps', fps)
    this.persist_preferences()
  }

  public keyframe_reduction (): KeyframeReduction {
    return this.selected_keyframe_reduction
  }

  public set_keyframe_reduction (mode: KeyframeReduction): void {
    this.selected_keyframe_reduction = mode
    this.set_radio_group_value(this.dom_keyframe_reduction_group, 'keyframe-reduction', mode)
    this.persist_preferences()
  }

  public set_export_format (format: ExportFormat): void {
    this.selected_export_format = format
    this.set_radio_group_value(this.dom_export_format_group, 'export-format', format)
    this.update_fbx_preset_ui_visibility()
    this.persist_preferences()
  }

  public set_export_contents (contents: ExportContents): void {
    this.selected_export_contents = contents
    this.set_radio_group_value(this.dom_export_contents_group, 'export-contents', contents)
    this.persist_preferences()
  }

  public set_bone_naming_structure (structure: BoneNamingStructure): void {
    this.selected_bone_naming_structure = structure
    this.set_radio_group_value(this.dom_bone_naming_group, 'bone-naming-structure', structure)
    this.persist_preferences()
  }

  public set_fbx_export_preset (preset: FbxExportPreset): void {
    this.selected_fbx_export_preset = preset
    this.set_radio_group_value(this.dom_fbx_preset_group, 'fbx-export-preset', preset)
    this.persist_preferences()
  }

  // The download settings popup is available for all skeleton types. The bone naming
  // options only apply to the human skeleton, so that section is shown/hidden here while
  // user preferences for format/FPS/skin/reduction are preserved across character switches.
  public update_download_settings_ui_visibility (skeleton_type: SkeletonType): void {
    this.sync_all_radio_inputs()

    const is_human_skeleton = skeleton_type === SkeletonType.Human

    // Only the bone naming section is human-only; the popup itself is always available.
    if (this.dom_bone_naming_section !== null) {
      this.dom_bone_naming_section.style.display = is_human_skeleton ? '' : 'none'
    }

    this.update_fbx_preset_ui_visibility()
  }

  private initialize_dom_elements (): void {
    this.dom_download_settings_popup = document.querySelector('#download-settings-popup')
    this.dom_download_settings_toggle = document.querySelector('#download-settings-toggle')
    this.dom_download_settings_panel = document.querySelector('#download-settings')
    this.dom_bone_naming_section = document.querySelector('#download-bone-naming-section')
    this.dom_bone_naming_group = document.querySelector('#download-bone-naming-group')
    this.dom_export_contents_group = document.querySelector('#download-export-contents-group')
    this.dom_export_format_group = document.querySelector('#download-export-format-group')
    this.dom_fbx_preset_section = document.querySelector('#download-fbx-preset-section')
    this.dom_fbx_preset_group = document.querySelector('#download-fbx-preset-group')
    this.dom_fps_group = document.querySelector('#download-fps-group')
    this.dom_keyframe_reduction_group = document.querySelector('#download-keyframe-reduction-group')
  }

  private add_event_listeners (): void {
    this.dom_download_settings_toggle?.addEventListener('click', () => {
      this.set_popup_visibility(this.dom_download_settings_panel?.hidden !== false)
    })

    document.addEventListener('click', (event: MouseEvent) => {
      if (this.dom_download_settings_panel?.hidden !== false) {
        return
      }

      const clicked_element = event.target as Node | null
      if (clicked_element === null) {
        return
      }

      if (this.dom_download_settings_popup?.contains(clicked_element) !== true) {
        this.set_popup_visibility(false)
      }
    })

    document.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        this.set_popup_visibility(false)
      }
    })

    this.dom_bone_naming_group?.addEventListener('change', (event: Event) => {
      const selected_radio = event.target as HTMLInputElement | null

      if (selected_radio === null || selected_radio.name !== 'bone-naming-structure') {
        return
      }

      if (this.is_bone_naming_structure(selected_radio.value)) {
        this.selected_bone_naming_structure = selected_radio.value
      } else {
        this.selected_bone_naming_structure = this.get_default_bone_naming_structure()
      }

      this.persist_preferences()
      this.dispatchEvent(new CustomEvent('bone-naming-structure-changed', {
        detail: { boneNamingStructure: this.selected_bone_naming_structure }
      }))
    })

    this.dom_export_contents_group?.addEventListener('change', (event: Event) => {
      const selected_radio = event.target as HTMLInputElement | null

      if (selected_radio === null || selected_radio.name !== 'export-contents') {
        return
      }

      if (this.is_export_contents(selected_radio.value)) {
        this.selected_export_contents = selected_radio.value
      } else {
        this.selected_export_contents = this.get_default_export_contents()
      }

      this.persist_preferences()
      this.dispatchEvent(new CustomEvent('export-contents-changed', {
        detail: { exportContents: this.selected_export_contents }
      }))
    })

    this.dom_export_format_group?.addEventListener('change', (event: Event) => {
      const selected_radio = event.target as HTMLInputElement | null

      if (selected_radio === null || selected_radio.name !== 'export-format') {
        return
      }

      if (this.is_export_format(selected_radio.value)) {
        this.selected_export_format = selected_radio.value
      } else {
        this.selected_export_format = this.get_default_export_format()
      }

      this.persist_preferences()
      this.dispatchEvent(new CustomEvent('export-format-changed', {
        detail: { exportFormat: this.selected_export_format }
      }))

      this.update_fbx_preset_ui_visibility()
    })

    this.dom_fbx_preset_group?.addEventListener('change', (event: Event) => {
      const selected_radio = event.target as HTMLInputElement | null

      if (selected_radio === null || selected_radio.name !== 'fbx-export-preset') {
        return
      }

      if (this.is_fbx_export_preset(selected_radio.value)) {
        this.selected_fbx_export_preset = selected_radio.value
      } else {
        this.selected_fbx_export_preset = this.get_default_fbx_export_preset()
      }

      this.persist_preferences()
      this.dispatchEvent(new CustomEvent('fbx-export-preset-changed', {
        detail: { fbxExportPreset: this.selected_fbx_export_preset }
      }))
    })

    this.dom_fps_group?.addEventListener('change', (event: Event) => {
      const selected_radio = event.target as HTMLInputElement | null
      if (selected_radio === null || selected_radio.name !== 'export-fps') {
        return
      }
      if (Object.values(ExportFps).includes(selected_radio.value as ExportFps)) {
        this.selected_export_fps = selected_radio.value as ExportFps
        this.persist_preferences()
      }
    })

    this.dom_keyframe_reduction_group?.addEventListener('change', (event: Event) => {
      const selected_radio = event.target as HTMLInputElement | null
      if (selected_radio === null || selected_radio.name !== 'keyframe-reduction') {
        return
      }
      if (Object.values(KeyframeReduction).includes(selected_radio.value as KeyframeReduction)) {
        this.selected_keyframe_reduction = selected_radio.value as KeyframeReduction
        this.persist_preferences()
      }
    })
  }

  private update_fbx_preset_ui_visibility (): void {
    if (this.dom_fbx_preset_section === null) {
      return
    }

    const should_show_fbx_preset = this.selected_export_format === ExportFormat.FBX
    this.dom_fbx_preset_section.hidden = !should_show_fbx_preset
  }

  private set_popup_visibility (is_visible: boolean): void {
    if (this.dom_download_settings_panel !== null) {
      this.dom_download_settings_panel.hidden = !is_visible
    }

    if (this.dom_download_settings_toggle !== null) {
      this.dom_download_settings_toggle.setAttribute('aria-expanded', is_visible ? 'true' : 'false')
    }
  }

  private set_radio_group_value (group: HTMLElement | null, name: string, value: string): void {
    const option_radio = group?.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`)
    if (option_radio !== null && option_radio !== undefined) {
      option_radio.checked = true
    }
  }

  private is_bone_naming_structure (value: string): value is BoneNamingStructure {
    return Object.values(BoneNamingStructure).includes(value as BoneNamingStructure)
  }

  private is_export_contents (value: string): value is ExportContents {
    return Object.values(ExportContents).includes(value as ExportContents)
  }

  private is_export_format (value: string): value is ExportFormat {
    return Object.values(ExportFormat).includes(value as ExportFormat)
  }

  private is_fbx_export_preset (value: string): value is FbxExportPreset {
    return Object.values(FbxExportPreset).includes(value as FbxExportPreset)
  }

  private get_default_fbx_export_preset (): FbxExportPreset {
    return this.get_first_enum_value(FbxExportPreset)
  }

  private get_default_bone_naming_structure (): BoneNamingStructure {
    return ProModeManager.getInstance().is_pro()
      ? BoneNamingStructure.Default
      : BoneNamingStructure.Mixamo
  }

  private get_default_export_contents (): ExportContents {
    return this.get_first_enum_value(ExportContents)
  }

  private get_default_export_format (): ExportFormat {
    return ProModeManager.getInstance().is_pro()
      ? ExportFormat.GLB
      : ExportFormat.FBX
  }

  private get_first_enum_value<T extends string> (enum_object: Record<string, T>): T {
    const enum_values = Object.values(enum_object)
    if (enum_values.length === 0) {
      throw new Error('Enum has no values')
    }

    return enum_values[0]
  }
}
