import { type SkinnedMesh } from 'three'
import { type Mesh2MotionEngine } from '../Mesh2MotionEngine.ts'
import { ProcessStep } from './enums/ProcessStep.ts'
import { SkeletonType } from './enums/SkeletonType.ts'
import { ModelPreviewDisplay } from './enums/ModelPreviewDisplay.ts'
import { ProModeManager } from './ProModeManager.ts'
import { RigConfig } from './RigConfig.ts'
import { ModalDialog } from './ModalDialog.ts'
import { ModelCleanupUtility } from './processes/load-model/ModelCleanupUtility.ts'
import { type SkinWeightResult } from './solvers/SkinWeightJob.ts'
import { SkinWeightJobSuperseded } from './solvers/SkinWeightWorkerClient.ts'
import { BusyIndicator } from './components/BusyIndicator.ts'

export interface ProcessStepChange {
  from: ProcessStep
  to: ProcessStep
}

/** Runs the rigging steps and controls when a computed skin can enter the viewport. */
export class RiggingWorkflow {
  public process_step = ProcessStep.LoadModel

  /**
   * 'stepchanging' fires before a step change tears anything down, 'stepchanged' once the
   * new step has begun. Both carry a {@link ProcessStepChange}.
   */
  public readonly step_events = new EventTarget()

  // skin weights are solved in a worker; only the newest request may apply its result
  private skinning_request_id = 0
  private readonly skinning_busy_indicator: BusyIndicator

  constructor (
    private readonly engine: Mesh2MotionEngine,
    private readonly dispose_skeleton_helper: () => void
  ) {
    this.skinning_busy_indicator = new BusyIndicator('Calculating skin weights…', [
      '#mx-left-panel', '#mx-nav-upload-btn', '#mx-upload-character-btn'
    ], engine.mixamo_marker_overlay !== null ? () => { this.return_from_skinning() } : undefined)
  }

  public change (process_step: ProcessStep): ProcessStep {
    const previous_step = this.process_step
    // listeners still see the step being left intact (its skeleton, markers, ...)
    this.step_events.dispatchEvent(new CustomEvent<ProcessStepChange>('stepchanging', {
      detail: { from: previous_step, to: process_step }
    }))

    // whatever the previous step was still computing no longer applies
    this.cancel_pending_skinning()

    // we will have the current step turn on the UI elements it needs
    this.engine.ui.hide_all_elements()

    // update the current process step variable
    this.process_step = process_step
    this.sync_autorig_stepper(process_step)

    // clean up things related to steps in since we can navigate back and forth
    this.engine.edit_skeleton_step.cleanup_on_exit_step()
    this.engine.weight_painting_step.cleanup_on_exit_step()
    this.engine.load_skeleton_step.dispose()
    this.engine.mixamo_marker_overlay?.set_visible(false)
    if (process_step === ProcessStep.LoadModel || process_step === ProcessStep.LoadSkeleton) {
      this.engine.mixamo_marker_overlay?.clear_markers()
    }

    // the weight painting step also gets the timeline to scrub and slow down
    // the test animation
    if (process_step === ProcessStep.AnimationsListing || process_step === ProcessStep.WeightPainting) {
      this.engine.show_animation_player(true)
    } else {
      this.engine.show_animation_player(false)
    }

    // bake model gizmo position into vertices before transitioning away from step 2
    if (this.engine.is_model_gizmo_active) {
      this.bake_and_disable_model_gizmo()
    }

    // when we change steps, we are re-creating the skeleton and helper
    // so the current transform control reference will be lost/give an error
    this.engine.transform_controls.detach()

    if (this.process_step === ProcessStep.LoadModel) {
      // reset the state in the case of coming back to this step
      this.engine.remove_imported_model()
      this.engine.load_model_step.clear_loaded_model_data()
      this.engine.load_model_step.begin()
    }
    else if (this.process_step === ProcessStep.LoadSkeleton) {
      // if skeleton helper existed because we are going back to this
      this.dispose_skeleton_helper()

      // need to change the texture display to normal material in
      this.engine.mesh_preview_display_type = ModelPreviewDisplay.Textured
      this.engine.changed_model_preview_display(this.engine.mesh_preview_display_type)

      // initializing all the load skeleton step stuff
      this.engine.scene.add(this.engine.load_model_step.model_meshes())

      // enable model position gizmo so user can freely position the model (Pro mode)
      this.engine.enable_model_gizmo()
      this.engine.transform_controls.enabled = ProModeManager.getInstance().is_pro()

      // finish initialization and add origin markers
      // this needs to happen at the end since it is expecting the mesh data
      this.engine.load_skeleton_step.begin()
    }
    else if (this.process_step === ProcessStep.EditSkeleton) {
      this.engine.regenerate_skeleton_helper(this.engine.edit_skeleton_step.skeleton())
      this.engine.edit_skeleton_step.begin(this.engine.scene, this.engine.load_skeleton_step.skeleton_type())

      if (this.engine.mixamo_marker_overlay !== null && this.engine.load_skeleton_step.skeleton_type() === SkeletonType.Human) {
        const had_markers = this.engine.mixamo_marker_overlay.get_markers() !== null
        if (!had_markers) {
          this.engine.mixamo_marker_overlay.initialize_for_mesh(
            this.engine.load_model_step.model_meshes(),
            this.engine.edit_skeleton_step.skeleton()
          )
        } else if (this.engine.is_mixamo_marker_mode_active()) {
          const skeleton = this.engine.edit_skeleton_step.skeleton()
          if (previous_step === ProcessStep.LoadSkeleton || previous_step === ProcessStep.EditSkeleton) {
            // A new human template or finger configuration needs the existing marker placements.
            this.engine.mixamo_marker_overlay.apply_to_skeleton(skeleton)
          } else {
            this.engine.mixamo_marker_overlay.sync_from_skeleton(skeleton)
          }
        }
      }

      if (this.engine.is_mixamo_marker_mode_active() && this.engine.mixamo_marker_overlay !== null) {
        this.engine.mixamo_marker_overlay.set_visible(true)
        this.engine.mesh_preview_display_type = ModelPreviewDisplay.Textured
        this.engine.transform_controls.detach()
        this.engine.transform_controls.enabled = false
      } else {
        this.engine.mixamo_marker_overlay?.set_visible(false)
        this.engine.update_edit_bone_interaction_mode()
        this.engine.transform_controls.setMode(this.engine.transform_controls_type) // 'translate', 'rotate'
      }

      this.engine.sync_skeleton_helper_joint_visibility()

      this.engine.changed_model_preview_display(this.engine.mesh_preview_display_type) // show weight painted mesh by default
    }
    else if (this.process_step === ProcessStep.BindPose) {
      // skin weights are computed in a worker; move on once they are ready (unless the user left)
      void this.prepare_skinned_meshes_for_preview().then((ready) => {
        if (ready && this.process_step === ProcessStep.BindPose) {
          this.change(ProcessStep.AnimationsListing)
        }
      })
    }
    else if (this.process_step === ProcessStep.WeightPainting) {
      void this.prepare_skinned_meshes_for_preview().then((ready) => {
        if (ready && this.process_step === ProcessStep.WeightPainting) {
          this.begin_weight_painting_step()
        }
      })
    }
    else if (this.process_step === ProcessStep.AnimationsListing) {
      const active_skeleton_type: SkeletonType = this.engine.load_skeleton_step.skeleton_type()
      this.engine.animations_listing_step.begin(active_skeleton_type, this.engine.load_skeleton_step.skeleton_scale())

      // download options for export currently will only work for humanoid skeletons
      // since we will give options to change the bone names to other standard formats.
      this.engine.download_settings.update_download_settings_ui_visibility(active_skeleton_type)

      // update reference of skeleton helper to use the final skinned mesh
      const final_skeleton = this.engine.weight_skin_step.skeleton()
      if (final_skeleton !== undefined) {
        this.engine.regenerate_skeleton_helper(final_skeleton)
      }
      this.engine.sync_skeleton_helper_joint_visibility()

      // hide skeleton by default in animations listing step
      if (this.engine.ui.dom_show_skeleton_checkbox !== null) {
        this.engine.ui.dom_show_skeleton_checkbox.checked = false
      }

      // Show/hide A-Pose correction options based on skeleton type
      this.engine.update_a_pose_options_visibility()

      this.engine.animations_listing_step.load_and_apply_default_animation_to_skinned_mesh(this.engine.weight_skin_step.final_skinned_meshes(), true)
      if (this.engine.mixamo_marker_overlay !== null) void this.review_prepared_character(active_skeleton_type)

      if (this.engine.skeleton_helper !== undefined) {
        this.engine.skeleton_helper.hide() // hide skeleton helper in animations listing step
      }
    }

    this.step_events.dispatchEvent(new CustomEvent<ProcessStepChange>('stepchanged', {
      detail: { from: previous_step, to: this.process_step }
    }))

    return this.process_step
  }

  public prepare_character (): void {
    if (this.process_step !== ProcessStep.LoadSkeleton) return
    const status = document.querySelector('#mx-prepare-status')
    if (this.engine.load_skeleton_step.skeleton_type() !== SkeletonType.Human) {
      if (status !== null) status.textContent = 'This template needs manual joint placement. Choose Place Joints to review the rig.'
      return
    }
    const proceed = this.engine.ui.dom_load_skeleton_button as HTMLButtonElement | null
    if (proceed?.disabled !== false) {
      if (status !== null) status.textContent = 'Wait for the skeleton template to finish loading.'
      return
    }
    this.engine.editor_history.align_model_to_floor()
    if (status !== null) status.textContent = 'Preparing joint suggestions…'
    proceed.click()
  }

  private async review_prepared_character (type: SkeletonType): Promise<void> {
    const result = document.querySelector('#mx-setup-result')
    const issues = document.querySelector<HTMLElement>('#mx-setup-issues')
    const motions = document.querySelector<HTMLSelectElement>('#mx-reference-motion')
    const meshes = this.engine.weight_skin_step.final_skinned_meshes()
    const skeleton = this.engine.weight_skin_step.skeleton()
    if (result === null || issues === null || motions === null || skeleton === undefined) return
    result.textContent = 'Checking the rig…'
    issues.hidden = true
    issues.replaceChildren()

    const candidates = RigConfig.animations_for(type)
    const choices = [
      ...['idle', 'walk', 'run', 'jump', 'fly'].flatMap((word) =>
        candidates.find((clip) => clip.name.toLowerCase().startsWith(word)) ?? []),
      ...candidates
    ]
    const references = [...new Map(choices.map((clip) => [clip.file, clip])).values()].slice(0, 4)
    motions.replaceChildren(new Option('Choose a preview motion', ''), ...references.map((clip) => new Option(clip.name, clip.file)))
    motions.closest('label')!.hidden = references.length === 0
    motions.onchange = () => {
      if (motions.value !== '') this.engine.animations_listing_step.play_animation(motions.value)
    }

    try {
      const [{ AssetValidator }, { RigIdentityRegistry }] = await Promise.all([
        import('./asset-validation/AssetValidator.ts'), import('./rigging/RigIdentityRegistry.ts')
      ])
      if (this.process_step !== ProcessStep.AnimationsListing || this.engine.weight_skin_step.skeleton() !== skeleton) return
      const report = AssetValidator.run_preflight_check({
        skinnedMeshes: meshes, skeleton, registry: new RigIdentityRegistry(), clips: []
      })
      const problems = report.issues.filter((entry) => entry.severity !== 'info')
      for (const problem of problems) {
        const item = document.createElement('li')
        item.textContent = problem.message
        issues.append(item)
      }
      issues.hidden = problems.length === 0
      result.textContent = problems.length === 0 ? 'Ready for motion review' : 'Rig needs review'
    } catch {
      result.textContent = 'Review the rig in the viewport'
    }
  }


  /**
   * Loads an already-skinned custom character directly into the Studio Animations step.
   */
  public activate_custom_rigged_meshes (
    skinned_meshes: SkinnedMesh[],
    skeleton_type: SkeletonType,
    skeleton_scale: number
  ): void {
    this.cancel_pending_skinning()
    this.engine.ui.hide_all_elements()
    this.process_step = ProcessStep.AnimationsListing
    this.engine.show_animation_player(true)
    this.engine.transform_controls.detach()
    this.engine.transform_controls.enabled = false

    this.engine.remove_imported_model()
    this.engine.remove_skinned_meshes_from_scene()
    this.engine.load_skeleton_step.set_skeleton_type(skeleton_type)

    skinned_meshes.forEach((mesh) => {
      this.engine.scene.add(mesh)
    })

    this.engine.animations_listing_step.set_static_root_path('../')
    this.engine.animations_listing_step.begin(skeleton_type, skeleton_scale)
    this.engine.download_settings.update_download_settings_ui_visibility(skeleton_type)

    if (skinned_meshes.length > 0) {
      this.engine.regenerate_skeleton_helper(skinned_meshes[0].skeleton)
      this.engine.sync_skeleton_helper_joint_visibility()
      if (this.engine.skeleton_helper !== undefined) {
        this.engine.skeleton_helper.hide()
      }
    }

    if (this.engine.ui.dom_show_skeleton_checkbox !== null) {
      this.engine.ui.dom_show_skeleton_checkbox.checked = false
    }

    this.engine.update_a_pose_options_visibility()
    this.engine.animations_listing_step.load_and_apply_default_animation_to_skinned_mesh(skinned_meshes, true)
  }

  private sync_autorig_stepper (process_step: ProcessStep): void {
    const stepper = document.querySelector<HTMLElement>('#mx-autorig-stepper')
    if (stepper !== null) {
      const normalized = process_step === ProcessStep.BindPose || process_step === ProcessStep.WeightPainting
        ? ProcessStep.AnimationsListing
        : process_step
      const order = [
        ProcessStep.LoadModel,
        ProcessStep.LoadSkeleton,
        ProcessStep.EditSkeleton,
        ProcessStep.AnimationsListing
      ]
      const active_index = order.indexOf(normalized)
      stepper.querySelectorAll<HTMLElement>('.mx-step-dot').forEach((dot) => {
        const dot_step = dot.dataset.step as ProcessStep | undefined
        const dot_index = dot_step !== undefined ? order.indexOf(dot_step) : -1
        dot.classList.toggle('is-active', dot_step === normalized)
        dot.classList.toggle('is-complete', active_index !== -1 && dot_index !== -1 && dot_index < active_index)
        if (dot_step === normalized) dot.setAttribute('aria-current', 'step')
        else dot.removeAttribute('aria-current')
      })
    }

    const tool_panel = document.querySelector<HTMLElement>('#tool-panel')
    if (tool_panel !== null) {
      const skel_type = this.engine.load_skeleton_step.skeleton_type()
      const is_non_human = skel_type !== SkeletonType.Human && skel_type !== SkeletonType.None
      tool_panel.classList.toggle('mx-nonhuman-rig', is_non_human)
    }

    const lod_select = document.querySelector<HTMLSelectElement>('#mx-marker-lod')
    if (lod_select !== null && process_step === ProcessStep.EditSkeleton) {
      lod_select.value = this.engine.load_skeleton_step.get_hand_skeleton_type()
    }
  }

  private bake_and_disable_model_gizmo (): void {
    const mesh_data = this.engine.load_model_step.model_meshes()
    const pos = mesh_data.position
    if (pos.x !== 0 || pos.y !== 0 || pos.z !== 0) {
      ModelCleanupUtility.translate_model_vertices(mesh_data, pos.x, pos.y, pos.z)
      mesh_data.position.set(0, 0, 0)
    }
    this.engine.is_model_gizmo_active = false
    this.engine.transform_controls.detach()
    this.engine.transform_controls.enabled = false
  }

  /** Re-weights the model and shows the weight-painted preview. Runs in a worker; safe to call repeatedly. */
  public async regenerate_weight_painted_preview_mesh (): Promise<void> {
    if (!(await this.calculate_skin_weighting_for_models())) return

    const weight_painted_group = this.engine.weight_skin_step.weight_painted_mesh_group()
    if (weight_painted_group.parent !== this.engine.scene) {
      this.engine.scene.add(weight_painted_group)
    }
  }

  /**
   * Rebind the model and add the final skinned meshes for a posed preview step.
   * Resolves false when the work was cancelled (the user moved on, or a newer request replaced it).
   */
  private async prepare_skinned_meshes_for_preview (): Promise<boolean> {
    this.engine.transform_controls.enabled = false // shouldn't be editing bones
    // Frames keep rendering while the worker runs. The current helper may point at a skeleton
    // that is mid-setup (NaN joints), and the next step builds its own helper anyway.
    this.engine.skeleton_helper?.hide()
    if (!(await this.calculate_skin_weighting_for_models())) return false

    this.engine.remove_skinned_meshes_from_scene() // clean up in case we had skinned meshes in scene previously
    this.engine.scene.add(...this.engine.weight_skin_step.final_skinned_meshes()) // add final skinned mesh to scene

    this.engine.weight_skin_step.weight_painted_mesh_group().visible = false // hide weight painted mesh
    return true
  }

  /** Enter the optional weight painting step once its skinned meshes exist. */
  private begin_weight_painting_step (): void {
    this.engine.weight_painting_step.begin(
      this.engine.weight_skin_step.final_skinned_meshes(),
      this.engine.load_skeleton_step.skeleton_type(),
      this.engine.load_skeleton_step.skeleton_scale(),
      this.engine.edit_skeleton_step.weight_paint_manager,
      this.engine.animations_listing_step.get_animation_player()
    )

    const weight_skin_skeleton = this.engine.weight_skin_step.skeleton()
    if (weight_skin_skeleton !== undefined) {
      this.engine.regenerate_skeleton_helper(weight_skin_skeleton)
    }
    this.engine.sync_skeleton_helper_joint_visibility()

    // bones are visible by default in this step so picking and spotting
    // deformation problems is easier; the timeline checkbox can hide them
    if (this.engine.ui.dom_show_skeleton_checkbox !== null) {
      this.engine.ui.dom_show_skeleton_checkbox.checked = true
    }
    if (this.engine.skeleton_helper !== undefined) {
      this.engine.skeleton_helper.show()
    }
  }

  /** Invalidates any skinning still running in the worker; its result will be dropped. */
  private cancel_pending_skinning (): void {
    this.skinning_request_id++
    this.engine.weight_skin_step.cancel_pending_weights()
    this.skinning_busy_indicator.set_visible(false)
  }

  private return_from_skinning (): void {
    this.cancel_pending_skinning()
    if (this.engine.mixamo_marker_overlay !== null &&
      (this.process_step === ProcessStep.BindPose || this.process_step === ProcessStep.WeightPainting)) {
      this.change(ProcessStep.EditSkeleton)
      const next = this.engine.is_mixamo_marker_mode_active() ? document.querySelector<HTMLElement>('#mx-marker-next')
        : this.engine.ui.dom_bind_pose_button
      next?.focus()
    }
  }

  /**
   * Computes skin weights for every loaded mesh in a Web Worker, then builds the skinned
   * meshes. Only the newest request applies its result: resolves false for one that was
   * superseded or cancelled, true once the skinned meshes are ready.
   */
  private async calculate_skin_weighting_for_models (): Promise<boolean> {
    const request_id = ++this.skinning_request_id

    // snapshot the armature + solver settings for this request
    this.setup_weight_skinning_config()
    const geometries = this.engine.load_model_step.models_geometry_list()
    const job = this.engine.weight_skin_step.build_weight_job(geometries)
    if (job === null || geometries.length === 0) {
      this.return_from_skinning()
      console.warn('Skinning skipped: no armature or no mesh geometry to weight.')
      return false
    }

    this.skinning_busy_indicator.set_visible(true)
    let results: SkinWeightResult[]
    try {
      results = await this.engine.weight_skin_step.compute_weights(job)
    } catch (error) {
      if (error instanceof SkinWeightJobSuperseded || request_id !== this.skinning_request_id) return false
      this.return_from_skinning()
      console.error('Calculating skin weights failed', error)
      new ModalDialog('Skinning failed', 'Calculating skin weights failed. Try adjusting the skeleton and continue again.').show()
      return false
    }
    if (request_id !== this.skinning_request_id) return false
    this.skinning_busy_indicator.set_visible(false)

    // rebuild the skinned meshes in one go, now that the result is known to be current
    this.engine.weight_skin_step.reset_all_skin_process_data() // clear out any existing skinned meshes in storage
    this.engine.weight_skin_step.create_binding_skeleton()
    geometries.forEach((mesh_geometry) => {
      this.engine.weight_skin_step.add_to_geometry_data_to_skin(mesh_geometry)
    })
    this.engine.load_model_step.models_material_list().forEach((mesh_material) => {
      this.engine.weight_skin_step.add_mesh_material(mesh_material)
    })
    this.engine.weight_skin_step.apply_weights_for_all_mesh_data(results, true)

    this.engine.load_model_step.model_meshes().visible = false // hide our unskinned mesh after we have done the skinning process

    if (this.engine.weight_skin_step.skeleton() === undefined) {
      console.warn('Tried to regenerate skeleton helper, but skeleton is undefined!')
    }
    return true
  }

  public setup_weight_skinning_config (): void {
    this.engine.weight_skin_step.create_bone_formula_object(this.engine.edit_skeleton_step.armature(), this.engine.load_skeleton_step.skeleton_type())
    this.engine.weight_skin_step.set_manual_weight_overrides(this.engine.edit_skeleton_step.manual_weight_overrides())

    // Pass head weight correction settings to the weight skin step
    this.engine.weight_skin_step.set_head_weight_correction_settings(
      this.engine.edit_skeleton_step.use_head_weight_correction(),
      this.engine.edit_skeleton_step.get_preview_plane_height()
    )
  }
}
