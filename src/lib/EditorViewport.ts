import { Clock, type PerspectiveCamera, type Scene, type WebGLRenderer } from 'three'
import { CameraShake } from './CameraShake.ts'
import { type SceneEnvironmentManager } from './SceneEnvironmentManager.ts'

export class EditorViewport {
  private readonly clock = new Clock()
  private readonly frame_listeners: Array<(delta_time: number) => void> = []
  private readonly camera_shake: CameraShake

  constructor (
    private readonly renderer: WebGLRenderer,
    private readonly scene: Scene,
    private readonly camera: PerspectiveCamera,
    private readonly environment: SceneEnvironmentManager
  ) {
    this.camera_shake = new CameraShake(camera)
  }

  public add_frame_listener (listener: (delta_time: number) => void): void {
    this.frame_listeners.push(listener)
  }

  public shake_camera (intensity?: number, duration?: number): void {
    this.camera_shake.start(intensity, duration)
  }

  public start (
    update_step: (delta_time: number) => void,
    update_overlays: (delta_time: number) => void,
    read_frame?: (canvas: HTMLCanvasElement) => void
  ): void {
    const frame = (): void => {
      requestAnimationFrame(frame)
      const delta_time = this.clock.getDelta()
      this.environment.frame_change()
      this.camera_shake.update(delta_time)
      update_step(delta_time)
      this.frame_listeners.forEach((listener) => { listener(delta_time) })
      update_overlays(delta_time)
      this.renderer.render(this.scene, this.camera)
      read_frame?.(this.renderer.domElement)

      const view_helper = this.environment.get_view_helper()
      view_helper?.render(this.renderer)
      if (view_helper?.is_animating() === true) view_helper.update(delta_time)
    }
    frame()
  }

  public capture_thumbnail (): string | undefined {
    try {
      this.renderer.render(this.scene, this.camera)
      const src = this.renderer.domElement
      if (src.width === 0 || src.height === 0) return undefined

      const size = 192
      const out = document.createElement('canvas')
      out.width = size
      out.height = size
      const ctx = out.getContext('2d')
      if (ctx === null) return undefined

      // Center-crop a square out of the viewport canvas
      const crop_side = Math.min(src.width, src.height)
      const sx = (src.width - crop_side) * 0.5
      const sy = (src.height - crop_side) * 0.5
      ctx.fillStyle = '#242529'
      ctx.fillRect(0, 0, size, size)
      ctx.drawImage(src, sx, sy, crop_side, crop_side, 0, 0, size, size)
      return out.toDataURL('image/jpeg', 0.82)
    } catch {
      return undefined
    }
  }
}
