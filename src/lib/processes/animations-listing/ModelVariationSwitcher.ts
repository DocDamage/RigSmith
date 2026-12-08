import { SkinnedMesh } from 'three'
import { Utility } from '../../Utilities'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import tippy from 'tippy.js'
import { RigConfig } from '../../RigConfig'
import { type ModelVariation } from '../../interfaces/ModelVariation'
import { type RigConfigEntry } from '../../interfaces/RigConfigEntry'
import { type SkeletonType } from '../../enums/SkeletonType'
import { VariationLicenseCatalog } from '../../VariationLicenseInfo'
import { RiggedCharacterStore, type SavedCustomCharacterRecord } from '../../RiggedCharacterStore'
import { inherit_automatic_skin_metadata } from '../../solvers/HumanoidSkinRepair'

/**
 * Manages the model variation list in the Explore page's left sidebar.
 * When a rig type is selected that has model_variations in the asset manifest,
 * a card is shown for each one; clicking a card loads that model immediately.
 * Rigs without variations show an "no alternate models" message instead.
 *
 * The sidebar HTML lives in index.html; this class populates it.
 * Loads the selected variation GLB and dispatches 'variation-changed'
 * with the extracted SkinnedMesh[] so consumers can swap the model directly.
 */
export class ModelVariationSwitcher extends EventTarget {
  private readonly dom_section: HTMLElement | null = document.querySelector('#variation-section')
  private readonly dom_grid: HTMLElement | null = document.querySelector('#variation-grid')

  // A few models are around 5MB, so show progress while one loads.
  private readonly dom_loading_container: HTMLElement | null = document.querySelector('#variation-loading-container')
  private readonly dom_loading_bar: HTMLElement | null = document.querySelector('#variation-loading-bar')
  private readonly dom_loading_text: HTMLElement | null = document.querySelector('#variation-loading-text')

  private readonly loader: GLTFLoader = new GLTFLoader()
  private current_rig: RigConfigEntry | undefined
  private _is_variation_active: boolean = false
  private selected_variation: ModelVariation | null = null // model we currently have loaded
  private selected_custom_id: string | null = null
  private load_request_id = 0 // lets a rig switch or newer click discard a stale load

  public get is_variation_active (): boolean {
    return this._is_variation_active
  }

  public set is_variation_active (value: boolean) {
    this._is_variation_active = value
  }

  public update_for_rig (skeleton_type: SkeletonType, initial_custom_name: string | null = null): void {
    this.current_rig = RigConfig.by_skeleton_type(skeleton_type)
    this.load_request_id++
    this.hide_loading_progress()

    // the rig's default model (first variation) is what gets loaded on rig change
    const variations = this.current_rig?.model_variations
    this.selected_custom_id = null
    this.selected_variation = initial_custom_name !== null
      ? null
      : (variations !== undefined && variations.length > 0) ? variations[0] : null
    void this.populate_grid(initial_custom_name)
  }

  public async refresh_custom_characters (active_name: string | null = null): Promise<void> {
    await this.populate_grid(active_name)
  }

  private async populate_grid (active_custom_name: string | null = null): Promise<void> {
    const grid = this.dom_grid
    if (grid === null) return

    const request_id = this.load_request_id
    const saved_customs = (await RiggedCharacterStore.list_saved_characters())
      .filter(c => this.current_rig === undefined || c.skeleton_type === this.current_rig.skeleton_type)

    if (request_id !== this.load_request_id) return

    grid.innerHTML = ''

    if (this.dom_section !== null) this.dom_section.style.display = '' // hidden in the HTML until the first rig loads

    if (active_custom_name !== null) {
      const matched = saved_customs.find(c => c.name === active_custom_name)
      if (matched !== undefined) {
        this.selected_custom_id = matched.id
      }
    }

    for (const custom of saved_customs) {
      grid.appendChild(this.build_custom_character_card(custom))
    }

    const variations = this.current_rig?.model_variations
    if ((variations === undefined || variations.length === 0) && saved_customs.length === 0) {
      const empty_message = document.createElement('div')
      empty_message.className = 'variation-empty-message'
      empty_message.textContent = 'No alternate models for this rig.'
      grid.appendChild(empty_message)
      return
    }

    if (variations === undefined) return

    // RigConfig orders the list with the rig's default model first
    for (const variation of variations) {
      const card = document.createElement('div')
      card.className = 'variation-card'
      card.dataset.variation = variation.name

      const img = document.createElement('img')
      img.src = '../' + variation.preview_image
      img.alt = variation.display_name
      img.className = 'variation-preview-image'
      card.appendChild(img)

      card.title = variation.display_name

      const details = document.createElement('div')
      details.className = 'variation-details'
      card.appendChild(details)

      const label = document.createElement('div')
      label.className = 'variation-card-label'
      label.textContent = variation.display_name
      card.appendChild(label)

      const license_info = VariationLicenseCatalog.get_license_info(variation.license)
      const license_chip = document.createElement('span')
      license_chip.className = 'variation-license-chip'
      license_chip.textContent = variation.license
      details.appendChild(license_chip)

      // build the tooltip as DOM nodes so the author name is never parsed as HTML
      const tooltip_content = document.createElement('div')
      if (variation.attribution !== 'None') {
        const author_el = document.createElement('div')
        author_el.className = 'variation-tooltip-author'
        author_el.textContent = `Author: ${variation.attribution}`
        tooltip_content.appendChild(author_el)
      }
      const license_el = document.createElement('div')
      license_el.textContent = `${variation.license}: ${license_info.description}`
      tooltip_content.appendChild(license_el)

      tippy(license_chip, {
        content: tooltip_content,
        theme: 'mesh2motion',
        placement: 'right'
      })

      card.classList.toggle('selected', this.selected_custom_id === null && variation.name === this.selected_variation?.name)
      card.addEventListener('click', () => { this.select_variation(variation) })

      grid.appendChild(card)
    }
  }

  private build_custom_character_card (record: SavedCustomCharacterRecord): HTMLElement {
    const card = document.createElement('div')
    card.className = 'variation-card mx-custom-character-card'
    card.dataset.variation = record.id
    card.title = record.name

    const thumb = document.createElement('div')
    thumb.className = 'mx-custom-char-thumb'
    if (record.thumbnail_data_url !== undefined && record.thumbnail_data_url !== '') {
      thumb.innerHTML = `
        <span class="mx-custom-char-badge mx-custom-char-badge-overlay">MY RIG</span>
        <img src="${record.thumbnail_data_url}" alt="${record.name}" class="variation-preview-image" />
      `
    } else {
      thumb.innerHTML = `
        <span class="mx-custom-char-badge">MY RIG</span>
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
          <circle cx="12" cy="7" r="4" />
          <path d="M5 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2" />
        </svg>
      `
    }
    card.appendChild(thumb)

    const del_btn = document.createElement('button')
    del_btn.type = 'button'
    del_btn.className = 'mx-custom-char-delete'
    del_btn.title = `Delete ${record.name}`
    del_btn.setAttribute('aria-label', `Delete ${record.name}`)
    del_btn.innerHTML = '&times;'
    del_btn.addEventListener('click', (event) => {
      event.stopPropagation()
      void RiggedCharacterStore.delete_saved_character(record.id).then(() => {
        if (this.selected_custom_id === record.id) {
          this.selected_custom_id = null
        }
        void this.populate_grid()
      })
    })
    card.appendChild(del_btn)

    const label = document.createElement('div')
    label.className = 'variation-card-label'
    label.textContent = record.name
    card.appendChild(label)

    card.classList.toggle('selected', this.selected_custom_id === record.id)
    card.addEventListener('click', () => {
      void this.select_custom_character(record)
    })
    return card
  }

  private async select_custom_character (record: SavedCustomCharacterRecord): Promise<void> {
    if (this.selected_custom_id === record.id) return

    this.selected_custom_id = record.id
    this.selected_variation = null
    this.dom_grid?.querySelectorAll('.variation-card').forEach(card => {
      card.classList.toggle('selected', (card as HTMLElement).dataset.variation === record.id)
    })

    const request_id = ++this.load_request_id
    this.show_loading_progress()

    try {
      const gltf = await this.loader.parseAsync(record.glb_buffer.slice(0), '')
      if (request_id !== this.load_request_id) return
      this.hide_loading_progress()

      const skinned_meshes: SkinnedMesh[] = []
      gltf.scene.traverse((child) => {
        if (child instanceof SkinnedMesh) {
          inherit_automatic_skin_metadata(child)
          child.castShadow = true
          child.receiveShadow = true
          skinned_meshes.push(child)
        }
      })

      Utility.parent_root_bones_to_skinned_meshes(skinned_meshes)

      this.dispatchEvent(new CustomEvent('variation-changed', {
        detail: {
          model_file: record.name,
          skinned_meshes,
          expandArms: record.expand_arms ?? 0,
          pelvis_position_scale: 1.0,
          skeleton_scale: record.skeleton_scale,
          fit_humanoid: true,
          display_name: record.name
        }
      }))
    } catch (error) {
      console.error('Failed to load saved custom character:', error)
      if (request_id === this.load_request_id) this.hide_loading_progress()
    }
  }

  private select_variation (variation: ModelVariation): void {
    if (this.selected_custom_id === null && variation.name === this.selected_variation?.name) return

    this.selected_custom_id = null
    this.selected_variation = variation
    this.dom_grid?.querySelectorAll('.variation-card').forEach(card => {
      card.classList.toggle('selected', (card as HTMLElement).dataset.variation === variation.name)
    })

    this.load_variation_model(variation.model_file, variation.expandArms, variation.pelvis_position_scale)
  }

  private show_loading_progress (): void {
    if (this.dom_loading_container !== null) this.dom_loading_container.style.display = ''
    if (this.dom_loading_bar !== null) this.dom_loading_bar.style.transform = 'scaleX(0)'
    if (this.dom_loading_text !== null) this.dom_loading_text.textContent = 'Loading model…'
  }

  private hide_loading_progress (): void {
    if (this.dom_loading_container !== null) this.dom_loading_container.style.display = 'none'
    if (this.dom_loading_bar !== null) this.dom_loading_bar.style.transform = 'scaleX(0)'
  }

  private update_loading_progress (percent: number): void {
    // the GLTF loader fires progress often and the DOM won't repaint between calls,
    // so push each update through requestAnimationFrame
    requestAnimationFrame(() => {
      if (this.dom_loading_bar !== null) this.dom_loading_bar.style.transform = `scaleX(${percent / 100})`
      if (this.dom_loading_text !== null) this.dom_loading_text.textContent = `Loading model… ${Math.round(percent)}%`
    })
  }

  private load_variation_model (model_file: string, expand_arms: number = 0, pelvis_position_scale: number = 1.0): void {
    const request_id = ++this.load_request_id
    this.show_loading_progress()

    this.loader.load(
      '../' + model_file,
      (gltf) => {
        if (request_id !== this.load_request_id) return

        this.hide_loading_progress()

        const skinned_meshes: SkinnedMesh[] = []
        gltf.scene.traverse((child) => {
          if (child instanceof SkinnedMesh) {
            child.castShadow = true
            child.receiveShadow = true
            skinned_meshes.push(child)
          }
        })

        Utility.parent_root_bones_to_skinned_meshes(skinned_meshes)

        this.dispatchEvent(new CustomEvent('variation-changed', {
          detail: { model_file, skinned_meshes, expandArms: expand_arms, pelvis_position_scale }
        }))
      },
      (progress: ProgressEvent<EventTarget>) => {
        if (progress.lengthComputable && request_id === this.load_request_id) {
          this.update_loading_progress((progress.loaded / progress.total) * 100)
        }
      },
      (error: unknown) => {
        // this should never happen since we are only using application files
        console.error('Failed to load model variation:', model_file, error)
        if (request_id === this.load_request_id) this.hide_loading_progress()
      }
    )
  }
}
