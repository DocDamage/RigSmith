import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import {
  AnimationExtractionService,
  type ExtractedClipEntry,
  type LoadedAnimatedCharacter
} from './AnimationExtractionService.ts'
import { UniversalClipRetargeter } from './UniversalClipRetargeter.ts'
import { SkeletonType } from '../../enums/SkeletonType.ts'
import { RigConfig } from '../../RigConfig.ts'
import { ProModeManager } from '../../ProModeManager.ts'
import {
  ExportContents,
  ExportFormat,
  FbxExportPreset,
  KeyframeReduction
} from '../export-to-file/DownloadSettings.ts'
import { type SavedNativeAnimationRecord } from './SavedNativeAnimationsStore.ts'

export interface AnimationExtractorOptions {
  default_target_skeleton: SkeletonType
  static_root_path: string
  initial_file?: File
  on_saved_to_library?: (target_skeleton: SkeletonType, records: SavedNativeAnimationRecord[]) => void
}

/**
 * Interactive modal for extracting animations from any animated character
 * (humanoid or non-humanoid/creature) in .GLB, .GLTF, .FBX, or .ZIP format.
 * Supports direct skeleton/clip export for arbitrary rigs and retarget-to-native
 * library saving across all 9 Mesh2Motion rig templates.
 */
export class AnimationExtractorModal {
  private overlay: HTMLElement | null = null
  private loaded_character: LoadedAnimatedCharacter | null = null
  private target_skeleton_type: SkeletonType
  private target_bones: THREE.Bone[] = []
  private bone_mapping: Map<string, string> = new Map()
  private selected_clip_ids: Set<string> = new Set()
  private custom_clip_names: Map<string, string> = new Map()
  private clip_trim_ranges: Map<string, { start: number, end: number }> = new Map()
  private active_clip_id: string | null = null
  private active_mode: 'library' | 'direct' = 'library'
  private is_preview_playing: boolean = true
  private preview_time: number = 0
  private is_scrubbing: boolean = false

  // Mini 3D preview state
  private preview_renderer: THREE.WebGLRenderer | null = null
  private preview_scene: THREE.Scene | null = null
  private preview_camera: THREE.PerspectiveCamera | null = null
  private preview_controls: OrbitControls | null = null
  private preview_mixer: THREE.AnimationMixer | null = null
  private preview_action: THREE.AnimationAction | null = null
  private preview_skeleton_helper: THREE.SkeletonHelper | null = null
  private preview_raf: number | null = null
  private preview_clock = new THREE.Clock()

  constructor (private readonly options: AnimationExtractorOptions) {
    this.target_skeleton_type = options.default_target_skeleton !== SkeletonType.None
      ? options.default_target_skeleton
      : SkeletonType.Human
  }

  public open (): void {
    const existing = document.getElementById('mx-extractor-modal-overlay')
    existing?.remove()

    const overlay = document.createElement('div')
    overlay.id = 'mx-extractor-modal-overlay'
    overlay.className = 'mx-modal-overlay'
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.setAttribute('aria-labelledby', 'mx-extractor-title')

    const rig_options = RigConfig.all.map((rig) => {
      const selected = rig.skeleton_type === this.target_skeleton_type ? 'selected' : ''
      return `<option value="${rig.skeleton_type}" ${selected}>${rig.rig_display_name}</option>`
    }).join('')

    overlay.innerHTML = `
      <div class="mx-modal-card mx-extractor-card">
        <div class="mx-modal-header">
          <div>
            <h2 id="mx-extractor-title">Extract Animations from Character</h2>
            <p class="mx-download-modal-sub">Supports humanoid &amp; creature characters (.FBX, .GLB, .GLTF, .ZIP)</p>
          </div>
          <button type="button" class="mx-modal-close" aria-label="Close modal">&times;</button>
        </div>

        <div class="mx-modal-body mx-extractor-body">
          <!-- Upload Stage -->
          <div id="mx-ext-upload-stage">
            <label id="mx-ext-dropzone" class="mx-upload-dropzone" for="mx-ext-file-input">
              <div class="mx-upload-icon">
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
              </div>
              <div class="mx-upload-headline">Drop an animated character file here</div>
              <div class="mx-upload-sub">or click to browse (.FBX, .GLB, .GLTF, .ZIP with textures/BIN/DAE)</div>
              <div class="mx-upload-formats">Works with Mixamo, Unreal, Blender, Sketchfab, quadrupeds, birds, dragons, spiders, or custom rigs</div>
            </label>
            <input id="mx-ext-file-input" type="file" accept=".glb,.gltf,.fbx,.zip" style="display: none;" />
          </div>

          <!-- Workspace Stage (after load) -->
          <div id="mx-ext-workspace" class="mx-extractor-workspace" hidden>
            <div class="mx-ext-left">
              <div class="mx-ext-preview-wrap">
                <div id="mx-ext-preview-canvas-host" class="mx-ext-preview-host"></div>
                <div class="mx-ext-preview-toolbar">
                  <span id="mx-ext-char-summary" class="mx-ext-char-summary">0 bones</span>
                  <label class="styled-checkbox" style="margin:0; font-size:11px;">
                    <input type="checkbox" id="mx-ext-show-skeleton" checked />
                    <span>Show Bones</span>
                  </label>
                  <button type="button" id="mx-ext-change-file" class="mx-btn mx-btn-ghost" style="height:24px; font-size:11px !important;">Change File</button>
                </div>
                <div class="mx-ext-player-bar">
                  <button type="button" id="mx-ext-play-pause" class="secondary-button mx-ext-mini-btn" title="Play / Pause">⏸</button>
                  <input type="range" id="mx-ext-scrubber" min="0" max="1" step="0.01" value="0" aria-label="Timeline scrubber" />
                  <span id="mx-ext-time-label" class="mx-ext-time-label">0.00s / 0.00s</span>
                </div>
                <div class="mx-ext-orient-trim-bar">
                  <div class="mx-ext-orient-group" title="Fix source character orientation (e.g. Z-up or backwards)">
                    <span>Orient:</span>
                    <button type="button" id="mx-ext-rot-x" class="secondary-button mx-ext-mini-btn">X90</button>
                    <button type="button" id="mx-ext-rot-y" class="secondary-button mx-ext-mini-btn">Y90</button>
                    <button type="button" id="mx-ext-rot-z" class="secondary-button mx-ext-mini-btn">Z90</button>
                    <button type="button" id="mx-ext-rot-reset" class="secondary-button mx-ext-mini-btn">Reset</button>
                  </div>
                  <div class="mx-ext-trim-group" title="Trim active clip start and end time in seconds">
                    <span>Trim:</span>
                    <input type="number" id="mx-ext-trim-start" step="0.05" min="0" value="0" aria-label="Trim start seconds" />
                    <button type="button" id="mx-ext-set-start" class="secondary-button mx-ext-mini-btn" title="Set trim start to current time">In</button>
                    <span>–</span>
                    <input type="number" id="mx-ext-trim-end" step="0.05" min="0" value="0" aria-label="Trim end seconds" />
                    <button type="button" id="mx-ext-set-end" class="secondary-button mx-ext-mini-btn" title="Set trim end to current time">Out</button>
                  </div>
                </div>
              </div>

              <div class="mx-ext-clips-header">
                <span id="mx-ext-clips-count">0 Clips</span>
                <div style="display:flex; gap:6px;">
                  <button type="button" id="mx-ext-select-all" class="secondary-button" style="height:26px; font-size:11px;">Select All</button>
                </div>
              </div>
              <div id="mx-ext-clips-list" class="mx-ext-clips-list"></div>
            </div>

            <div class="mx-ext-right">
              <div class="mx-ext-mode-tabs" role="tablist">
                <button type="button" id="mx-ext-tab-library" class="mx-ext-mode-tab is-active" role="tab" aria-selected="true">Save to App Library</button>
                <button type="button" id="mx-ext-tab-direct" class="mx-ext-mode-tab" role="tab" aria-selected="false">Direct Export (Any Rig)</button>
              </div>

              <!-- Pane A: Retarget & Save as Native Animations -->
              <div id="mx-ext-pane-library" class="mx-ext-pane">
                <p class="mx-step-hint">
                  Map the character's bones onto any Mesh2Motion rig (humanoid or creature) and save the extracted animations permanently in the app.
                </p>

                <div class="mx-dl-field">
                  <label for="mx-ext-target-rig">Target Rig Template</label>
                  <select id="mx-ext-target-rig">${rig_options}</select>
                </div>

                <div class="mx-ext-map-summary-row">
                  <span id="mx-ext-map-summary" class="mx-ext-map-summary">0 bones mapped</span>
                  <button type="button" id="mx-ext-automap-btn" class="secondary-button" style="height:26px; font-size:11px;">Auto-Map</button>
                </div>

                <div class="mx-step-pro-bar">
                  ${ProModeManager.render_step_pro_toggle_markup('Bone Mapping Editor', 'Inspect and customize individual bone mappings')}
                </div>

                <div id="mx-ext-bone-map-editor" class="mx-ext-bone-map-editor mx-pro-only">
                  <div class="mx-ext-bone-map-actions">
                    <button type="button" id="mx-ext-clearmap-btn" class="secondary-button" style="height:24px; font-size:11px;">Clear All</button>
                  </div>
                  <div id="mx-ext-bone-map-rows" class="mx-ext-bone-map-rows"></div>
                </div>

                <div class="mx-dl-field">
                  <label for="mx-ext-tags">Tags (comma-separated)</label>
                  <input id="mx-ext-tags" type="text" value="extracted, custom" />
                </div>

                <button type="button" id="mx-ext-save-library-btn" class="mx-finish-to-studio-btn">
                  Extract &amp; Save to Native Library
                </button>
              </div>

              <!-- Pane B: Direct Export (works on ANY rig topology) -->
              <div id="mx-ext-pane-direct" class="mx-ext-pane" hidden>
                <p class="mx-step-hint">
                  Export the selected clips directly from this character with its original skeleton — no rig template or bone mapping required.
                </p>

                <div class="mx-dl-field">
                  <label for="mx-ext-dl-format">Format</label>
                  <select id="mx-ext-dl-format">
                    <option value="fbx-unreal">FBX Binary (.fbx)</option>
                    <option value="fbx-unity">FBX for Unity (.fbx)</option>
                    <option value="glb">GLB / glTF Binary (.glb)</option>
                  </select>
                </div>

                <div class="mx-dl-field">
                  <label for="mx-ext-dl-contents">Contents</label>
                  <select id="mx-ext-dl-contents">
                    <option value="${ExportContents.Skeleton}">Animations + Skeleton Only</option>
                    <option value="${ExportContents.Full}">Full Character + Animations</option>
                  </select>
                </div>

                <div class="mx-dl-field">
                  <label for="mx-ext-dl-fps">Frames Per Second</label>
                  <select id="mx-ext-dl-fps">
                    <option value="24">24</option>
                    <option value="30" selected>30</option>
                    <option value="60">60</option>
                  </select>
                </div>

                <div class="mx-dl-field">
                  <label for="mx-ext-dl-reduction">Keyframe Reduction</label>
                  <select id="mx-ext-dl-reduction">
                    <option value="${KeyframeReduction.None}">None</option>
                    <option value="${KeyframeReduction.Uniform}">Uniform</option>
                    <option value="${KeyframeReduction.Keyframes}">Keyframes</option>
                  </select>
                </div>

                <label class="styled-checkbox" style="font-size:12px;">
                  <input type="checkbox" id="mx-ext-dl-separate" />
                  <span>Download each selected clip as a separate file</span>
                </label>

                <button type="button" id="mx-ext-direct-download-btn" class="mx-finish-to-studio-btn">
                  Download Extracted Clips
                </button>
              </div>
            </div>
          </div>

          <div id="mx-ext-status" class="mx-upload-status" hidden></div>
        </div>
      </div>
    `

    document.body.appendChild(overlay)
    this.overlay = overlay
    ProModeManager.getInstance().bind_toggle_controls(overlay)
    this.wire_events()

    if (this.options.initial_file !== undefined) {
      void this.handle_file(this.options.initial_file)
    }
  }

  public close (): void {
    this.dispose_preview()
    this.overlay?.remove()
    this.overlay = null
    document.removeEventListener('keydown', this.on_escape_key)
  }

  private readonly on_escape_key = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      this.close()
    }
  }

  private wire_events (): void {
    if (this.overlay === null) return

    document.addEventListener('keydown', this.on_escape_key)
    this.overlay.addEventListener('click', (e) => {
      if (e.target === this.overlay) this.close()
    })
    this.overlay.querySelector('.mx-modal-close')?.addEventListener('click', () => { this.close() })

    const file_input = this.overlay.querySelector<HTMLInputElement>('#mx-ext-file-input')
    const dropzone = this.overlay.querySelector<HTMLElement>('#mx-ext-dropzone')

    file_input?.addEventListener('change', () => {
      const f = file_input.files?.[0]
      if (f !== undefined) {
        void this.handle_file(f)
      }
    })

    dropzone?.addEventListener('dragover', (e) => {
      e.preventDefault()
      dropzone.classList.add('drag-over')
    })
    dropzone?.addEventListener('dragleave', () => {
      dropzone.classList.remove('drag-over')
    })
    dropzone?.addEventListener('drop', (e) => {
      e.preventDefault()
      dropzone.classList.remove('drag-over')
      const f = e.dataTransfer?.files[0]
      if (f !== undefined) {
        void this.handle_file(f)
      }
    })

    this.overlay.querySelector('#mx-ext-change-file')?.addEventListener('click', () => {
      file_input?.click()
    })

    this.overlay.querySelector('#mx-ext-tab-library')?.addEventListener('click', () => {
      this.switch_mode('library')
    })
    this.overlay.querySelector('#mx-ext-tab-direct')?.addEventListener('click', () => {
      this.switch_mode('direct')
    })

    this.overlay.querySelector('#mx-ext-show-skeleton')?.addEventListener('change', (e) => {
      if (this.preview_skeleton_helper !== null) {
        this.preview_skeleton_helper.visible = (e.target as HTMLInputElement).checked
      }
    })

    // Preview player & scrubber
    this.overlay.querySelector('#mx-ext-play-pause')?.addEventListener('click', () => {
      this.is_preview_playing = !this.is_preview_playing
      const btn = this.overlay?.querySelector<HTMLElement>('#mx-ext-play-pause')
      if (btn !== null && btn !== undefined) {
        btn.textContent = this.is_preview_playing ? '⏸' : '▶'
      }
    })

    const scrubber = this.overlay.querySelector<HTMLInputElement>('#mx-ext-scrubber')
    scrubber?.addEventListener('pointerdown', () => { this.is_scrubbing = true })
    scrubber?.addEventListener('pointerup', () => { this.is_scrubbing = false })
    scrubber?.addEventListener('input', () => {
      const t = Number(scrubber.value)
      if (!Number.isFinite(t)) return
      this.preview_time = t
      this.preview_mixer?.setTime(t)
      this.update_time_label()
    })

    // Source orientation buttons
    const rotate_source = (axis: 'x' | 'y' | 'z'): void => {
      if (this.loaded_character === null) return
      const angle = Math.PI / 2
      if (axis === 'x') this.loaded_character.scene.rotation.x += angle
      if (axis === 'y') this.loaded_character.scene.rotation.y += angle
      if (axis === 'z') this.loaded_character.scene.rotation.z += angle
      this.loaded_character.scene.updateMatrixWorld(true)
    }
    this.overlay.querySelector('#mx-ext-rot-x')?.addEventListener('click', () => { rotate_source('x') })
    this.overlay.querySelector('#mx-ext-rot-y')?.addEventListener('click', () => { rotate_source('y') })
    this.overlay.querySelector('#mx-ext-rot-z')?.addEventListener('click', () => { rotate_source('z') })
    this.overlay.querySelector('#mx-ext-rot-reset')?.addEventListener('click', () => {
      if (this.loaded_character === null) return
      this.loaded_character.scene.rotation.set(0, 0, 0)
      this.loaded_character.scene.updateMatrixWorld(true)
    })

    // Trim controls
    const trim_start_input = this.overlay.querySelector<HTMLInputElement>('#mx-ext-trim-start')
    const trim_end_input = this.overlay.querySelector<HTMLInputElement>('#mx-ext-trim-end')
    const commit_trim = (): void => {
      if (this.active_clip_id === null || this.loaded_character === null) return
      const clip = this.loaded_character.clips.find(c => c.id === this.active_clip_id)
      if (clip === undefined) return
      const s = Math.max(0, Math.min(Number(trim_start_input?.value ?? 0), clip.duration - 0.02))
      const e = Math.max(s + 0.02, Math.min(Number(trim_end_input?.value ?? clip.duration), clip.duration))
      this.clip_trim_ranges.set(this.active_clip_id, { start: s, end: e })
    }
    trim_start_input?.addEventListener('change', commit_trim)
    trim_end_input?.addEventListener('change', commit_trim)
    this.overlay.querySelector('#mx-ext-set-start')?.addEventListener('click', () => {
      if (trim_start_input !== null && trim_start_input !== undefined) {
        trim_start_input.value = this.preview_time.toFixed(2)
        commit_trim()
      }
    })
    this.overlay.querySelector('#mx-ext-set-end')?.addEventListener('click', () => {
      if (trim_end_input !== null && trim_end_input !== undefined) {
        trim_end_input.value = this.preview_time.toFixed(2)
        commit_trim()
      }
    })

    this.overlay.querySelector('#mx-ext-select-all')?.addEventListener('click', () => {
      if (this.loaded_character === null) return
      const all_selected = this.loaded_character.clips.every(c => this.selected_clip_ids.has(c.id))
      if (all_selected) {
        this.selected_clip_ids.clear()
      } else {
        this.loaded_character.clips.forEach(c => { this.selected_clip_ids.add(c.id) })
      }
      this.render_clips_list()
    })

    this.overlay.querySelector('#mx-ext-target-rig')?.addEventListener('change', (e) => {
      this.target_skeleton_type = (e.target as HTMLSelectElement).value as SkeletonType
      void this.refresh_target_rig_and_automap()
    })

    this.overlay.querySelector('#mx-ext-automap-btn')?.addEventListener('click', () => {
      this.run_auto_map()
    })

    this.overlay.querySelector('#mx-ext-clearmap-btn')?.addEventListener('click', () => {
      this.bone_mapping.clear()
      this.render_bone_mapping_editor()
    })

    this.overlay.querySelector('#mx-ext-save-library-btn')?.addEventListener('click', () => {
      void this.handle_save_to_library()
    })

    this.overlay.querySelector('#mx-ext-direct-download-btn')?.addEventListener('click', () => {
      void this.handle_direct_download()
    })
  }

  private switch_mode (mode: 'library' | 'direct'): void {
    this.active_mode = mode
    if (this.overlay === null) return

    const tab_lib = this.overlay.querySelector('#mx-ext-tab-library')
    const tab_dir = this.overlay.querySelector('#mx-ext-tab-direct')
    const pane_lib = this.overlay.querySelector<HTMLElement>('#mx-ext-pane-library')
    const pane_dir = this.overlay.querySelector<HTMLElement>('#mx-ext-pane-direct')

    tab_lib?.classList.toggle('is-active', mode === 'library')
    tab_dir?.classList.toggle('is-active', mode === 'direct')
    tab_lib?.setAttribute('aria-selected', String(mode === 'library'))
    tab_dir?.setAttribute('aria-selected', String(mode === 'direct'))

    if (pane_lib !== null) pane_lib.hidden = mode !== 'library'
    if (pane_dir !== null) pane_dir.hidden = mode !== 'direct'
  }

  private set_status (message: string | null, is_error: boolean = false): void {
    const el = this.overlay?.querySelector<HTMLElement>('#mx-ext-status')
    if (el === null || el === undefined) return
    if (message === null) {
      el.hidden = true
      el.textContent = ''
      el.classList.remove('is-error')
      return
    }
    el.hidden = false
    el.textContent = message
    el.classList.toggle('is-error', is_error)
  }

  private async handle_file (file: File): Promise<void> {
    this.set_status(`Reading "${file.name}"…`)
    try {
      const loaded = await AnimationExtractionService.load_animated_character(file)
      this.loaded_character = loaded
      this.selected_clip_ids = new Set(loaded.clips.map(c => c.id))
      this.custom_clip_names = new Map(loaded.clips.map(c => [c.id, c.name]))
      this.clip_trim_ranges = new Map(loaded.clips.map(c => [c.id, { start: 0, end: c.duration }]))
      this.active_clip_id = loaded.clips[0]?.id ?? null

      const upload_stage = this.overlay?.querySelector<HTMLElement>('#mx-ext-upload-stage')
      const workspace = this.overlay?.querySelector<HTMLElement>('#mx-ext-workspace')
      if (upload_stage !== null && upload_stage !== undefined) upload_stage.hidden = true
      if (workspace !== null && workspace !== undefined) workspace.hidden = false

      const summary_el = this.overlay?.querySelector<HTMLElement>('#mx-ext-char-summary')
      if (summary_el !== null && summary_el !== undefined) {
        summary_el.textContent = `${loaded.bones.length} bones • ${loaded.clips.length} clip${loaded.clips.length === 1 ? '' : 's'}`
      }

      this.init_preview_scene(loaded)
      this.render_clips_list()
      if (this.active_clip_id !== null) {
        this.play_preview_clip(this.active_clip_id)
      }

      await this.refresh_target_rig_and_automap()
      this.set_status(null)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.set_status(msg, true)
    }
  }

  private async refresh_target_rig_and_automap (): Promise<void> {
    if (this.loaded_character === null) return
    try {
      const { bones } = await AnimationExtractionService.load_target_rig_armature(
        this.target_skeleton_type,
        this.options.static_root_path
      )
      this.target_bones = bones
      this.run_auto_map()
    } catch (error) {
      console.warn('Could not load target rig for auto-mapping:', error)
    }
  }

  private run_auto_map (): void {
    if (this.loaded_character === null || this.target_bones.length === 0) return
    const { mapping } = UniversalClipRetargeter.auto_map_bones(
      this.target_bones,
      this.loaded_character.bones
    )
    this.bone_mapping = mapping
    this.render_bone_mapping_editor()
  }

  private render_bone_mapping_editor (): void {
    const summary_el = this.overlay?.querySelector<HTMLElement>('#mx-ext-map-summary')
    if (summary_el !== null && summary_el !== undefined) {
      summary_el.textContent = `${this.bone_mapping.size} / ${this.target_bones.length} target bones mapped`
    }

    const rows_container = this.overlay?.querySelector<HTMLElement>('#mx-ext-bone-map-rows')
    if (rows_container === null || rows_container === undefined || this.loaded_character === null) {
      return
    }

    const source_names = this.loaded_character.bones
      .map(b => b.name)
      .sort((a, b) => a.localeCompare(b))

    rows_container.innerHTML = this.target_bones
      .filter(b => b.name.toLowerCase() !== 'root')
      .map((tb) => {
        const mapped = this.bone_mapping.get(tb.name) ?? ''
        const opts = ['<option value="">-- Unmapped --</option>'].concat(
          source_names.map((sn) => {
            const sel = sn === mapped ? 'selected' : ''
            return `<option value="${this.escape_attr(sn)}" ${sel}>${this.escape_html(sn)}</option>`
          })
        ).join('')
        return `
          <div class="mx-ext-map-row">
            <span class="mx-ext-map-target" title="${this.escape_attr(tb.name)}">${this.escape_html(tb.name)}</span>
            <select class="mx-ext-map-select" data-target-bone="${this.escape_attr(tb.name)}">${opts}</select>
          </div>
        `
      }).join('')

    rows_container.querySelectorAll<HTMLSelectElement>('.mx-ext-map-select').forEach((select) => {
      select.addEventListener('change', () => {
        const target_bone = select.dataset.targetBone
        if (target_bone === undefined) return
        if (select.value === '') {
          this.bone_mapping.delete(target_bone)
        } else {
          this.bone_mapping.set(target_bone, select.value)
        }
        if (summary_el !== null && summary_el !== undefined) {
          summary_el.textContent = `${this.bone_mapping.size} / ${this.target_bones.length} target bones mapped`
        }
      })
    })
  }

  private render_clips_list (): void {
    const list_el = this.overlay?.querySelector<HTMLElement>('#mx-ext-clips-list')
    const count_el = this.overlay?.querySelector<HTMLElement>('#mx-ext-clips-count')
    if (list_el === null || list_el === undefined || this.loaded_character === null) return

    const clips = this.loaded_character.clips
    if (count_el !== null && count_el !== undefined) {
      count_el.textContent = `${this.selected_clip_ids.size} / ${clips.length} Selected`
    }

    list_el.innerHTML = clips.map((entry) => {
      const checked = this.selected_clip_ids.has(entry.id) ? 'checked' : ''
      const is_playing = entry.id === this.active_clip_id ? 'is-playing' : ''
      const name_val = this.custom_clip_names.get(entry.id) ?? entry.name
      return `
        <div class="mx-ext-clip-row ${is_playing}" data-clip-id="${this.escape_attr(entry.id)}">
          <input type="checkbox" class="mx-ext-clip-check" data-clip-id="${this.escape_attr(entry.id)}" ${checked} />
          <input type="text" class="mx-ext-clip-name-input" data-clip-id="${this.escape_attr(entry.id)}" value="${this.escape_attr(name_val)}" aria-label="Clip name" />
          <span class="mx-ext-clip-meta">${entry.duration.toFixed(2)}s • ${entry.track_count}t</span>
          <button type="button" class="secondary-button mx-ext-clip-play" data-clip-id="${this.escape_attr(entry.id)}" title="Preview clip">▶</button>
        </div>
      `
    }).join('')

    list_el.querySelectorAll<HTMLInputElement>('.mx-ext-clip-check').forEach((cb) => {
      cb.addEventListener('change', () => {
        const id = cb.dataset.clipId
        if (id === undefined) return
        if (cb.checked) {
          this.selected_clip_ids.add(id)
        } else {
          this.selected_clip_ids.delete(id)
        }
        if (count_el !== null && count_el !== undefined) {
          count_el.textContent = `${this.selected_clip_ids.size} / ${clips.length} Selected`
        }
      })
    })

    list_el.querySelectorAll<HTMLInputElement>('.mx-ext-clip-name-input').forEach((inp) => {
      inp.addEventListener('input', () => {
        const id = inp.dataset.clipId
        if (id !== undefined) {
          this.custom_clip_names.set(id, inp.value)
        }
      })
    })

    list_el.querySelectorAll<HTMLButtonElement>('.mx-ext-clip-play').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.clipId
        if (id !== undefined) {
          this.play_preview_clip(id)
        }
      })
    })
  }

  private get_selected_clip_entries (): Array<{ entry: ExtractedClipEntry, custom_name: string, trim_start: number, trim_end: number }> {
    if (this.loaded_character === null) return []
    return this.loaded_character.clips
      .filter(entry => this.selected_clip_ids.has(entry.id))
      .map((entry) => {
        const trim = this.clip_trim_ranges.get(entry.id) ?? { start: 0, end: entry.duration }
        return {
          entry,
          custom_name: (this.custom_clip_names.get(entry.id) ?? entry.name).trim() || entry.name,
          trim_start: trim.start,
          trim_end: trim.end
        }
      })
  }

  private async handle_save_to_library (): Promise<void> {
    if (this.loaded_character === null) return
    const selected = this.get_selected_clip_entries()
    if (selected.length === 0) {
      this.set_status('Please select at least one animation clip.', true)
      return
    }
    if (this.bone_mapping.size === 0) {
      this.set_status('No bones matched this rig. Open Bone Mapping Editor or switch to Direct Export.', true)
      return
    }

    const tags_raw = this.overlay?.querySelector<HTMLInputElement>('#mx-ext-tags')?.value ?? 'extracted, custom'
    const tags = tags_raw.split(',').map(t => t.trim()).filter(t => t.length > 0)

    const btn = this.overlay?.querySelector<HTMLButtonElement>('#mx-ext-save-library-btn')
    if (btn !== null && btn !== undefined) btn.disabled = true
    this.set_status(`Extracting and saving ${selected.length} clip(s) onto ${this.target_skeleton_type} rig…`)

    try {
      const enriched = selected.map((item) => ({
        ...item,
        preview_frames: this.capture_clip_preview_frames(item.entry, item.trim_start, item.trim_end)
      }))

      const { records } = await AnimationExtractionService.retarget_and_save_to_native_library(
        this.loaded_character,
        enriched,
        this.target_skeleton_type,
        this.bone_mapping,
        tags,
        this.options.static_root_path
      )
      this.options.on_saved_to_library?.(this.target_skeleton_type, records)
      this.close()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.set_status(msg, true)
    } finally {
      if (btn !== null && btn !== undefined) btn.disabled = false
    }
  }

  private async handle_direct_download (): Promise<void> {
    if (this.loaded_character === null) return
    const selected = this.get_selected_clip_entries()
    if (selected.length === 0) {
      this.set_status('Please select at least one animation clip.', true)
      return
    }

    const format_val = this.overlay?.querySelector<HTMLSelectElement>('#mx-ext-dl-format')?.value ?? 'fbx-unreal'
    const format = format_val === 'glb' ? ExportFormat.GLB : ExportFormat.FBX
    const fbx_preset = format_val === 'fbx-unity' ? FbxExportPreset.Unity : FbxExportPreset.Unreal
    const contents = (this.overlay?.querySelector<HTMLSelectElement>('#mx-ext-dl-contents')?.value ?? ExportContents.Skeleton) as ExportContents
    const fps = Number(this.overlay?.querySelector<HTMLSelectElement>('#mx-ext-dl-fps')?.value ?? '30')
    const keyframe_reduction = (this.overlay?.querySelector<HTMLSelectElement>('#mx-ext-dl-reduction')?.value ?? KeyframeReduction.None) as KeyframeReduction
    const separate_files = this.overlay?.querySelector<HTMLInputElement>('#mx-ext-dl-separate')?.checked ?? false

    const btn = this.overlay?.querySelector<HTMLButtonElement>('#mx-ext-direct-download-btn')
    if (btn !== null && btn !== undefined) btn.disabled = true
    this.set_status(`Exporting ${selected.length} extracted clip(s)…`)

    try {
      await AnimationExtractionService.export_extracted_clips_directly(
        this.loaded_character,
        selected,
        {
          format,
          contents,
          fps,
          keyframe_reduction,
          fbx_preset,
          separate_files,
          base_filename: this.loaded_character.file_name.replace(/\.[^.]+$/, '')
        }
      )
      this.set_status(`Exported ${selected.length} clip(s) successfully!`)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.set_status(msg, true)
    } finally {
      if (btn !== null && btn !== undefined) btn.disabled = false
    }
  }

  private init_preview_scene (loaded: LoadedAnimatedCharacter): void {
    this.dispose_preview()
    const host = this.overlay?.querySelector<HTMLElement>('#mx-ext-preview-canvas-host')
    if (host === null || host === undefined) return

    const width = Math.max(host.clientWidth, 280)
    const height = Math.max(host.clientHeight, 220)

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    renderer.setSize(width, height)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    host.innerHTML = ''
    host.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const hemi = new THREE.HemisphereLight(0xffffff, 0x333844, 1.5)
    scene.add(hemi)
    const dir = new THREE.DirectionalLight(0xffffff, 1.6)
    dir.position.set(4, 8, 6)
    scene.add(dir)

    scene.add(loaded.scene)

    const box = new THREE.Box3().setFromObject(loaded.scene)
    const size = box.getSize(new THREE.Vector3())
    const center = box.getCenter(new THREE.Vector3())
    const max_dim = Math.max(size.x, size.y, size.z, 0.5)

    const grid = new THREE.GridHelper(Math.max(2, max_dim * 2), 10, 0x555b66, 0x383c44)
    grid.position.y = box.isEmpty() ? 0 : box.min.y
    scene.add(grid)

    if (loaded.bones.length > 0) {
      const helper = new THREE.SkeletonHelper(loaded.scene)
      const show_bones = this.overlay?.querySelector<HTMLInputElement>('#mx-ext-show-skeleton')?.checked ?? true
      helper.visible = show_bones
      scene.add(helper)
      this.preview_skeleton_helper = helper
    }

    const camera = new THREE.PerspectiveCamera(42, width / height, max_dim * 0.01, max_dim * 50)
    camera.position.set(center.x + max_dim * 0.8, center.y + max_dim * 0.35, center.z + max_dim * 1.9)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.target.copy(center)
    controls.update()

    this.preview_renderer = renderer
    this.preview_scene = scene
    this.preview_camera = camera
    this.preview_controls = controls
    this.preview_mixer = new THREE.AnimationMixer(loaded.scene)
    this.preview_clock.getDelta()

    const tick = (): void => {
      if (this.preview_renderer === null || this.preview_scene === null || this.preview_camera === null) {
        return
      }
      const dt = this.preview_clock.getDelta()
      if (this.is_preview_playing && !this.is_scrubbing && this.active_clip_id !== null && this.loaded_character !== null) {
        const clip_entry = this.loaded_character.clips.find(c => c.id === this.active_clip_id)
        const trim = this.clip_trim_ranges.get(this.active_clip_id)
        const start = trim?.start ?? 0
        const end = trim?.end ?? clip_entry?.duration ?? 1
        this.preview_time += dt
        if (this.preview_time > end || this.preview_time < start) {
          this.preview_time = start
        }
        this.preview_mixer?.setTime(this.preview_time)
        const scrubber = this.overlay?.querySelector<HTMLInputElement>('#mx-ext-scrubber')
        if (scrubber !== null && scrubber !== undefined) {
          scrubber.value = String(this.preview_time)
        }
        this.update_time_label()
      }
      this.preview_controls?.update()
      this.preview_renderer.render(this.preview_scene, this.preview_camera)
      this.preview_raf = requestAnimationFrame(tick)
    }
    this.preview_raf = requestAnimationFrame(tick)
  }

  private play_preview_clip (clip_id: string): void {
    if (this.loaded_character === null || this.preview_mixer === null) return
    const entry = this.loaded_character.clips.find(c => c.id === clip_id)
    if (entry === undefined) return

    this.active_clip_id = clip_id
    this.preview_mixer.stopAllAction()
    this.preview_action = this.preview_mixer.clipAction(entry.clip)
    this.preview_action.setLoop(THREE.LoopOnce, 1)
    this.preview_action.clampWhenFinished = true
    this.preview_action.reset().play()

    const trim = this.clip_trim_ranges.get(clip_id) ?? { start: 0, end: entry.duration }
    this.preview_time = trim.start
    this.is_preview_playing = true

    const play_btn = this.overlay?.querySelector<HTMLElement>('#mx-ext-play-pause')
    if (play_btn !== null && play_btn !== undefined) play_btn.textContent = '⏸'

    const scrubber = this.overlay?.querySelector<HTMLInputElement>('#mx-ext-scrubber')
    if (scrubber !== null && scrubber !== undefined) {
      scrubber.max = String(Math.max(entry.duration, 0.01))
      scrubber.value = String(trim.start)
    }

    const trim_start_el = this.overlay?.querySelector<HTMLInputElement>('#mx-ext-trim-start')
    const trim_end_el = this.overlay?.querySelector<HTMLInputElement>('#mx-ext-trim-end')
    if (trim_start_el !== null && trim_start_el !== undefined) trim_start_el.value = trim.start.toFixed(2)
    if (trim_end_el !== null && trim_end_el !== undefined) trim_end_el.value = trim.end.toFixed(2)

    this.update_time_label()

    this.overlay?.querySelectorAll<HTMLElement>('.mx-ext-clip-row').forEach((row) => {
      row.classList.toggle('is-playing', row.dataset.clipId === clip_id)
    })
  }

  private update_time_label (): void {
    const label = this.overlay?.querySelector<HTMLElement>('#mx-ext-time-label')
    if (label === null || label === undefined || this.active_clip_id === null || this.loaded_character === null) {
      return
    }
    const entry = this.loaded_character.clips.find(c => c.id === this.active_clip_id)
    if (entry === undefined) return
    label.textContent = `${this.preview_time.toFixed(2)}s / ${entry.duration.toFixed(2)}s`
  }

  private capture_clip_preview_frames (entry: ExtractedClipEntry, trim_start: number, trim_end: number): string[] {
    if (this.preview_renderer === null || this.preview_scene === null || this.preview_camera === null || this.preview_mixer === null) {
      return []
    }

    const frames: string[] = []
    const prev_clip_id = this.active_clip_id
    const prev_time = this.preview_time
    const prev_playing = this.is_preview_playing

    try {
      this.preview_mixer.stopAllAction()
      const action = this.preview_mixer.clipAction(entry.clip)
      action.setLoop(THREE.LoopOnce, 1)
      action.clampWhenFinished = true
      action.reset().play()

      const w = 160
      const h = 120
      const thumb_canvas = document.createElement('canvas')
      thumb_canvas.width = w
      thumb_canvas.height = h
      const ctx = thumb_canvas.getContext('2d')
      if (ctx === null) return []

      const span = Math.max(trim_end - trim_start, 0.01)
      const frame_count = 6
      for (let i = 0; i < frame_count; i++) {
        const t = trim_start + (span * i) / (frame_count - 1)
        this.preview_mixer.setTime(t)
        this.preview_renderer.render(this.preview_scene, this.preview_camera)
        ctx.fillStyle = '#242529'
        ctx.fillRect(0, 0, w, h)
        ctx.drawImage(this.preview_renderer.domElement, 0, 0, w, h)
        frames.push(thumb_canvas.toDataURL('image/jpeg', 0.68))
      }
    } catch {
      return []
    } finally {
      if (prev_clip_id !== null) {
        this.play_preview_clip(prev_clip_id)
        this.preview_time = prev_time
        this.is_preview_playing = prev_playing
      }
    }

    return frames
  }

  private dispose_preview (): void {
    if (this.preview_raf !== null) {
      cancelAnimationFrame(this.preview_raf)
      this.preview_raf = null
    }
    this.preview_mixer?.stopAllAction()
    this.preview_mixer = null
    this.preview_controls?.dispose()
    this.preview_controls = null
    this.preview_renderer?.dispose()
    this.preview_renderer = null
    this.preview_scene = null
    this.preview_camera = null
    this.preview_skeleton_helper = null
  }

  private escape_html (value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
  }

  private escape_attr (value: string): string {
    return this.escape_html(value).replace(/"/g, '&quot;')
  }
}
