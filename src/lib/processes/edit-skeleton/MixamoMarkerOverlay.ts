import * as THREE from 'three'
import { type OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { Box3, type Object3D, type PerspectiveCamera, type Skeleton, Vector3 } from 'three'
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
  { key: 'groin', label: 'Groin', color: '#e85a34' }
]

/**
 * Mixamo-style 2D/3D draggable joint marker overlay for the Standard Auto-Rigger.
 * Projects 3D anatomical landmarks onto the viewport and raycasts drags back
 * through the character mesh to keep markers anchored inside the body.
 */
export class MixamoMarkerOverlay {
  private readonly container: HTMLElement
  private readonly lines_svg: SVGSVGElement
  private readonly line_elements: SVGLineElement[] = []
  private readonly pin_elements = new Map<MarkerKey, HTMLElement>()
  private markers: MixamoMarkers | null = null
  private mesh_bounds: Box3 = new Box3()
  private mesh_root: Object3D | null = null
  private active_drag_key: MarkerKey | null = null
  private symmetry_enabled: boolean = true
  private visible: boolean = false
  private orbit_controls: OrbitControls | undefined

  private on_markers_updated: ((markers: MixamoMarkers) => void) | null = null
  private on_drag_state: ((dragging: boolean) => void) | null = null

  constructor (
    private readonly viewport_element: HTMLElement,
    private readonly camera: PerspectiveCamera
  ) {
    this.container = document.createElement('div')
    this.container.id = 'mx-marker-overlay'
    this.container.className = 'mx-marker-overlay'
    this.container.hidden = true

    this.lines_svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    this.lines_svg.setAttribute('class', 'mx-marker-lines')
    this.lines_svg.setAttribute('aria-hidden', 'true')
    this.container.appendChild(this.lines_svg)

    this.viewport_element.appendChild(this.container)

    this.build_lines()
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
    return this.active_drag_key !== null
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

    if (neck !== null) this.markers.chin.copy(neck)
    if (pelvis !== null) this.markers.groin.copy(pelvis)
    if (hand_l !== null) this.markers.wrist_l.copy(hand_l)
    if (hand_r !== null) this.markers.wrist_r.copy(hand_r)
    if (elbow_l !== null) this.markers.elbow_l.copy(elbow_l)
    if (elbow_r !== null) this.markers.elbow_r.copy(elbow_r)
    if (knee_l !== null) this.markers.knee_l.copy(knee_l)
    if (knee_r !== null) this.markers.knee_r.copy(knee_r)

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
    this.visible = visible
    this.container.hidden = !visible
    if (visible) {
      this.update_screen_positions()
    }
  }

  public is_visible (): boolean {
    return this.visible
  }

  public update_screen_positions (): void {
    if (!this.visible || this.markers === null) {
      return
    }

    const rect = this.viewport_element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      return
    }

    const screen_points = new Map<string, { x: number, y: number, visible: boolean }>()

    for (const desc of MARKER_DESCRIPTORS) {
      const el = this.pin_elements.get(desc.key)
      if (el === undefined) continue
      const world_pos = this.markers[desc.key].clone()
      const projected = world_pos.project(this.camera)

      if (projected.z > 1) {
        el.style.display = 'none'
        screen_points.set(desc.key, { x: 0, y: 0, visible: false })
        continue
      }

      el.style.display = 'flex'
      const x = (projected.x * 0.5 + 0.5) * rect.width
      const y = (-projected.y * 0.5 + 0.5) * rect.height
      el.style.left = `${x}px`
      el.style.top = `${y}px`
      screen_points.set(desc.key, { x, y, visible: true })
    }

    // Virtual chest anchor slightly below chin for connecting arm lines visually
    const chest_world = this.markers.chin.clone().lerp(this.markers.groin, 0.22)
    const chest_proj = chest_world.project(this.camera)
    screen_points.set('chest', {
      x: (chest_proj.x * 0.5 + 0.5) * rect.width,
      y: (-chest_proj.y * 0.5 + 0.5) * rect.height,
      visible: chest_proj.z <= 1
    })

    const pairs: Array<[string, string]> = [
      ['chin', 'chest'],
      ['chest', 'groin'],
      ['chest', 'elbow_l'],
      ['elbow_l', 'wrist_l'],
      ['chest', 'elbow_r'],
      ['elbow_r', 'wrist_r'],
      ['groin', 'knee_l'],
      ['groin', 'knee_r']
    ]

    pairs.forEach(([from_key, to_key], idx) => {
      const line = this.line_elements[idx]
      const a = screen_points.get(from_key)
      const b = screen_points.get(to_key)
      if (line === undefined || a === undefined || b === undefined || !a.visible || !b.visible) {
        line?.setAttribute('visibility', 'hidden')
        return
      }
      line.setAttribute('visibility', 'visible')
      line.setAttribute('x1', String(a.x))
      line.setAttribute('y1', String(a.y))
      line.setAttribute('x2', String(b.x))
      line.setAttribute('y2', String(b.y))
    })
  }

  private build_lines (): void {
    this.lines_svg.innerHTML = ''
    this.line_elements.length = 0
    for (let i = 0; i < 8; i++) {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line')
      line.setAttribute('class', 'mx-marker-line')
      line.setAttribute('visibility', 'hidden')
      this.lines_svg.appendChild(line)
      this.line_elements.push(line)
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
      pin.innerHTML = `
        <span class="mx-marker-ring"><span class="mx-marker-dot"></span></span>
        <span class="mx-marker-tag">${desc.label}</span>
      `

      pin.addEventListener('pointerdown', (event: PointerEvent) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        this.active_drag_key = desc.key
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
    window.addEventListener('pointermove', (event: PointerEvent) => {
      if (this.active_drag_key === null || this.markers === null) {
        return
      }
      const next_pos = this.raycast_marker_position(event, this.markers[this.active_drag_key])
      if (next_pos === null) {
        return
      }

      this.markers[this.active_drag_key].copy(next_pos)

      if (this.symmetry_enabled) {
        const desc = MARKER_DESCRIPTORS.find(d => d.key === this.active_drag_key)
        if (desc?.pair !== undefined) {
          const center_x = this.mesh_bounds.getCenter(new Vector3()).x
          const mirrored = next_pos.clone()
          mirrored.x = 2 * center_x - next_pos.x
          this.markers[desc.pair].copy(mirrored)
        }
      }

      this.update_screen_positions()
      this.on_markers_updated?.(this.markers)
    })

    const stop_drag = (): void => {
      if (this.active_drag_key === null) {
        return
      }
      const pin = this.pin_elements.get(this.active_drag_key)
      pin?.classList.remove('is-dragging')
      this.active_drag_key = null
      this.on_drag_state?.(false)
      if (this.orbit_controls !== undefined) {
        this.orbit_controls.enabled = true
      }
    }

    window.addEventListener('pointerup', stop_drag)
    window.addEventListener('pointercancel', stop_drag)
  }

  private raycast_marker_position (event: PointerEvent, current_pos: Vector3): Vector3 | null {
    const rect = this.viewport_element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      return null
    }

    const ndc = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    )

    const raycaster = new THREE.Raycaster()
    raycaster.setFromCamera(ndc, this.camera)

    if (this.mesh_root !== null) {
      const hits = raycaster.intersectObject(this.mesh_root, true)
      if (hits.length > 0) {
        const first = hits[0].point.clone()
        const size = this.mesh_bounds.getSize(new Vector3())
        const far = Math.max(1, size.length() * 2)
        const reverse_origin = first.clone().add(raycaster.ray.direction.clone().multiplyScalar(far))
        const reverse_ray = new THREE.Raycaster(reverse_origin, raycaster.ray.direction.clone().negate())
        const reverse_hits = reverse_ray.intersectObject(this.mesh_root, true)
        if (reverse_hits.length > 0) {
          return first.add(reverse_hits[0].point).multiplyScalar(0.5)
        }
        return first
      }
    }

    // Fallback: intersect plane facing camera passing through current marker position
    const plane_normal = this.camera.getWorldDirection(new Vector3()).normalize()
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(plane_normal, current_pos)
    const hit = new Vector3()
    return raycaster.ray.intersectPlane(plane, hit) !== null ? hit : null
  }
}
