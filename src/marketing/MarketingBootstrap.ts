import { Vector3, SkinnedMesh } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { ProcessStep } from '../lib/enums/ProcessStep'
import { SkeletonType } from '../lib/enums/SkeletonType'
import { Mesh2MotionEngine } from '../Mesh2MotionEngine'
import { ModelVariationSwitcher } from '../lib/processes/animations-listing/ModelVariationSwitcher'
import { RigConfig } from '../lib/RigConfig'
import { open_upload_character_modal } from '../lib/MixamoShell'
import { RiggedCharacterStore, type RiggedCharacterHandoff } from '../lib/RiggedCharacterStore'
import { inherit_automatic_skin_metadata } from '../lib/solvers/HumanoidSkinRepair'
import { Utility } from '../lib/Utilities'
import { get_workbench_task } from '../lib/workbench/QuickStartTasks'

export class MarketingBootstrap {
  private mesh2motion_engine: Mesh2MotionEngine
  private skeleton_type: SkeletonType = SkeletonType.None
  private model_variation_switcher: ModelVariationSwitcher = new ModelVariationSwitcher()
  private readonly default_camera_position = new Vector3(6, 5, 11)

  constructor () {
    this.mesh2motion_engine = new Mesh2MotionEngine()
    this.mesh2motion_engine.animations_listing_step.set_model_variation_switcher(this.model_variation_switcher)
    this.add_event_listeners()

    // default: X:0 (centered), Y:1.7 (eye-level), Z:5 (front view)
    // view can be changed to a bit higher looking down at an angle
    this.mesh2motion_engine.set_camera_position(this.default_camera_position.clone())
  }

  private change_active_skeleton (active_dom_button: HTMLElement): void {
    const model_buttons = document.querySelectorAll('#skeleton-buttons button')
    model_buttons.forEach((button) => {
      button.classList.remove('active-button')
      button.setAttribute('aria-pressed', 'false')
    })

    active_dom_button.classList.add('active-button')
    active_dom_button.setAttribute('aria-pressed', 'true')
  }

  private set_left_tab (tab: 'characters' | 'animations'): void {
    const char_tab = document.querySelector<HTMLElement>('#mx-tab-characters')
    const anim_tab = document.querySelector<HTMLElement>('#mx-tab-animations')
    const char_pane = document.querySelector<HTMLElement>('#mx-characters-pane')
    const anim_pane = document.querySelector<HTMLElement>('#mx-animations-pane')

    const show_chars = tab === 'characters'
    char_tab?.classList.toggle('active-nav-item', show_chars)
    anim_tab?.classList.toggle('active-nav-item', !show_chars)
    char_tab?.setAttribute('aria-selected', String(show_chars))
    anim_tab?.setAttribute('aria-selected', String(!show_chars))

    if (char_pane !== null) char_pane.hidden = !show_chars
    if (anim_pane !== null) anim_pane.hidden = show_chars
  }

  private update_inspector_character_name (name: string): void {
    const el = document.querySelector<HTMLElement>('#mx-inspector-char-name')
    if (el !== null) {
      el.textContent = name
    }
  }

  private setup_mixamo_shell_controls (): void {
    document.querySelector('#mx-tab-characters')?.addEventListener('click', (event) => {
      event.preventDefault()
      this.set_left_tab('characters')
    })

    document.querySelector('#mx-tab-animations')?.addEventListener('click', (event) => {
      event.preventDefault()
      this.set_left_tab('animations')
    })

    document.querySelector('#mx-upload-character-btn')?.addEventListener('click', () => {
      open_upload_character_modal()
    })

    document.querySelector('#mx-nav-upload-btn')?.addEventListener('click', () => {
      open_upload_character_modal()
    })

    document.querySelector('#mx-reset-camera-btn')?.addEventListener('click', () => {
      this.mesh2motion_engine.set_camera_position(this.default_camera_position.clone())
    })

    // Filter character cards in Characters tab
    const char_search = document.querySelector<HTMLInputElement>('#mx-character-search')
    char_search?.addEventListener('input', () => {
      const query = char_search.value.trim().toLowerCase()
      document.querySelectorAll<HTMLElement>('#variation-grid .variation-card').forEach((card) => {
        const title = (card.title || card.dataset.variation || '').toLowerCase()
        card.style.display = title.includes(query) ? '' : 'none'
      })
    })

    // Keep active playing animation card highlighted and inspector title synced
    const anim_list = document.querySelector<HTMLElement>('#animations-items')
    anim_list?.addEventListener('click', (event) => {
      const play_btn = (event.target as HTMLElement | null)?.closest('button[data-action="play-animation"]')
      if (play_btn === null || play_btn === undefined) return
      const card = play_btn.closest('.anim-item, .anim-custom-item') as HTMLElement | null
      if (card === null) return
      anim_list.querySelectorAll('.anim-item.is-playing, .anim-custom-item.is-playing')
        .forEach((el) => el.classList.remove('is-playing'))
      card.classList.add('is-playing')
    })

    // Sync inspector animation name when #current-animation-name changes
    const player_name = document.querySelector('#current-animation-name')
    const inspector_name = document.querySelector('#mx-inspector-anim-name')
    if (player_name !== null && inspector_name !== null && typeof MutationObserver !== 'undefined') {
      new MutationObserver(() => {
        inspector_name.textContent = player_name.textContent
      }).observe(player_name, { childList: true, characterData: true, subtree: true })
    }

    // Also update inspector character name when clicking a character card
    document.querySelector('#variation-grid')?.addEventListener('click', (event) => {
      const card = (event.target as HTMLElement | null)?.closest<HTMLElement>('.variation-card')
      if (card !== null && card !== undefined && card.title !== '') {
        this.update_inspector_character_name(card.title)
      }
    })
  }

  public setup_model_buttons (auto_click_default: boolean = true, example?: SkeletonType): void {
    const model_section = document.querySelector('#skeleton-buttons')
    if (model_section === null) return

    model_section.innerHTML = ''

    let default_button: HTMLButtonElement | null = null
    let matching_button: HTMLButtonElement | null = null

    for (const rig of RigConfig.all) {
      const model_button = document.createElement('button')
      model_button.id = `load-${rig.skeleton_type}-model-button`
      model_button.textContent = rig.rig_display_name

      model_button.addEventListener('click', () => {
        // if we previously swapped a variation model into scene, clear it first
        this.mesh2motion_engine.animations_listing_step.clear_variation_model_from_scene()
        this.mesh2motion_engine.load_model_step.clear_loaded_model_data()
        this.mesh2motion_engine.load_model_step.load_model_file('../' + rig.model_file, 'glb', true)
        this.skeleton_type = rig.skeleton_type
        this.change_active_skeleton(model_button)
        this.model_variation_switcher.update_for_rig(rig.skeleton_type)
        const first_variation = RigConfig.by_skeleton_type(rig.skeleton_type)?.model_variations[0]
        this.update_inspector_character_name(first_variation?.display_name ?? rig.rig_display_name)
      })

      model_section.appendChild(model_button)

      if (rig.skeleton_type === (example ?? SkeletonType.Human)) {
        default_button = model_button
      }
      if (rig.skeleton_type === this.skeleton_type) {
        matching_button = model_button
      }
    }

    if (auto_click_default) {
      const first_model_button = model_section.querySelector('button') as HTMLButtonElement | null
      ;(default_button ?? first_model_button)?.click() // load default model on page start
    } else if (matching_button !== null) {
      this.change_active_skeleton(matching_button)
    }
  }

  private async try_load_rigged_handoff (): Promise<boolean> {
    const handoff: RiggedCharacterHandoff | null = await RiggedCharacterStore.consume_handoff()
    if (handoff === null) {
      return false
    }

    try {
      const loader = new GLTFLoader()
      const gltf = await loader.parseAsync(handoff.glb_buffer.slice(0), '')
      const skinned_meshes: SkinnedMesh[] = []
      gltf.scene.traverse((child) => {
        if (child instanceof SkinnedMesh) {
          inherit_automatic_skin_metadata(child)
          child.castShadow = true
          child.receiveShadow = true
          skinned_meshes.push(child)
        }
      })

      if (skinned_meshes.length === 0) {
        return false
      }

      Utility.parent_root_bones_to_skinned_meshes(skinned_meshes)
      this.skeleton_type = handoff.skeleton_type
      this.setup_model_buttons(false)
      this.model_variation_switcher.is_variation_active = true
      this.model_variation_switcher.update_for_rig(handoff.skeleton_type, handoff.name)
      this.mesh2motion_engine.activate_custom_rigged_meshes(
        skinned_meshes,
        handoff.skeleton_type,
        handoff.skeleton_scale
      )
      if (handoff.expand_arms !== undefined && handoff.expand_arms !== 0) {
        this.mesh2motion_engine.animations_listing_step.apply_model_variation_arm_extension(handoff.expand_arms)
      }
      this.update_inspector_character_name(handoff.name)
      this.apply_wireframe_to_skinned_meshes(skinned_meshes)
      return true
    } catch (error) {
      console.error('Failed to activate auto-rigged character handoff:', error)
      return false
    }
  }

  public add_event_listeners (): void {
    // when the user picks a different model variation, swap the skinned mesh in the scene
    this.model_variation_switcher.addEventListener('variation-changed', ((event: CustomEvent) => {
      const skinned_meshes = event.detail.skinned_meshes as SkinnedMesh[]
      const expand_arms = Number(event.detail.expandArms ?? 0)
      const pelvis_position_scale = Number(event.detail.pelvis_position_scale ?? 1.0)
      const display_name = event.detail.display_name as string | undefined

      this.mesh2motion_engine.animations_listing_step.swap_skinned_meshes(
        this.mesh2motion_engine.scene, skinned_meshes, event.detail.fit_humanoid === true
      )
      this.mesh2motion_engine.animations_listing_step.apply_model_variation_pelvis_position_scale(pelvis_position_scale)
      this.mesh2motion_engine.animations_listing_step.apply_model_variation_arm_extension(expand_arms)

      if (display_name !== undefined && display_name !== '') {
        this.update_inspector_character_name(display_name)
      }

      this.rebuild_skeleton_helper(skinned_meshes)
      this.apply_wireframe_to_skinned_meshes(skinned_meshes)
    }) as EventListener)

    // event after the DOM is fully loaded for HTML elements
    document.addEventListener('DOMContentLoaded', () => {
      this.setup_mixamo_shell_controls()
      const params = new URLSearchParams(window.location.search)
      const requested_tab = params.get('tab')
      this.set_left_tab(requested_tab === 'characters' ? 'characters' : 'animations')

      const task = get_workbench_task(params.get('task'))
      const recoveryId = params.get('recover')
      const example = params.get('example') === 'dragon' ? SkeletonType.Dragon : undefined
      const openWorkbench = (): void => {
        if (task === undefined && recoveryId === null && params.get('open') !== 'project') return
        void this.mesh2motion_engine.workbench.open_route({ task, recoveryId: recoveryId ?? undefined })
          .catch((error: unknown) => {
            console.error('Could not open the Workbench', error)
            const toggle = document.querySelector('#m2m-workbench-toggle')
            if (toggle !== null) toggle.textContent = 'Workbench failed to load. Retry'
          })
      }
      if (recoveryId !== null) {
        this.setup_model_buttons(false)
        openWorkbench()
        return
      }
      void (example === undefined ? this.try_load_rigged_handoff() : Promise.resolve(false)).then((loaded) => {
        if (!loaded) {
          this.setup_model_buttons(true, example)
        }
        openWorkbench()
      })
    }) // end the DOMContentLoaded function

    // we are re-creating the engine, so need to manually add the event listeners again
    this.mesh2motion_engine.load_model_step.addEventListener('modelLoaded', () => {
      this.mesh2motion_engine.shake_camera()

      // reset wireframe toggle when a new model is loaded
      const wireframe_checkbox = this.mesh2motion_engine.ui.dom_wireframe_checkbox
      if (wireframe_checkbox !== null) {
        wireframe_checkbox.checked = false
      }

      // resolve the rig file path from the central config
      const rig_file = RigConfig.rig_file_for(this.skeleton_type)
      this.mesh2motion_engine.process_step_changed(ProcessStep.LoadSkeleton)
      if (rig_file !== undefined) {
        this.mesh2motion_engine.load_skeleton_step.load_skeleton_file('../' + rig_file)
      }
      this.mesh2motion_engine.load_skeleton_step.set_skeleton_type(this.skeleton_type)
    })

    // need to automatically finish the edit skeleton step and move onto the next step
    this.mesh2motion_engine.load_skeleton_step.addEventListener('skeletonLoaded', () => {
      this.mesh2motion_engine.animations_listing_step.set_static_root_path('../')
      this.mesh2motion_engine.process_step_changed(ProcessStep.BindPose)
    })
  }

  private rebuild_skeleton_helper (skinned_meshes: SkinnedMesh[]): void {
     // rebuild helper to target the new skeleton for this variation
      if (skinned_meshes.length > 0) {
        this.mesh2motion_engine.regenerate_skeleton_helper(skinned_meshes[0].skeleton)
        this.mesh2motion_engine.sync_skeleton_helper_joint_visibility()

        // keep current helper visibility aligned with the toggle state
        if (this.mesh2motion_engine.skeleton_helper !== undefined) {
          const show_skeleton = this.mesh2motion_engine.ui.dom_show_skeleton_checkbox?.checked ?? false
          this.mesh2motion_engine.skeleton_helper.visible = show_skeleton
        }
      }
  }

  private apply_wireframe_to_skinned_meshes (skinned_meshes: SkinnedMesh[]): void {
    const is_wireframe = this.mesh2motion_engine.ui.dom_wireframe_checkbox?.checked ?? false
    skinned_meshes.forEach((mesh) => {
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      materials.forEach((mat) => {
        (mat as any).wireframe = is_wireframe
      })
    })
  }

}



// instantiate the class to setup event listeners
new MarketingBootstrap()
