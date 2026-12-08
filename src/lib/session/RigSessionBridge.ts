import { type Mesh2MotionEngine, type ProcessStepChange } from '../../Mesh2MotionEngine.ts'
import { ProcessStep } from '../enums/ProcessStep.ts'
import { type HandSkeletonType } from '../enums/SkeletonType.ts'
import { ModelPreviewDisplay } from '../enums/ModelPreviewDisplay.ts'
import { ModalDialog } from '../ModalDialog.ts'
import { type LiveModelSource, RigSessionAutosave, type RigSessionHost } from './RigSessionAutosave.ts'
import {
  type RigSessionDraft,
  type RigSessionModelSource,
  type RigSessionRigState,
  RigSessionStore
} from './RigSessionStore.ts'
import {
  apply_bone_transforms,
  capture_bone_transforms,
  capture_marker_positions
} from '../processes/edit-skeleton/SkeletonSnapshot.ts'
import { RestoreSessionBanner } from './RestoreSessionBanner.ts'
import { apply_model_geometry, capture_model_geometry } from '../processes/load-model/ModelGeometrySnapshot.ts'

/** How often bone edits are checked for changes while the skeleton is being edited. */
const AUTOSAVE_INTERVAL_MS = 1500
/** A model or skeleton file that hasn't loaded by then is treated as failed. */
const LOAD_TIMEOUT_MS = 120_000

async function wait_for_event (target: EventTarget, type: string, timeout_ms: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      target.removeEventListener(type, on_event)
      reject(new Error(`Timed out waiting for ${type}`))
    }, timeout_ms)
    const on_event = (): void => {
      clearTimeout(timer)
      resolve()
    }
    target.addEventListener(type, on_event, { once: true })
  })
}

function to_live_source (source: RigSessionModelSource): LiveModelSource {
  if (source.kind === 'reference') return source
  return { kind: 'file', file: new File([source.buffer], source.name, { type: source.type || 'application/octet-stream' }) }
}

/**
 * Connects the Auto-Rigger (create.html) to rig-session autosave: tells the autosave when
 * a model loads and while bones are edited, and offers to restore the last session.
 */
export class RigSessionBridge {
  private readonly autosave: RigSessionAutosave
  private banner: RestoreSessionBanner | null = null
  private restoring = false

  constructor (
    private readonly engine: Mesh2MotionEngine,
    private readonly store: RigSessionStore = new RigSessionStore()
  ) {
    this.autosave = new RigSessionAutosave(store, this.create_host())
    if (!store.is_available()) return
    this.listen()
  }

  /** Shows the restore banner if a session was saved and nothing has been loaded yet. */
  public async offer_restore (resume = false): Promise<void> {
    const draft = await this.store.load()
    if (draft === null || this.engine.process_step !== ProcessStep.LoadModel) return
    if (resume) {
      await this.restore(draft)
      return
    }

    const load_model_tools = document.querySelector('#load-model-tools')
    if (load_model_tools === null) return

    this.banner = new RestoreSessionBanner({
      display_name: draft.display_name,
      saved_at: draft.saved_at,
      has_rig: draft.rig !== null,
      on_resume: async () => { await this.restore(draft) },
      on_discard: () => {
        this.banner = null
        void this.autosave.clear()
      }
    })
    this.banner.mount(load_model_tools, load_model_tools.firstElementChild)
  }

  /** Loads the saved model and puts the skeleton, bones and markers back as they were. */
  public async restore (draft: RigSessionDraft): Promise<void> {
    this.restoring = true
    this.autosave.suspend()
    this.autosave.adopt_session(draft.session_id)
    try {
      const model_loaded = wait_for_event(this.engine.load_model_step, 'modelLoaded', LOAD_TIMEOUT_MS)
      this.engine.load_model_step.load_model_source(to_live_source(draft.source))
      await model_loaded // the engine has moved on to the Load Skeleton step by now

      const model = this.engine.load_model_step.model_meshes()
      const geometry_matches = draft.geometry === null || apply_model_geometry(model, draft.geometry.meshes)
      if (!geometry_matches) {
        console.warn('Saved model geometry does not match the reloaded model; using it as imported.')
      } else if (draft.geometry?.model_position !== undefined) {
        model.position.fromArray(draft.geometry.model_position)
      }
      if (draft.rig === null) return

      const load_skeleton = this.engine.load_skeleton_step
      load_skeleton.apply_saved_choices(draft.rig.skeleton_type, draft.rig.hand_skeleton_type as HandSkeletonType, draft.rig.skeleton_scale)
      const skeleton_loaded = wait_for_event(load_skeleton, 'skeletonLoaded', LOAD_TIMEOUT_MS)
      load_skeleton.reload_active_skeleton()
      await skeleton_loaded // ...and on to Edit Skeleton

      this.apply_rig(draft.rig, geometry_matches)
      if (draft.rig.step === ProcessStep.WeightPainting) {
        this.engine.process_step_changed(ProcessStep.WeightPainting)
      } else if (draft.rig.step === ProcessStep.AnimationsListing) {
        this.engine.process_step_changed(ProcessStep.BindPose)
      } else if (this.engine.mesh_preview_display_type === ModelPreviewDisplay.WeightPainted) {
        void this.engine.regenerate_weight_painted_preview_mesh()
      }
    } catch (error) {
      new ModalDialog('Could not restore session', error instanceof Error ? error.message : String(error)).show()
      throw error
    } finally {
      this.autosave.adopt_session(null) // in case the model never loaded
      this.restoring = false
      this.autosave.resume()
      this.autosave.save_rig_if_changed()
    }
  }

  /** Deletes the saved session (the rig was finished, or the user discarded it). */
  public async clear (): Promise<void> {
    await this.autosave.clear()
  }

  private apply_rig (rig: RigSessionRigState, geometry_matches: boolean): void {
    const edit_skeleton = this.engine.edit_skeleton_step
    const skeleton = edit_skeleton.skeleton()
    apply_bone_transforms(skeleton, rig.bones)

    // Restore missing markers, such as ankles in older sessions, from the saved bones.
    // The saved marker positions take precedence where present.
    this.engine.mixamo_marker_overlay?.sync_from_skeleton(skeleton)
    if (rig.markers !== null) {
      this.engine.mixamo_marker_overlay?.set_marker_positions(rig.markers)
    }

    // undo should not step back into the template pose the restore started from
    edit_skeleton.clear_undo_history()
    if (geometry_matches && rig.weight_overrides !== undefined) {
      edit_skeleton.weight_paint_manager.restore_overrides(rig.weight_overrides)
    }
  }

  private create_host (): RigSessionHost {
    return {
      get_model_source: () => this.engine.load_model_step.get_model_source(),
      get_display_name: () => this.engine.load_model_step.get_source_display_name(),
      capture_geometry: () => capture_model_geometry(this.engine.load_model_step.model_meshes()),
      capture_rig: () => this.capture_rig(),
      get_weight_revision: () => this.engine.edit_skeleton_step.weight_paint_manager.get_overrides_revision(),
      get_weight_overrides: () => this.engine.edit_skeleton_step.manual_weight_overrides()
    }
  }

  private capture_rig (): RigSessionRigState | null {
    const current_step = this.engine.process_step
    const step = current_step === ProcessStep.BindPose ? ProcessStep.AnimationsListing : current_step
    if (step !== ProcessStep.EditSkeleton && step !== ProcessStep.WeightPainting && step !== ProcessStep.AnimationsListing) return null
    const skeleton = this.engine.edit_skeleton_step.skeleton()
    if (skeleton.bones.length === 0) return null

    const load_skeleton = this.engine.load_skeleton_step
    return {
      skeleton_type: load_skeleton.skeleton_type(),
      hand_skeleton_type: load_skeleton.get_hand_skeleton_type(),
      skeleton_scale: load_skeleton.skeleton_scale(),
      bones: capture_bone_transforms(skeleton),
      markers: capture_marker_positions(this.engine.mixamo_marker_overlay?.get_markers() ?? null),
      step
    }
  }

  private listen (): void {
    const orientation_changed = (): void => {
      this.autosave.orientation_changed(this.engine.load_model_step.model_meshes().position.toArray())
    }
    const orient_history = this.engine.editor_history.orient
    orient_history.addEventListener('change', () => {
      if (this.engine.process_step === ProcessStep.LoadSkeleton && (orient_history.can_undo() || orient_history.can_redo())) {
        orientation_changed()
      }
    })
    this.engine.load_model_step.addEventListener('modelLoaded', () => {
      this.autosave.model_loaded()
      if (!this.restoring) {
        // a new model replaces whatever the banner was offering
        this.banner?.remove()
        this.banner = null
      }
    })

    this.engine.step_events.addEventListener('stepchanging', () => {
      // capture the last edits before the step change clears markers or rebuilds bones
      this.autosave.save_rig_if_changed()
    })
    this.engine.step_events.addEventListener('stepchanged', (event) => {
      const { from, to } = (event as CustomEvent<ProcessStepChange>).detail
      if (to === ProcessStep.EditSkeleton) {
        this.autosave.editing_started()
      } else if (to === ProcessStep.LoadSkeleton && from === ProcessStep.EditSkeleton) {
        orientation_changed()
      } else {
        this.autosave.save_rig_if_changed()
      }
    })

    const save_now = (): void => { this.autosave.save_rig_if_changed() }
    setInterval(save_now, AUTOSAVE_INTERVAL_MS)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') save_now()
    })
    window.addEventListener('pagehide', save_now)

    this.engine.before_autorig_handoff = async () => { await this.autosave.clear() }
  }
}
