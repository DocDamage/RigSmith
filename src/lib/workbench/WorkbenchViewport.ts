import { type Bone, BufferGeometry, Line, LineBasicMaterial, Object3D, Points, PointsMaterial, type Scene, Vector3 } from 'three'
import { type CustomTransformControls } from '../components/CustomTransformControls.ts'

/** Temporary viewport controls for the active workspace, using the editor's camera and gizmo. */
export class WorkbenchViewport extends EventTarget {
  private release: (() => void) | null = null
  public snap = false

  constructor (
    private readonly get_scene: () => Scene,
    private readonly controls: CustomTransformControls,
    private readonly canvas: HTMLCanvasElement
  ) { super() }

  public get active (): boolean { return this.release !== null }

  public stop (): void {
    const release = this.release
    this.release = null
    if (release === null) return
    release()
    this.dispatchEvent(new Event('change'))
  }

  public move (
    position: Vector3, update: (world: Vector3) => void, guides: Vector3[][] | ((world: Vector3) => Vector3[][]) = []
  ): boolean {
    this.stop()
    const controls = this.controls
    if (controls.object != null || controls.dragging) return false
    const previous = { enabled: controls.enabled, mode: controls.getMode(), space: controls.space, snap: controls.translationSnap }
    const handle = new Object3D()
    this.get_scene().add(handle)
    const overlay = this.add_guides(typeof guides === 'function' ? guides(position.clone()) : guides)
    handle.position.copy(position)
    handle.updateMatrixWorld()
    const commit = (): void => { update(handle.getWorldPosition(new Vector3())) }
    const redraw = (): void => {
      if (typeof guides === 'function') overlay.update(guides(handle.getWorldPosition(new Vector3())))
    }
    controls.addEventListener('mouseUp', commit)
    if (typeof guides === 'function') controls.addEventListener('objectChange', redraw)
    controls.setMode('translate')
    controls.setSpace('world')
    controls.setTranslationSnap(this.snap ? 0.05 : null)
    controls.enabled = true
    controls.attach(handle)
    this.release = () => {
      controls.removeEventListener('mouseUp', commit)
      controls.removeEventListener('objectChange', redraw)
      if (controls.object === handle) {
        if (controls.dragging) controls.pointerUp(null)
        controls.detach()
        controls.enabled = previous.enabled
        controls.setMode(previous.mode)
        controls.setSpace(previous.space)
        controls.setTranslationSnap(previous.snap)
      }
      handle.removeFromParent()
      overlay.dispose()
    }
    this.dispatchEvent(new Event('change'))
    return true
  }

  public show_guides (guides: Vector3[][]): void {
    this.stop()
    this.release = this.add_guides(guides).dispose
    this.dispatchEvent(new Event('change'))
  }

  private add_guides (guides: Vector3[][]): { update: (guides: Vector3[][]) => void, dispose: () => void } {
    const lines = guides.filter((points) => points.length > 1).map((points, index) => {
      const geometry = new BufferGeometry().setFromPoints(points)
      const material = new LineBasicMaterial({
        color: index === 0 ? 0x7dd3fc : 0xfcd34d, opacity: index === 0 ? 0.9 : 0.55,
        transparent: true, depthTest: false
      })
      const line = new Line(geometry, material)
      line.renderOrder = 199
      this.get_scene().add(line)
      return line
    })
    return {
      update: (paths) => {
        paths.filter((points) => points.length > 1).forEach((points, i) => {
          const geometry = lines[i]?.geometry
          geometry?.setFromPoints(points)
          geometry?.computeBoundingSphere()
        })
      },
      dispose: () => {
        for (const line of lines) {
          line.removeFromParent()
          line.geometry.dispose()
          line.material.dispose()
        }
      }
    }
  }

  public set_snap (snap: boolean): void {
    this.snap = snap
    if (this.release !== null && this.controls.object != null) this.controls.setTranslationSnap(snap ? 0.05 : null)
  }

  public pick_bone (bones: Bone[], select: (bone: Bone) => void): void {
    this.stop()
    const points = bones.map((bone) => bone.getWorldPosition(new Vector3()))
    const geometry = new BufferGeometry().setFromPoints(points)
    const material = new PointsMaterial({ color: 0x7dd3fc, size: 12, sizeAttenuation: false, depthTest: false })
    const markers = new Points(geometry, material)
    markers.renderOrder = 200
    this.get_scene().add(markers)
    const events = new AbortController()
    let start: [number, number] | undefined
    this.canvas.addEventListener('pointerdown', (event) => {
      if (event.button === 0) start = [event.clientX, event.clientY]
    }, { signal: events.signal })
    this.canvas.addEventListener('pointerup', (event) => {
      const origin = start
      start = undefined
      if (origin === undefined || Math.hypot(event.clientX - origin[0], event.clientY - origin[1]) > 5) return
      const { left, top, width, height } = this.canvas.getBoundingClientRect()
      let best: Bone | undefined
      let nearest = 16
      for (const [index, point] of points.entries()) {
        const screen = point.clone().project(this.controls.camera)
        if (Math.abs(screen.z) > 1) continue
        const distance = Math.hypot(left + (screen.x + 1) * width / 2 - event.clientX,
          top + (1 - screen.y) * height / 2 - event.clientY)
        if (distance < nearest) {
          best = bones[index]
          nearest = distance
        }
      }
      if (best !== undefined) {
        this.stop()
        select(best)
      }
    }, { signal: events.signal })
    this.release = () => {
      events.abort()
      markers.removeFromParent()
      geometry.dispose()
      material.dispose()
    }
    this.dispatchEvent(new Event('change'))
  }
}
