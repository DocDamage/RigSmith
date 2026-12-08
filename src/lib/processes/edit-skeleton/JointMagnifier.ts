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
    this.position_window(target)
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

  private position_window (target: Vector2): void {
    const viewport = this.viewport.getBoundingClientRect()
    const width = this.frame.offsetWidth
    const height = this.frame.offsetHeight
    const x = target.x - viewport.left
    const y = target.y - viewport.top
    const gap = 18
    const padding = 8
    const max_left = viewport.width - width - padding
    const max_top = viewport.height - height - padding

    let left = x + gap
    let top = y - height / 2
    if (left > max_left) {
      left = x - gap - width
      if (left < padding) {
        left = x - width / 2
        top = y + gap <= max_top ? y + gap : y - gap - height
      }
    }
    this.frame.style.left = `${Math.max(padding, Math.min(left, max_left))}px`
    this.frame.style.top = `${Math.max(padding, Math.min(top, max_top))}px`
  }
}
