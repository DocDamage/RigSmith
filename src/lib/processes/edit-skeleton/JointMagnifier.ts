import { type Vector2 } from 'three'

/** Copies a small part of the rendered viewport into a live close-up. */
export class JointMagnifier {
  private readonly frame = document.createElement('div')
  private readonly canvas = document.createElement('canvas')
  private readonly context = this.canvas.getContext('2d')
  private last_draw = -Infinity

  constructor (private readonly viewport: HTMLElement) {
    this.frame.id = 'mx-joint-magnifier'
    this.frame.className = 'mx-joint-magnifier'
    this.frame.hidden = true
    this.frame.setAttribute('aria-hidden', 'true')
    this.canvas.width = this.canvas.height = 192
    this.frame.append(this.canvas)
    viewport.append(this.frame)
  }

  public update (source: HTMLCanvasElement, target: Vector2 | null): void {
    const rect = source.getBoundingClientRect()
    if (target === null || this.context === null || rect.width === 0 || rect.height === 0 ||
      target.x < rect.left || target.x > rect.right || target.y < rect.top || target.y > rect.bottom) {
      this.frame.hidden = true
      this.last_draw = -Infinity
      return
    }

    this.frame.hidden = false
    const viewport = this.viewport.getBoundingClientRect()
    this.frame.classList.toggle('at-left', target.x > viewport.right - this.frame.offsetWidth - 32)
    const now = performance.now()
    if (now - this.last_draw < 32) return
    this.last_draw = now

    const size = this.canvas.width
    const crop = this.frame.clientWidth / 3
    const scale_x = source.width / rect.width
    const scale_y = source.height / rect.height
    const x = (target.x - rect.left - crop / 2) * scale_x
    const y = (target.y - rect.top - crop / 2) * scale_y
    this.context.clearRect(0, 0, size, size)
    this.context.drawImage(source, x, y, crop * scale_x, crop * scale_y, 0, 0, size, size)
  }
}
