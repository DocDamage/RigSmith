import { type Mesh, type Object3D } from 'three'
import { type Mesh2MotionEngine } from '../../Mesh2MotionEngine.ts'
import { ProcessStep } from '../enums/ProcessStep.ts'
import { ModelCleanupUtility } from '../processes/load-model/ModelCleanupUtility.ts'
import {
  apply_model_geometry,
  capture_model_geometry,
  type ModelGeometrySnapshot
} from '../processes/load-model/ModelGeometrySnapshot.ts'
import {
  apply_bone_transforms,
  type BoneTransformSnapshot,
  capture_bone_transforms,
  capture_marker_positions,
  type Vec3Tuple
} from '../processes/edit-skeleton/SkeletonSnapshot.ts'
import { CommandHistory, GestureRecorder, snapshot_command, type UndoTarget } from './CommandHistory.ts'
import { type HistoryManager } from './HistoryManager.ts'

interface MarkerEditState {
  bones: BoneTransformSnapshot[]
  markers: Record<string, Vec3Tuple> | null
}

type Axis = 'x' | 'y' | 'z'

/** Context priorities: the most specific editor in front wins. */
const PRIORITY = {
  workbench: 50,
  weight_paint_step: 40,
  edit_weight_paint: 30,
  markers: 20,
  bones: 10,
  orient: 10
} as const

function first_vertex_y (root: Object3D): number | null {
  let y: number | null = null
  root.traverse((child) => {
    if (y === null && child.type === 'Mesh') {
      const position = (child as Mesh).geometry.getAttribute('position')
      if (position !== undefined && position.count > 0) y = position.getY(0)
    }
  })
  return y
}

/**
 * Registers every editor's undo stack with the app-wide {@link HistoryManager}, and adds
 * undo where there was none:
 * - Standard-mode joint markers (drags and "Reset Markers")
 * - Orienting the model before the skeleton is placed (rotate, floor align, reset, gizmo)
 * - Redo for weight-paint strokes made while positioning bones
 *
 * The existing stacks (bone transforms, weight-paint strokes, Workbench layer edits) stay
 * where they are; this only routes undo/redo to whichever one is in front.
 */
export class EditorHistory {
  /** Marker edits in the Standard-mode Auto-Rigger */
  public readonly markers = new CommandHistory()
  /** Rotate / align / move edits in the Load Skeleton ("Orient") step */
  public readonly orient = new CommandHistory()

  private readonly marker_gesture: GestureRecorder<MarkerEditState>
  private readonly model_gizmo_gesture: GestureRecorder<Vec3Tuple>

  constructor (private readonly engine: Mesh2MotionEngine) {
    this.marker_gesture = new GestureRecorder(this.markers, 'Move markers',
      () => this.capture_marker_state(),
      (state) => { this.restore_marker_state(state) })
    this.model_gizmo_gesture = new GestureRecorder(this.orient, 'Move model',
      () => this.engine.load_model_step.model_meshes().position.toArray() as Vec3Tuple,
      (position) => { this.engine.load_model_step.model_meshes().position.fromArray(position) })

    this.register_contexts(engine.history)
    this.listen()
  }

  /** Runs a one-shot marker edit (e.g. "Reset Markers") as one undo step. */
  public record_marker_edit (edit: () => void): void {
    this.marker_gesture.record(edit)
  }

  public rotate_model (axis: Axis): void {
    const rotate = (degrees: number): void => {
      ModelCleanupUtility.rotate_model_geometry(this.engine.load_model_step.model_meshes(), axis, degrees)
    }
    rotate(90)
    this.orient.push({ label: `Rotate model (${axis.toUpperCase()})`, undo: () => { rotate(-90) }, redo: () => { rotate(90) } })
  }

  /** Moves the model so its lowest point sits on the floor (and bakes any gizmo offset). */
  public align_model_to_floor (): void {
    const mesh_data = this.engine.load_model_step.model_meshes()
    const position_y_before = mesh_data.position.y
    const vertex_y_before = first_vertex_y(mesh_data)

    ModelCleanupUtility.move_model_to_floor(mesh_data)
    // bake the gizmo's vertical offset into the vertices so the gizmo stays at the origin
    const py = mesh_data.position.y
    if (py !== 0) {
      ModelCleanupUtility.translate_model_vertices(mesh_data, 0, py, 0)
      mesh_data.position.setY(0)
    }

    const vertex_y_after = first_vertex_y(mesh_data)
    if (vertex_y_before === null || vertex_y_after === null) return
    // every vertex moved by the same amount, so one vertex tells how far
    const dy = vertex_y_after - vertex_y_before
    if (dy === 0 && position_y_before === 0) return
    this.orient.push({
      label: 'Align model to floor',
      undo: () => {
        ModelCleanupUtility.translate_model_vertices(mesh_data, 0, -dy, 0)
        mesh_data.position.setY(position_y_before)
      },
      redo: () => {
        ModelCleanupUtility.translate_model_vertices(mesh_data, 0, dy, 0)
        mesh_data.position.setY(0)
      }
    })
  }

  /** Puts the model back as imported. Undoable, though it needs a copy of the vertices. */
  public reset_model_position (): void {
    const mesh_data = this.engine.load_model_step.model_meshes()
    const capture = (): { geometry: ModelGeometrySnapshot, position: Vec3Tuple } => ({
      geometry: capture_model_geometry(mesh_data),
      position: mesh_data.position.toArray() as Vec3Tuple
    })
    const before = capture()
    this.engine.load_model_step.reset_model_position()
    const after = capture()
    this.orient.push(snapshot_command('Reset model position', before, after, (state) => {
      apply_model_geometry(mesh_data, state.geometry)
      mesh_data.position.fromArray(state.position)
    }))
  }

  private capture_marker_state (): MarkerEditState {
    return {
      bones: capture_bone_transforms(this.engine.edit_skeleton_step.skeleton()),
      markers: capture_marker_positions(this.engine.mixamo_marker_overlay?.get_markers() ?? null)
    }
  }

  private restore_marker_state (state: MarkerEditState): void {
    // bones are restored as captured rather than re-solved from the markers: the solver
    // starts from the current pose, so re-solving would not land exactly where they were
    apply_bone_transforms(this.engine.edit_skeleton_step.skeleton(), state.bones)
    if (state.markers !== null) this.engine.mixamo_marker_overlay?.set_marker_positions(state.markers)
  }

  private register_contexts (manager: HistoryManager): void {
    const engine = this.engine
    const step = (): ProcessStep => engine.process_step
    const workbench_history = (): UndoTarget | null => engine.workbench.get()?.get_active_history() ?? null

    // while the Workbench panel is open it owns the shortcuts, even with nothing to undo,
    // so they never change the editor hidden behind it
    manager.register({
      id: 'workbench',
      is_active: () => engine.workbench.get()?.is_open() ?? false,
      can_undo: () => workbench_history()?.can_undo() ?? false,
      can_redo: () => workbench_history()?.can_redo() ?? false,
      undo: () => workbench_history()?.undo() ?? false,
      redo: () => workbench_history()?.redo() ?? false
    }, PRIORITY.workbench)

    manager.register({
      id: 'weight-paint-step',
      is_active: () => step() === ProcessStep.WeightPainting,
      can_undo: () => engine.weight_painting_step.can_undo_weight_paint_stroke(),
      can_redo: () => engine.weight_painting_step.can_redo_weight_paint_stroke(),
      undo: () => { engine.weight_painting_step.undo_weight_paint_stroke(); return true },
      redo: () => { engine.weight_painting_step.redo_weight_paint_stroke(); return true }
    }, PRIORITY.weight_paint_step)

    manager.register({
      id: 'edit-skeleton-weight-paint',
      is_active: () => step() === ProcessStep.EditSkeleton && engine.edit_skeleton_step.is_weight_painting_enabled(),
      can_undo: () => engine.edit_skeleton_step.weight_paint_manager.can_undo(),
      can_redo: () => engine.edit_skeleton_step.weight_paint_manager.can_redo(),
      undo: () => { engine.edit_skeleton_step.undo_weight_paint_stroke(); return true },
      redo: () => { engine.edit_skeleton_step.redo_weight_paint_stroke(); return true }
    }, PRIORITY.edit_weight_paint)

    manager.register({ id: 'markers', is_active: () => engine.is_mixamo_marker_mode_active(), ...this.target(this.markers) }, PRIORITY.markers)

    manager.register({
      id: 'bones',
      is_active: () => step() === ProcessStep.EditSkeleton,
      can_undo: () => engine.edit_skeleton_step.can_undo_bone_transformation(),
      can_redo: () => engine.edit_skeleton_step.can_redo_bone_transformation(),
      undo: () => engine.edit_skeleton_step.undo_bone_transformation(),
      redo: () => engine.edit_skeleton_step.redo_bone_transformation()
    }, PRIORITY.bones)

    manager.register({ id: 'orient', is_active: () => step() === ProcessStep.LoadSkeleton, ...this.target(this.orient) }, PRIORITY.orient)

    this.markers.addEventListener('change', () => { manager.notify() })
    this.orient.addEventListener('change', () => { manager.notify() })
  }

  private target (history: CommandHistory): UndoTarget {
    return {
      can_undo: () => history.can_undo(),
      can_redo: () => history.can_redo(),
      undo: () => history.undo(),
      redo: () => history.redo()
    }
  }

  private listen (): void {
    const engine = this.engine

    // marker drags: one undo step per drag
    engine.mixamo_marker_overlay?.set_on_drag_state((dragging) => {
      if (!engine.is_mixamo_marker_mode_active()) return
      if (dragging) this.marker_gesture.begin()
      else this.marker_gesture.end()
    })

    // dragging the model with the gizmo in the Orient step (Pro mode)
    engine.transform_controls.addEventListener('dragging-changed', (event) => {
      if (engine.process_step !== ProcessStep.LoadSkeleton || !engine.is_model_gizmo_active) return
      if (event.value === true) this.model_gizmo_gesture.begin()
      else this.model_gizmo_gesture.end()
    })

    // a different model or skeleton makes earlier steps meaningless
    engine.load_model_step.addEventListener('modelLoaded', () => {
      this.orient.clear()
      this.markers.clear()
    })
    engine.load_skeleton_step.addEventListener('skeletonLoaded', () => {
      this.marker_gesture.cancel()
      this.markers.clear()
    })

    const undo_button = document.querySelector<HTMLButtonElement>('#mx-marker-undo')
    const redo_button = document.querySelector<HTMLButtonElement>('#mx-marker-redo')
    undo_button?.addEventListener('click', () => { this.markers.undo() })
    redo_button?.addEventListener('click', () => { this.markers.redo() })
    const sync_marker_buttons = (): void => {
      if (undo_button !== null) undo_button.disabled = !this.markers.can_undo()
      if (redo_button !== null) redo_button.disabled = !this.markers.can_redo()
    }
    this.markers.addEventListener('change', sync_marker_buttons)
    sync_marker_buttons()
  }
}
