import { type OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { Box3, type Object3D, type PerspectiveCamera, Plane, Raycaster, type Skeleton, Vector2, Vector3 } from 'three'
import { joint_client_to_ndc, project_joint_to_client } from './JointViewportProjection.ts'
import { MixamoMarkerRigSolver, type MixamoMarkers } from './MixamoMarkerRigSolver.ts'

export type MarkerKey = keyof MixamoMarkers

interface MarkerDescriptor {
  key: MarkerKey
  label: string
  color: string
  pair?: MarkerKey
}

const MARKER_DESCRIPTORS: MarkerDescriptor[] = [
  { key: 'chin', label: 'Chin', color: '#2ecc71' },
  { key: 'wrist_l', label: 'Wrist L', color: '#3b82f6', pair: 'wrist_r' },
  { key: 'wrist_r', label: 'Wrist R', color: '#3b82f6', pair: 'wrist_l' },
  { key: 'elbow_l', label: 'Elbow L', color: '#eab308', pair: 'elbow_r' },
  { key: 'elbow_r', label: 'Elbow R', color: '#eab308', pair: 'elbow_l' },
  { key: 'knee_l', label: 'Knee L', color: '#a855f7', pair: 'knee_r' },
  { key: 'knee_r', label: 'Knee R', color: '#a855f7', pair: 'knee_l' },
  { key: 'ankle_l', label: 'Ankle L', color: '#22d3ee', pair: 'ankle_r' },
  { key: 'ankle_r', label: 'Ankle R', color: '#22d3ee', pair: 'ankle_l' },
  { key: 'groin', label: 'Groin', color: '#e85a34' }
]

interface MarkerDrag {
  key: MarkerKey
  pointer_id: number
  start: Vector2
  offset: Vector2
  orbit_enabled: boolean
  moved: boolean
}

/**
 * Mixamo-style 2D/3D draggable joint marker overlay for the Standard Auto-Rigger.
 * Projects 3D anatomical landmarks onto the viewport and raycasts drags back
 * through the character mesh to keep markers anchored inside the body.
 */
export class MixamoMarkerOverlay {
  private readonly container: HTMLElement
  private readonly pin_elements = new Map<MarkerKey, HTMLElement>()
  private readonly raycaster = new Raycaster()
  private markers: MixamoMarkers | null = null
  private mesh_bounds: Box3 = new Box3()
  private mesh_root: Object3D | null = null
  private drag: MarkerDrag | null = null
  private selected_key: MarkerKey | null = null
  private hovered_key: MarkerKey | null = null
  private symmetry_enabled: boolean = true
  private visible: boolean = false
  private orbit_controls: OrbitControls | undefined

  private on_markers_updated: ((markers: MixamoMarkers) => void) | null = null
  private on_drag_state: ((dragging: boolean) => void) | null = null

  constructor (
    viewport_element: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly camera: PerspectiveCamera
  ) {
    this.container = document.createElement('div')
    this.container.id = 'mx-marker-overlay'
    this.container.className = 'mx-marker-overlay'
    this.container.hidden = true

    viewport_element.appendChild(this.container)
    this.build_pins()
    this.bind_pointer_events()
  }

  public set_orbit_controls (controls: OrbitControls): void {
    this.orbit_controls = controls
  }

  public set_symmetry_enabled (enabled: boolean): void {
    this.symmetry_enabled = enabled
  }

  public is_symmetry_enabled (): boolean {
    return this.symmetry_enabled
  }

  public is_dragging (): boolean {
    return this.drag !== null
  }

  public set_on_markers_updated (cb: (markers: MixamoMarkers) => void): void {
    this.on_markers_updated = cb
  }

  /** Called with true when a marker drag starts and false when it ends (e.g. for undo). */
  public set_on_drag_state (cb: (dragging: boolean) => void): void {
    this.on_drag_state = cb
  }

  public initialize_for_mesh (mesh_root: Object3D, existing_skeleton?: Skeleton): void {
    this.mesh_root = mesh_root
    mesh_root.updateWorldMatrix(true, true)
    this.mesh_bounds = new Box3().setFromObject(mesh_root)
    if (this.mesh_bounds.isEmpty()) {
      this.mesh_bounds = new Box3(new Vector3(-0.5, 0, -0.3), new Vector3(0.5, 1.8, 0.3))
    }

    this.markers = MixamoMarkerRigSolver.default_markers_from_bounds(this.mesh_bounds)

    // If a skeleton is already positioned, sync markers if needed on reset only when requested
    if (existing_skeleton !== undefined && existing_skeleton.bones.length > 0) {
      this.apply_to_skeleton(existing_skeleton)
    }
  }

  public reset_markers (skeleton?: Skeleton): void {
    if (this.mesh_root !== null) {
      this.mesh_root.updateWorldMatrix(true, true)
      this.mesh_bounds = new Box3().setFromObject(this.mesh_root)
    }
    this.markers = MixamoMarkerRigSolver.default_markers_from_bounds(this.mesh_bounds)
    if (skeleton !== undefined) {
      this.apply_to_skeleton(skeleton)
    }
    this.update_screen_positions()
  }

  public clear_markers (): void {
    this.end_drag()
    this.selected_key = null
    this.hovered_key = null
    this.markers = null
  }

  public sync_from_skeleton (skeleton: Skeleton): void {
    if (this.markers === null || skeleton.bones.length === 0) {
      return
    }
    skeleton.bones[0].updateWorldMatrix(true, true)
    const get_pos = (name: string): Vector3 | null => {
      const bone = skeleton.bones.find(b => b.name === name)
      if (bone === undefined) return null
      return new Vector3().setFromMatrixPosition(bone.matrixWorld)
    }

    const neck = get_pos('neck_01')
    const pelvis = get_pos('pelvis')
    const hand_l = get_pos('hand_l')
    const hand_r = get_pos('hand_r')
    const elbow_l = get_pos('lowerarm_l')
    const elbow_r = get_pos('lowerarm_r')
    const knee_l = get_pos('calf_l')
    const knee_r = get_pos('calf_r')
    const ankle_l = get_pos('foot_l')
    const ankle_r = get_pos('foot_r')

    if (neck !== null && pelvis !== null) {
      const landmarks = MixamoMarkerRigSolver.landmarks_from_torso(neck, pelvis, this.mesh_bounds)
      this.markers.chin.copy(landmarks.chin)
      this.markers.groin.copy(landmarks.groin)
    }
    if (hand_l !== null) this.markers.wrist_l.copy(hand_l)
    if (hand_r !== null) this.markers.wrist_r.copy(hand_r)
    if (elbow_l !== null) this.markers.elbow_l.copy(elbow_l)
    if (elbow_r !== null) this.markers.elbow_r.copy(elbow_r)
    if (knee_l !== null) this.markers.knee_l.copy(knee_l)
    if (knee_r !== null) this.markers.knee_r.copy(knee_r)
    if (ankle_l !== null) this.markers.ankle_l.copy(ankle_l)
    if (ankle_r !== null) this.markers.ankle_r.copy(ankle_r)

    this.update_screen_positions()
  }

  public apply_to_skeleton (skeleton: Skeleton): void {
    if (this.markers === null) {
      return
    }
    MixamoMarkerRigSolver.apply_markers_to_skeleton(skeleton, this.markers, this.mesh_bounds)
  }

  public get_markers (): MixamoMarkers | null {
    return this.markers
  }

  /**
   * Moves markers to saved positions (e.g. from a restored session). Keys that aren't
   * markers, or aren't given, are left where they are. Needs initialize_for_mesh() first.
   */
  public set_marker_positions (positions: Partial<Record<string, [number, number, number]>>): void {
    if (this.markers === null) return
    for (const { key } of MARKER_DESCRIPTORS) {
      const position = positions[key]
      if (position !== undefined) this.markers[key].fromArray(position)
    }
    this.update_screen_positions()
  }

  public get_mesh_bounds (): Box3 {
    return this.mesh_bounds
  }

  public set_visible (visible: boolean): void {
    if (!visible) {
      this.end_drag()
      this.hovered_key = null
    }
    this.visible = visible
    this.container.hidden = !visible
    if (visible) {
      this.update_screen_positions()
    }
  }

  public is_visible (): boolean {
    return this.visible
  }

  public magnifier_target (): Vector2 | null {
    const key = this.drag?.key ?? this.hovered_key ?? this.selected_key
    if (!this.visible || this.markers === null || key === null) return null
    return project_joint_to_client(this.markers[key], this.camera, this.canvas.getBoundingClientRect())
  }

  public update_screen_positions (): void {
    if (!this.visible || this.markers === null) return
    const canvas = this.canvas.getBoundingClientRect()
    const overlay = this.container.getBoundingClientRect()
    if (overlay.width <= 0 || overlay.height <= 0) return
    this.camera.updateWorldMatrix(true, false)
    for (const desc of MARKER_DESCRIPTORS) {
      const el = this.pin_elements.get(desc.key)
      if (el === undefined) continue
      const point = project_joint_to_client(this.markers[desc.key], this.camera, canvas)
      el.style.display = point === null ? 'none' : 'flex'
      if (point !== null) {
        el.style.left = `${point.x - overlay.left}px`
        el.style.top = `${point.y - overlay.top}px`
      }
    }
  }

  private build_pins (): void {
    this.container.innerHTML = ''
    this.pin_elements.clear()

    for (const desc of MARKER_DESCRIPTORS) {
      const pin = document.createElement('button')
      pin.type = 'button'
      pin.className = 'mx-marker-pin'
      pin.dataset.markerKey = desc.key
      pin.style.setProperty('--mx-marker-color', desc.color)
      pin.setAttribute('aria-label', `Move ${desc.label} marker`)
      pin.innerHTML = '<span class="mx-marker-ring"><span class="mx-marker-dot"></span></span>'
      pin.addEventListener('pointerenter', (event) => {
        if (event.pointerType !== 'touch') this.hovered_key = desc.key
      })
      pin.addEventListener('pointerleave', () => {
        if (this.hovered_key === desc.key) this.hovered_key = null
      })
      pin.addEventListener('focus', () => { this.selected_key = desc.key })
      pin.addEventListener('keydown', (event) => this.nudge_marker(event, desc.key))
      pin.addEventListener('lostpointercapture', (event) => {
        if (event.pointerId === this.drag?.pointer_id) this.end_drag()
      })

      pin.addEventListener('pointerdown', (event: PointerEvent) => {
        if (event.button !== 0 || this.drag !== null || this.markers === null) return
        const origin = project_joint_to_client(this.markers[desc.key], this.camera, this.canvas.getBoundingClientRect())
        if (origin === null) return
        event.preventDefault()
        event.stopPropagation()
        const pointer = new Vector2(event.clientX, event.clientY)
        this.drag = {
          key: desc.key, pointer_id: event.pointerId, start: pointer,
          offset: origin.sub(pointer), orbit_enabled: this.orbit_controls?.enabled ?? false, moved: false
        }
        this.selected_key = desc.key
        pin.focus({ preventScroll: true })
        pin.classList.add('is-dragging')
        this.on_drag_state?.(true)
        if (this.orbit_controls !== undefined) {
          this.orbit_controls.enabled = false
        }
        pin.setPointerCapture?.(event.pointerId)
      })

      this.container.appendChild(pin)
      this.pin_elements.set(desc.key, pin)
    }
  }

  private bind_pointer_events (): void {
    window.addEventListener('pointermove', (event) => { this.move_drag(event, false) })
    window.addEventListener('pointerup', (event) => {
      if (event.pointerId !== this.drag?.pointer_id) return
      this.move_drag(event, true)
      this.end_drag()
    })
    window.addEventListener('pointercancel', (event) => {
      if (event.pointerId === this.drag?.pointer_id) this.end_drag()
    })
    window.addEventListener('blur', () => { this.end_drag() })
  }

  private move_drag (event: PointerEvent, settle_depth: boolean): void {
    const drag = this.drag
    if (drag === null || event.pointerId !== drag.pointer_id || this.markers === null) return
    const pointer = new Vector2(event.clientX, event.clientY)
    if (!drag.moved && pointer.distanceToSquared(drag.start) < 4) return
    const next = this.raycast_marker_position(pointer.add(drag.offset), this.markers[drag.key], settle_depth)
    if (next === null) return
    drag.moved = true
    this.move_marker(drag.key, next)
  }

  private end_drag (): void {
    const drag = this.drag
    if (drag === null) return
    this.drag = null
    const pin = this.pin_elements.get(drag.key)
    pin?.classList.remove('is-dragging')
    if (pin?.hasPointerCapture?.(drag.pointer_id)) pin.releasePointerCapture(drag.pointer_id)
    if (this.orbit_controls !== undefined) this.orbit_controls.enabled = drag.orbit_enabled
    this.on_drag_state?.(false)
  }

  private nudge_marker (event: KeyboardEvent, key: MarkerKey): void {
    if (this.drag !== null || this.markers === null || event.altKey || event.ctrlKey || event.metaKey) return
    const offsets: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    const offset = offsets[event.key]
    if (offset === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const current = this.markers[key]
    const point = project_joint_to_client(current, this.camera, this.canvas.getBoundingClientRect())
    if (point === null) return
    point.addScaledVector(new Vector2(...offset), event.shiftKey ? 5 : 1)
    const next = this.raycast_marker_position(point, current, false)
    if (next === null) return
    this.selected_key = key
    this.on_drag_state?.(true)
    this.move_marker(key, next)
    this.on_drag_state?.(false)
  }

  private move_marker (key: MarkerKey, position: Vector3): void {
    if (this.markers === null) return
    this.markers[key].copy(position)
    const pair = this.symmetry_enabled ? MARKER_DESCRIPTORS.find((desc) => desc.key === key)?.pair : undefined
    if (pair !== undefined) {
      const center_x = (this.mesh_bounds.min.x + this.mesh_bounds.max.x) / 2
      this.markers[pair].set(2 * center_x - position.x, position.y, position.z)
    }
    this.update_screen_positions()
    this.on_markers_updated?.(this.markers)
  }

  private raycast_marker_position (client: Vector2, current_pos: Vector3, settle_depth: boolean): Vector3 | null {
    const rect = this.canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    this.camera.updateWorldMatrix(true, false)
    this.raycaster.setFromCamera(joint_client_to_ndc(client, rect), this.camera)
    if (settle_depth && this.mesh_root !== null) {
      const hits = this.raycaster.intersectObject(this.mesh_root, true)
      if (hits.length > 0) {
        const first = hits[0].point.clone()
        const size = this.mesh_bounds.getSize(new Vector3())
        const far = Math.max(1, size.length() * 2)
        const reverse_origin = first.clone().addScaledVector(this.raycaster.ray.direction, far)
        const reverse_ray = new Raycaster(reverse_origin, this.raycaster.ray.direction.clone().negate())
        const reverse_hits = reverse_ray.intersectObject(this.mesh_root, true)
        if (reverse_hits.length > 0) {
          return first.add(reverse_hits[0].point).multiplyScalar(0.5)
        }
        return first
      }
    }

    const plane = new Plane().setFromNormalAndCoplanarPoint(this.camera.getWorldDirection(new Vector3()), current_pos)
    return this.raycaster.ray.intersectPlane(plane, new Vector3())
  }
}
