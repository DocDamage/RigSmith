import * as THREE from 'three'
import { CustomTransformControls } from './lib/components/CustomTransformControls.ts'
import type { CustomViewHelper } from './lib/CustomViewHelper.ts'

import tippy from 'tippy.js'
import './environment.js'
import 'tippy.js/dist/tippy.css' // optional for styling

import { Utility } from './lib/Utilities.ts'
import { Generators } from './lib/Generators.ts'

import { UI } from './lib/UI.ts'

import { StepLoadModel } from './lib/processes/load-model/StepLoadModel.ts'
import { StepLoadSkeleton } from './lib/processes/load-skeleton/StepLoadSkeleton.ts'
import { StepEditSkeleton } from './lib/processes/edit-skeleton/StepEditSkeleton.ts'
import { MeshDragBonePlacement } from './lib/processes/edit-skeleton/MeshDragBonePlacement.ts'
import { MixamoMarkerOverlay } from './lib/processes/edit-skeleton/MixamoMarkerOverlay.ts'
import { MixamoMarkerRigSolver } from './lib/processes/edit-skeleton/MixamoMarkerRigSolver.ts'
import { JointMagnifier } from './lib/processes/edit-skeleton/JointMagnifier.ts'
import { project_joint_to_client } from './lib/processes/edit-skeleton/JointViewportProjection.ts'
import { StepAnimationsListing } from './lib/processes/animations-listing/StepAnimationsListing.ts'
import { ArmExtensionControl } from './lib/processes/animations-listing/ArmExtensionControl.ts'
import { DownloadSettings } from './lib/processes/export-to-file/DownloadSettings.ts'
import { StepExportToFile } from './lib/processes/export-to-file/StepExportToFile.ts'
import { StepWeightSkin } from './lib/processes/weight-skin/StepWeightSkin.ts'
import { StepWeightPainting } from './lib/processes/weight-painting/StepWeightPainting.ts'

import { ProcessStep } from './lib/enums/ProcessStep.ts'
import { type Bone, Group, Scene, type Skeleton, type Vector3 } from 'three'

import { SkeletonType } from './lib/enums/SkeletonType.ts'

import { CustomSkeletonHelper } from './lib/CustomSkeletonHelper.ts'
import { EventListeners } from './lib/EventListeners.ts'
import { ModelPreviewDisplay } from './lib/enums/ModelPreviewDisplay.ts'
import { TransformControlType } from './lib/enums/TransformControlType.ts'
import { TransformSpace } from './lib/enums/TransformSpace.ts'
import { ThemeManager } from './lib/ThemeManager.ts'
import { SettingsDropdownManager } from './lib/SettingsDropdownManager.ts'
import { ModalDialog } from './lib/ModalDialog.ts'
import { SceneEnvironmentManager } from './lib/SceneEnvironmentManager.ts'
import { EditorViewport } from './lib/EditorViewport.ts'
import { EditorExportService } from './lib/processes/export-to-file/EditorExportService.ts'
import { DOMUtilities } from './lib/DOMUtilities.ts'
import { PlatformManager } from './lib/PlatformManager.ts'
import { NetworkStatusManager } from './lib/NetworkStatusManager.ts'
import { ProModeManager } from './lib/ProModeManager.ts'
import { WorkbenchLauncher } from './lib/workbench/WorkbenchLauncher.ts'
import { WorkbenchViewport } from './lib/workbench/WorkbenchViewport.ts'
import { type HandSkeletonType } from './lib/enums/SkeletonType.ts'
import { HistoryManager } from './lib/history/HistoryManager.ts'
import { EditorHistory } from './lib/history/EditorHistory.ts'

import { RiggingWorkflow } from './lib/RiggingWorkflow.ts'
export type { ProcessStepChange } from './lib/RiggingWorkflow.ts'

export class Mesh2MotionEngine {
  public readonly camera = Generators.create_camera()
  public readonly renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })

  public readonly transform_controls: CustomTransformControls = new CustomTransformControls(this.camera, this.renderer.domElement)
  public is_transform_controls_dragging: boolean = false
  public readonly transform_controls_hover_distance: number = 0.02 // distance to hover over bones to select them
  public is_model_gizmo_active: boolean = false
  public readonly mesh_drag_bone_placement: MeshDragBonePlacement
  public readonly mixamo_marker_overlay: MixamoMarkerOverlay | null = null

  /** Runs after the rigged character is stored for the Studio, before the page navigates there. */
  public before_autorig_handoff: (() => Promise<void>) | null = null

  public get view_helper (): CustomViewHelper | undefined {
    return this.scene_environment.get_view_helper()
  }

  // has UI elements on the HTML page that we will reference/use
  public scene: Scene
  public theme_manager: ThemeManager
  public settings_dropdown_manager: SettingsDropdownManager | undefined
  public ui: UI
  public load_model_step: StepLoadModel
  public load_skeleton_step: StepLoadSkeleton
  public edit_skeleton_step: StepEditSkeleton
  public weight_skin_step: StepWeightSkin
  public weight_painting_step: StepWeightPainting
  public animations_listing_step: StepAnimationsListing
  public download_settings: DownloadSettings
  public file_export_step: StepExportToFile
  private readonly export_service: EditorExportService

  // for looking at specific bones
  private readonly workflow: RiggingWorkflow

  public get process_step (): ProcessStep {
    return this.workflow.process_step
  }

  public get step_events (): EventTarget {
    return this.workflow.step_events
  }
  public skeleton_helper: CustomSkeletonHelper | undefined = undefined

  public debugging_visual_object: Group = new Group()

  // when editing the skeleton, what type of mesh will we see
  public mesh_preview_display_type: ModelPreviewDisplay = ModelPreviewDisplay.Textured
  public transform_controls_type: TransformControlType = TransformControlType.Translation
  public transform_space_type: TransformSpace = TransformSpace.Global

  // pages that animate their own model (like the Composer) provide it here, so shared controls like wireframe find it
  private active_skinned_meshes_provider: (() => THREE.SkinnedMesh[]) | null = null
  private readonly scene_environment: SceneEnvironmentManager
  private readonly eventListeners: EventListeners
  private readonly viewport: EditorViewport
  public readonly workbench: WorkbenchLauncher // code-split: loads the real workbench on first open

  /** App-wide undo/redo: routes Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y to the editor in front. */
  public readonly history = new HistoryManager()
  public readonly editor_history: EditorHistory

  constructor () {
    this.initialize_shared_dom_mounts()

    // this will add a platform CSS file if we are running our desktop app
    new PlatformManager().init();
    new NetworkStatusManager();

    this.eventListeners = new EventListeners(this)

    this.scene = new Scene()
    this.theme_manager = new ThemeManager()
    this.ui = UI.getInstance()
    this.settings_dropdown_manager = undefined

    // setting up steps
    this.load_model_step = new StepLoadModel()
    this.load_skeleton_step = new StepLoadSkeleton(this.scene)
    this.edit_skeleton_step = new StepEditSkeleton()
    this.weight_skin_step = new StepWeightSkin()
    this.weight_painting_step = new StepWeightPainting(this)
    this.animations_listing_step = new StepAnimationsListing(this.theme_manager)
    this.download_settings = new DownloadSettings()
    this.file_export_step = new StepExportToFile()
    this.export_service = new EditorExportService(this.download_settings, this.file_export_step)
    this.mesh_drag_bone_placement = new MeshDragBonePlacement(
      this.camera,
      this.renderer.domElement,
      this.edit_skeleton_step,
      this.load_model_step,
      this.weight_skin_step,
      this.transform_controls_hover_distance
    )

    this.scene_environment = new SceneEnvironmentManager(
      this.scene,
      this.renderer,
      this.camera,
      this.transform_controls,
      this.theme_manager,
      this.mesh_drag_bone_placement
    )

    this.settings_dropdown_manager = new SettingsDropdownManager(this.scene_environment)

    this.scene_environment.setup_environment()
    this.viewport = new EditorViewport(this.renderer, this.scene, this.camera, this.scene_environment)
    const viewport_stage = document.getElementById('viewport-stage')
    const magnifier_toggle = document.querySelector<HTMLInputElement>('#mx-joint-magnifier-toggle')
    const magnifier = viewport_stage === null || magnifier_toggle === null ? null : new JointMagnifier(viewport_stage)
    if (viewport_stage !== null && document.body.classList.contains('mx-create-page')) {
      this.mixamo_marker_overlay = new MixamoMarkerOverlay(viewport_stage, this.renderer.domElement, this.camera)
      const orbit_controls = this.scene_environment.get_orbit_controls()
      if (orbit_controls !== undefined) {
        this.mixamo_marker_overlay.set_orbit_controls(orbit_controls)
      }
      this.mixamo_marker_overlay.set_on_markers_updated(() => {
        if (this.process_step === ProcessStep.EditSkeleton) {
          this.mixamo_marker_overlay?.apply_to_skeleton(this.edit_skeleton_step.skeleton())
        }
      })
    }
    this.workflow = new RiggingWorkflow(this, () => { this.dispose_skeleton_helper() })
    this.eventListeners.addEventListeners()
    this.workbench = new WorkbenchLauncher({
      get_scene: () => this.scene,
      get_active_skinned_meshes: () => this.active_skinned_meshes(),
      get_active_clips: () => this.animations_listing_step.get_loaded_clips_map(),
      get_current_clip_id: () => this.animations_listing_step.get_current_playing_id(),
      play_clip: (clipId) => this.animations_listing_step.play_animation(clipId),
      pause_clip: () => this.animations_listing_step.get_animation_player().pause(),
      history: this.history,
      viewport: new WorkbenchViewport(() => this.scene, this.transform_controls, this.renderer.domElement),
      get_skeleton_type: () => this.load_skeleton_step.skeleton_type(),
      get_attached_props: () => this.animations_listing_step.get_attached_props(),
      export_baked_clip: async (clip, format, name, meshes = this.active_skinned_meshes()) => {
        await this.export_service.export_baked_clip(clip, format, name, meshes)
      },
      build_character_glb_bytes: (clips, meshes, preserveKeys) => this.export_service.build_character_glb_bytes(clips, meshes, preserveKeys)
    })
    this.editor_history = new EditorHistory(this)
    this.workbench.mount()
    this.animations_listing_step.addEventListener('clip-playing', () => {
      this.workbench.get()?.host_clip_changed()
    })
    this.process_step_changed(ProcessStep.LoadModel)
    this.viewport.start((delta_time) => {
      if (this.process_step === ProcessStep.AnimationsListing) {
        this.animations_listing_step.frame_change(delta_time)
      } else if (this.process_step === ProcessStep.WeightPainting) {
        this.weight_painting_step.frame_change(delta_time)
      }
    }, (delta_time) => {
      this.workbench.frame_change(delta_time)
      this.mixamo_marker_overlay?.update_screen_positions()
    }, (canvas) => {
      if (magnifier === null) return
      let target: THREE.Vector2 | null = null
      if (this.process_step === ProcessStep.EditSkeleton && magnifier_toggle?.checked === true &&
        !this.edit_skeleton_step.is_weight_painting_enabled()) {
        if (this.is_mixamo_marker_mode_active()) {
          target = this.mixamo_marker_overlay?.magnifier_target() ?? null
        } else if (this.is_transform_controls_dragging || this.is_mesh_drag_mode_dragging) {
          const selected = this.edit_skeleton_step.get_currently_selected_bone()
          if (selected !== null) {
            target = project_joint_to_client(selected.getWorldPosition(new THREE.Vector3()), this.camera, canvas.getBoundingClientRect())
          }
        }
      }
      magnifier.update(canvas, target)
    })
    this.inject_build_version()
    this.setup_tooltips()
    ProModeManager.getInstance().set_switch_blocker(() => (
      this.is_transform_controls_dragging || this.is_mesh_drag_mode_dragging ||
      this.mixamo_marker_overlay?.is_dragging() === true || this.weight_paint_source !== null
        ? 'Finish the current viewport edit before switching modes.'
        : null
    ))
    ProModeManager.getInstance().addEventListener('pro-mode-changed', () => {
      this.sync_pro_mode_step_state()
    })
  }

  public get_theme_manager(): ThemeManager {
    return this.theme_manager
  }

  /** Eventually make the scene its own singleton/manager class
   * that we can inject into other classes that need it
   */
  public get_scene (): Scene {
    return this.scene
  }

  /* Add this attribute to an HTML element to give it a tooltip */
  private setup_tooltips (): void {
    tippy('[data-tippy-content]', { theme: 'mesh2motion' })
  }

  // for the release, let's just show the first N characters of the commit SHA
  // then the branch we used to build. This comes from Cloudflare build process
  private inject_build_version (): void {
    if (this.ui.dom_build_version !== null) {
      const commit_sha: string = (window.CLOUDFLARE_COMMIT_SHA ?? '').slice(0, 9)
      const branch: string = window.CLOUDFLARE_BRANCH ?? ''

      this.ui.dom_build_version.innerHTML = `git:${commit_sha}-${branch}`
    }
  }

  public set_camera_position (position: Vector3): void {
    this.scene_environment.set_camera_position(position)
  }

  /** Trigger a gentle camera shake transition effect. */
  public shake_camera (intensity?: number, duration?: number): void {
    this.viewport.shake_camera(intensity, duration)
  }

  public set_zoom_limits (min_distance: number, max_distance: number): void {
    this.scene_environment.set_zoom_limits(min_distance, max_distance)
  }

  public set_fog_enabled (enabled: boolean): void {
    this.scene_environment.set_fog_enabled(enabled)
  }

  /**
   * Registers a callback that runs every frame before the scene renders.
   * Pages that drive their own animation (like the Composer) use this instead of a separate render loop.
   */
  public add_frame_listener (listener: (delta_time: number) => void): void {
    this.viewport.add_frame_listener(listener)
  }

  public set_active_skinned_meshes_provider (provider: () => THREE.SkinnedMesh[]): void {
    this.active_skinned_meshes_provider = provider
  }

  /**
   * Skinned meshes currently shown and animated in the viewport.
   */
  public active_skinned_meshes (): THREE.SkinnedMesh[] {
    if (this.active_skinned_meshes_provider !== null) {
      return this.active_skinned_meshes_provider()
    }
    if (this.process_step === ProcessStep.WeightPainting) {
      return this.weight_painting_step.active_skinned_meshes()
    }
    return this.animations_listing_step.active_skinned_meshes()
  }

  public enable_orbit_controls (enabled: boolean): void {
    this.scene_environment.enable_orbit_controls(enabled)
  }

  public regenerate_floor_grid (): void {
    this.scene_environment.regenerate_floor_grid()
  }

  public regenerate_skeleton_helper (new_skeleton: Skeleton, helper_name = 'Skeleton Helper'): void {
    // if skeleton helper exists...remove it
    this.dispose_skeleton_helper()

    // no color passed, so bone shapes and joints both use the bone category colors
    this.skeleton_helper = new CustomSkeletonHelper(this.find_skeleton_root_bone(new_skeleton))
    this.skeleton_helper.name = helper_name
    this.scene.add(this.skeleton_helper)
  }

  // Returns the topmost bone whose parent is not also tracked in the skeleton.
  // Using bones[0] directly failed for custom rigs where the exporter stored
  // bones in non-hierarchical order, causing getBoneList to miss every bone
  // outside bones[0]'s subtree.
  private find_skeleton_root_bone (skeleton: Skeleton): Bone {
    const bone_set = new Set<Bone>(skeleton.bones)
    for (const bone of skeleton.bones) {
      if (!bone_set.has(bone.parent as Bone)) {
        return bone
      }
    }
    return skeleton.bones[0]
  }

  /**
   * Takes the current skeleton helper out of the scene and releases its GPU
   * resources. Skipping the dispose leaked a geometry, materials and an
   * instance matrix buffer on every rebuild, and rebuilds happen on every
   * skeleton edit undo/redo.
   */
  private dispose_skeleton_helper (): void {
    if (this.skeleton_helper === undefined) {
      return
    }

    this.scene.remove(this.skeleton_helper)
    this.skeleton_helper.dispose()
    this.skeleton_helper = undefined
  }

  public sync_skeleton_helper_joint_visibility (): void {
    if (this.skeleton_helper === undefined) {
      return
    }

    const is_edit_skeleton_step = this.process_step === ProcessStep.EditSkeleton
    const using_mixamo_markers = this.is_mixamo_marker_mode_active()

    this.skeleton_helper.visible = !using_mixamo_markers && (
      is_edit_skeleton_step ||
      this.process_step === ProcessStep.WeightPainting ||
      (this.ui.dom_show_skeleton_checkbox?.checked ?? false)
    )

    this.skeleton_helper.setJointsVisible(is_edit_skeleton_step && !using_mixamo_markers)
    this.skeleton_helper.setHideRightSideJoints(
      is_edit_skeleton_step && this.edit_skeleton_step.is_mirror_mode_enabled()
    )
  }

  public is_mixamo_marker_mode_active (): boolean {
    return this.mixamo_marker_overlay !== null &&
      this.process_step === ProcessStep.EditSkeleton &&
      !ProModeManager.getInstance().is_pro() &&
      this.load_skeleton_step.skeleton_type() === SkeletonType.Human
  }

  public sync_pro_mode_step_state (): void {
    const is_pro = ProModeManager.getInstance().is_pro()

    if (this.process_step === ProcessStep.LoadSkeleton) {
      this.load_skeleton_step.sync_preview_skeleton_visibility()
      if (this.is_model_gizmo_active) {
        this.transform_controls.enabled = is_pro
      }
      return
    }

    if (this.process_step === ProcessStep.EditSkeleton && this.mixamo_marker_overlay !== null) {
      const use_markers = this.is_mixamo_marker_mode_active()
      if (use_markers) {
        // Sync marker pins from current skeleton if switching back from Pro
        this.mixamo_marker_overlay.sync_from_skeleton(this.edit_skeleton_step.skeleton())
        this.mixamo_marker_overlay.set_visible(true)
        this.changed_model_preview_display(ModelPreviewDisplay.Textured)
        this.transform_controls.detach()
        this.transform_controls.enabled = false
      } else {
        this.mixamo_marker_overlay.set_visible(false)
        this.update_edit_bone_interaction_mode()
        const selected = this.edit_skeleton_step.get_currently_selected_bone()
        if (selected !== null && this.transform_controls.enabled) this.transform_controls.attach(selected)
      }
      this.sync_skeleton_helper_joint_visibility()
    }
  }

  public reload_human_lod_in_marker_mode (hand_type: HandSkeletonType): void {
    this.load_skeleton_step.set_hand_skeleton_type(hand_type)
    this.load_skeleton_step.reload_active_skeleton()
  }

  public async finish_autorig_to_studio (): Promise<void> {
    const meshes = this.weight_skin_step.final_skinned_meshes()
    if (meshes.length === 0) {
      throw new Error('No rigged meshes found to hand off to Studio.')
    }

    const thumbnail_data_url = this.viewport.capture_thumbnail()
    let expand_arms = 0
    if (this.mixamo_marker_overlay !== null) {
      const markers = this.mixamo_marker_overlay.get_markers()
      if (markers !== null) {
        expand_arms = MixamoMarkerRigSolver.estimate_arm_extension_offset(
          markers,
          this.mixamo_marker_overlay.get_mesh_bounds()
        )
      }
    }

    await this.export_service.save_studio_handoff(meshes, {
      name: this.load_model_step.get_source_display_name(),
      skeleton_type: this.load_skeleton_step.skeleton_type(),
      skeleton_scale: this.load_skeleton_step.skeleton_scale(),
      expand_arms,
      thumbnail_data_url
    })

    await this.before_autorig_handoff?.()
    window.location.href = '/?tab=animations'
  }

  public update_a_pose_options_visibility (): void {
    ArmExtensionControl.getInstance().set_visible(
      this.load_skeleton_step.skeleton_type() === SkeletonType.Human
    )
  }

  public handle_transform_controls_moving (): void {
    if (this.process_step !== ProcessStep.EditSkeleton || this.is_model_gizmo_active) { return }

    const selected_bone: Bone = this.transform_controls.object as Bone

    if (this.edit_skeleton_step.is_mirror_mode_enabled()) {
      this.edit_skeleton_step.apply_mirror_mode(selected_bone, this.transform_controls.getMode())
    }

    if (this.edit_skeleton_step.independent_bone_movement.is_enabled() &&
        this.transform_controls.getMode() === 'translate') {
      const mirror_bone = this.edit_skeleton_step.is_mirror_mode_enabled()
        ? this.edit_skeleton_step.find_mirror_bone(selected_bone)
        : undefined
      this.edit_skeleton_step.independent_bone_movement.apply(selected_bone, mirror_bone)
    }
  }

  // --- Model position gizmo (step 2) ---

  public enable_model_gizmo (): void {
    this.is_model_gizmo_active = true
    this.transform_controls.attach(this.load_model_step.model_meshes())
    this.transform_controls.setMode('translate')
    this.transform_controls.enabled = true
  }

  public handle_mesh_drag_mode_mouse_down (mouse_event: MouseEvent | PointerEvent): boolean {
    return this.mesh_drag_bone_placement.handle_mouse_down(mouse_event)
  }

  public handle_mesh_drag_mode_mouse_move (mouse_event: MouseEvent | PointerEvent): void {
    this.mesh_drag_bone_placement.handle_mouse_move(mouse_event)
  }

  public handle_mesh_drag_mode_mouse_up (): void {
    const did_end_drag = this.mesh_drag_bone_placement.handle_mouse_up()

    if (!did_end_drag) {
      return
    }

    if (this.process_step === ProcessStep.EditSkeleton &&
      this.mesh_preview_display_type === ModelPreviewDisplay.WeightPainted) {
      void this.regenerate_weight_painted_preview_mesh()
    }
  }

  private weight_paint_pointer_id: number | null = null
  private weight_paint_source: 'edit' | 'weight_painting' | null = null

  /**
   * Handles a left-button press in a weight paint mode, painting or picking at
   * the initial raycast hit.
   * @returns true when the press hit the mesh and was claimed for painting or
   * picking. Returning false leaves the press to OrbitControls, so a drag that
   * started on empty space rotates the camera instead of painting.
   */
  public handle_weight_paint_pointer_down (event: PointerEvent): boolean {
    const edit_step_painting = this.process_step === ProcessStep.EditSkeleton &&
      this.edit_skeleton_step.is_weight_painting_enabled()
    const weight_painting_step_painting = this.process_step === ProcessStep.WeightPainting &&
      this.weight_painting_step.is_draw_mode_active()
    const weight_painting_step_picking = this.process_step === ProcessStep.WeightPainting &&
      this.weight_painting_step.is_bone_picking_enabled()

    // the bone picker takes priority over the brush
    if (weight_painting_step_picking) {
      const picked_intersection = this.weight_paint_intersection(event,
        this.weight_painting_step.active_skinned_meshes())
      if (picked_intersection !== null) {
        this.weight_painting_step.pick_bone(picked_intersection)
      }
      return picked_intersection !== null
    }

    // Shift + click switches bones without arming the picker first
    if (weight_painting_step_painting && event.shiftKey) {
      const picked_intersection = this.weight_paint_intersection(event,
        this.weight_painting_step.active_skinned_meshes())
      if (picked_intersection !== null) {
        this.weight_painting_step.pick_bone(picked_intersection)
      }
      return picked_intersection !== null
    }

    let intersection: THREE.Intersection | null
    if (edit_step_painting) {
      const group = this.weight_skin_step.weight_painted_mesh_group()
      if (group === null || !group.visible) { return false }
      this.weight_paint_source = 'edit'
      intersection = this.weight_paint_intersection(event,
        group.children.filter(child => child.userData.weight_painted === true))
    } else if (weight_painting_step_painting) {
      this.weight_paint_source = 'weight_painting'
      intersection = this.weight_paint_intersection(event, this.weight_painting_step.active_skinned_meshes())
    } else {
      return false
    }

    if (intersection === null) {
      this.weight_paint_source = null
      return false
    }

    this.weight_paint_pointer_id = event.pointerId
    if (this.weight_paint_source === 'edit') {
      this.edit_skeleton_step.begin_weight_paint_stroke()
      this.edit_skeleton_step.paint_weights(intersection, this.camera)
    } else {
      this.weight_painting_step.begin_weight_paint_stroke()
      this.weight_painting_step.paint_weights(intersection, this.camera)
      this.weight_painting_step.update_brush_cursor(event, intersection)
    }
    return true
  }

  /** @returns true when the pointer is over a paintable mesh */
  public handle_weight_paint_pointer_move (event: PointerEvent): boolean {
    if (this.weight_paint_pointer_id !== event.pointerId || this.weight_paint_source === null) { return false }

    const targets = this.weight_paint_source === 'edit'
      ? this.weight_skin_step.weight_painted_mesh_group()?.children.filter(child => child.userData.weight_painted === true) ?? []
      : this.weight_painting_step.active_skinned_meshes()

    const intersection = this.weight_paint_intersection(event, targets)
    if (intersection === null) {
      // re-entering the mesh should not sweep a stroke across the gap
      if (this.weight_paint_source === 'edit') {
        this.edit_skeleton_step.reset_weight_paint_dab_path()
      } else {
        this.weight_painting_step.reset_paint_dab_path()
        this.weight_painting_step.update_brush_cursor(event, null)
      }
      return false
    }

    if (this.weight_paint_source === 'edit') {
      this.edit_skeleton_step.paint_weights(intersection, this.camera)
    } else {
      this.weight_painting_step.paint_weights(intersection, this.camera)
      // reuse this raycast for the outline instead of casting again
      this.weight_painting_step.update_brush_cursor(event, intersection)
    }
    return true
  }

  /**
   * Positions the brush outline on the skinned mesh under the pointer.
   * @returns true when the pointer is over a paintable mesh
   */
  public update_weight_paint_brush_cursor (event: PointerEvent): boolean {
    if (this.process_step !== ProcessStep.WeightPainting) { return false }

    const intersection = this.weight_paint_intersection(event,
      this.weight_painting_step.active_skinned_meshes())
    this.weight_painting_step.update_brush_cursor(event, intersection)
    return intersection !== null && intersection.object instanceof THREE.SkinnedMesh
  }

  /** Shows the paint crosshair only while hovering the weight preview mesh. */
  public update_edit_weight_paint_cursor (event: PointerEvent): void {
    if (this.process_step !== ProcessStep.EditSkeleton) { return }

    const group = this.weight_skin_step.weight_painted_mesh_group()
    const targets = group !== null && group.visible
      ? group.children.filter(child => child.userData.weight_painted === true)
      : []
    const over_mesh = this.weight_paint_intersection(event, targets) !== null
    this.renderer.domElement.style.cursor = over_mesh ? 'crosshair' : ''
  }

  /** Shows the bone the picker would select under the pointer. */
  public update_weight_paint_picker_hover (event: PointerEvent, shift_pick_active: boolean = false): void {
    if (this.process_step !== ProcessStep.WeightPainting) { return }

    const intersection = this.weight_paint_intersection(event,
      this.weight_painting_step.active_skinned_meshes())
    this.weight_painting_step.update_picker_hover(intersection, shift_pick_active)
  }

  public handle_weight_paint_pointer_up (event: PointerEvent): void {
    if (this.weight_paint_pointer_id !== event.pointerId) { return }
    if (this.weight_paint_source === 'edit') {
      this.edit_skeleton_step.end_weight_paint_stroke()
    } else if (this.weight_paint_source === 'weight_painting') {
      this.weight_painting_step.end_weight_paint_stroke()
    }
    this.weight_paint_pointer_id = null
    this.weight_paint_source = null
  }

  private weight_paint_intersection (event: MouseEvent | PointerEvent,
    targets: THREE.Object3D[]): THREE.Intersection | null {
    if (targets.length === 0) { return null }

    const raycaster = new THREE.Raycaster()
    raycaster.setFromCamera(Utility.normalized_mouse_position(event), this.camera)
    return raycaster.intersectObjects(targets, false)[0] ?? null
  }

  public update_edit_bone_interaction_mode (): void {
    if (this.is_mixamo_marker_mode_active()) {
      this.transform_controls.detach()
      this.transform_controls.enabled = false
      return
    }
    this.mesh_drag_bone_placement.sync_interaction_mode(this.process_step, this.transform_controls)
    this.is_transform_controls_dragging = false
  }

  public get is_mesh_drag_mode_dragging (): boolean {
    return this.mesh_drag_bone_placement.is_dragging()
  }

  public process_step_changed (step: ProcessStep): ProcessStep {
    return this.workflow.change(step)
  }

  public prepare_character (): void {
    this.workflow.prepare_character()
  }

  public activate_custom_rigged_meshes (meshes: THREE.SkinnedMesh[], type: SkeletonType, scale: number): void {
    this.workflow.activate_custom_rigged_meshes(meshes, type, scale)
  }

  public async regenerate_weight_painted_preview_mesh (): Promise<void> {
    await this.workflow.regenerate_weight_painted_preview_mesh()
  }

  public setup_weight_skinning_config (): void {
    this.workflow.setup_weight_skinning_config()
  }

  // the retargeting functionality also uses, so expose this out publicly
  public show_animation_player (show: boolean): void {
    if (this.ui.dom_animation_player === null) {
      console.error('Cannot find animation player DOM element to show/hide')
      return
    }

    if (show) {
      this.ui.dom_animation_player.style.display = 'flex'
      return
    }

    this.ui.dom_animation_player.style.display = 'none'
  }

  public changed_model_preview_display (mesh_textured_display_type: ModelPreviewDisplay): void {
    this.mesh_preview_display_type = mesh_textured_display_type

    // show/hide loaded textured model depending on view
    this.load_model_step.model_meshes().visible = this.mesh_preview_display_type === ModelPreviewDisplay.Textured

    if (this.mesh_preview_display_type === ModelPreviewDisplay.WeightPainted) {
      void this.regenerate_weight_painted_preview_mesh()
    }

    // show/hide weight painted mesh depending on view
    this.weight_skin_step.weight_painted_mesh_group().visible =
      this.mesh_preview_display_type === ModelPreviewDisplay.WeightPainted

    this.edit_skeleton_step.set_weight_paint_available(
      this.mesh_preview_display_type === ModelPreviewDisplay.WeightPainted)
  }

  public changed_transform_controls_mode (radio_button_selected: string): void {
    switch (radio_button_selected) {
      case 'translate':
        this.transform_controls_type = TransformControlType.Translation
        this.transform_controls.setMode('translate')
        break
      case 'rotation':
        this.transform_controls_type = TransformControlType.Rotation
        this.transform_controls.setMode('rotate')
        break
      default:
        console.warn(`Unknown transform mode selected: ${radio_button_selected}`)
        break
    }
  }

  public changed_transform_controls_space (radio_button_selected: TransformSpace | undefined): void {
    if (radio_button_selected) {
      this.transform_space_type = radio_button_selected
      this.transform_controls.setSpace(radio_button_selected as 'world' | 'local')
    } else {
      console.warn(`Unknown transform space selected`)
    }
  }

  public handle_transform_controls_mouse_down (mouse_event: MouseEvent | PointerEvent): void {
    // primary click is made for rotating around 3d scene
    const is_primary_button_click = mouse_event.button === 0

    if (is_primary_button_click === false) { return }

    if (this.edit_skeleton_step.skeleton()?.bones === undefined) { return }

    // when we are done with skinned mesh, we shouldn't be editing transforms
    if (!this.transform_controls.enabled) {
      return
    }

    // we will change which skeleton we do an intersection test with
    // depending on what step we are on. We are either moving the setup skeleton
    // or moving the bind pose skeleton
    const skeleton_to_test: Skeleton | undefined = this.edit_skeleton_step.skeleton()

    // if no skeleton to test, abort
    if (skeleton_to_test === undefined) {
      console.warn('No skeleton to test for intersection, aborting transform controls mouse down')
      return
    }

    // this returns 3 values, so we can destructure them. do not remove any of these
    // even if one of them is not used, otherwise there will be weird issues
    const [closest_bone, _closest_bone_index, closest_distance] = Utility.raycast_closest_bone_test(this.camera, mouse_event, skeleton_to_test)

    // don't allow to select root bone for now
    if (closest_bone?.name === 'root') {
      return
    }

    if (!this.edit_skeleton_step.is_bone_selectable(closest_bone)) {
      return
    }

    // only do selection if we are close
    // the orbit controls also have panning with alt-click, so we don't want to interfere with that
    if (closest_distance === null || closest_distance > this.transform_controls_hover_distance) {
      return
    }

    if (closest_bone !== null) {
      this.transform_controls.attach(closest_bone)
      this.edit_skeleton_step.set_currently_selected_bone(closest_bone)
    } else {
      this.edit_skeleton_step.set_currently_selected_bone(null)
    }
  }

  public remove_skinned_meshes_from_scene (): void {
    const existing_skinned_meshes = this.scene.children.filter((child: THREE.Object3D) => child.name.includes('Skinned Mesh'))
    existing_skinned_meshes.forEach((existing_skinned_mesh: THREE.Object3D) => {
      Utility.remove_object_with_children(existing_skinned_mesh)
    })
  }

  public remove_imported_model (): void {
    if (this.load_model_step.model_meshes() !== undefined) {
      const imported_model = this.scene.getObjectByName('Imported Model')
      if (imported_model !== undefined) {
        this.scene.remove(imported_model)
      }
    }
  }

  public remove_weight_painted_mesh_preview (): void {
    if (this.load_model_step.model_meshes() !== undefined) {
      const weight_painted_mesh = this.scene.getObjectByName('Weight Painted Mesh Preview')
      if (weight_painted_mesh !== undefined) {
        this.scene.remove(weight_painted_mesh)
      }
    }
  }

  /**
   * Discard the manual weight overrides and re-run skinning so the meshes get
   * the automatic solver weights again.
   */
  public reset_weights_to_auto (): void {
    this.edit_skeleton_step.reset_weight_paint_overrides()
    this.process_step_changed(ProcessStep.WeightPainting)
  }

  /** Leave the skinned preview steps and return to positioning the skeleton. */
  public back_to_edit_skeleton (): void {
    this.remove_skinned_meshes_from_scene() // clear any existing skinned meshes
    this.debugging_visual_object = Utility.regenerate_debugging_scene(this.scene)
    this.process_step_changed(ProcessStep.EditSkeleton)

    // reset current bone selection for edit skeleton step
    this.edit_skeleton_step.set_currently_selected_bone(null)

    // reset the undo/redo system
    this.edit_skeleton_step.clear_undo_history()
  }

  public show_contributors_dialog (): void {
    new ModalDialog('Contributors', Generators.get_contributors_list()).show()
  }

  public show_learning_resources_dialog (): void {
    new ModalDialog('Learning Resources', Generators.get_learning_resources_html()).show()
  }


  /**
   * Populate shared HTML fragments that are reused across app pages.
   * This runs before UI/Theme initialization so expected DOM IDs exist
   * when singleton classes bind their element references and listeners.
   */
  private initialize_shared_dom_mounts (): void {
    const top_nav_links_mount = document.querySelector('#top-nav-links-mount')
    if (top_nav_links_mount instanceof HTMLElement) {
      DOMUtilities.populate_top_nav_links(top_nav_links_mount)
    }

    const header_ui_mount = document.querySelector('#header-ui-mount')
    if (header_ui_mount instanceof HTMLElement) {
      DOMUtilities.populate_header_controls(header_ui_mount)
    }

    const animation_player_mount = document.querySelector('#animation-player-mount')
    if (animation_player_mount instanceof HTMLElement) {
      DOMUtilities.populate_animation_player(animation_player_mount)
    }

    const arm_extension_mount = document.querySelector('#arm-extension-mount')
    if (arm_extension_mount instanceof HTMLElement) {
      DOMUtilities.populate_arm_extension_controls(arm_extension_mount)
    }

    const download_control_mount = document.querySelector('#download-control-mount')
    if (download_control_mount instanceof HTMLElement) {
      DOMUtilities.populate_download_control(download_control_mount)
    }

    const settings_dropdown_mount = document.querySelector('#settings-dropdown-mount')
    if (settings_dropdown_mount instanceof HTMLElement) {
      DOMUtilities.populate_settings_dropdown(settings_dropdown_mount)
    }

    // the UI singleton may already exist at this point (the retarget module builds its
    // PropsManager as a field initializer, before this engine), so it cached null refs for
    // every element injected above. Re-query the DOM so those controls work.
    UI.getInstance().initialize_dom_elements()
    ProModeManager.getInstance().bind_toggle_controls()
  }

} // end Mesh2Motion Engine
