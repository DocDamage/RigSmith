/**
 * Small "working…" pill over the 3D viewport for background jobs (e.g. skin weighting in a
 * worker), so the page can stay interactive while still telling the user something is happening.
 */
export class BusyIndicator {
  private element: HTMLElement | null = null
  private readonly previous_inert = new Map<HTMLElement, boolean>()
  private readonly message: string
  private readonly blocked_selectors: string[]

  /**
   * @param blocked_selectors controls made `inert` while busy — ones that would start
   * conflicting work (e.g. switching character while the current one is still being skinned)
   */
  constructor (message: string, blocked_selectors: string[] = [], private readonly cancel?: () => void) {
    this.message = message
    this.blocked_selectors = blocked_selectors
  }

  public set_visible (visible: boolean): void {
    if (typeof document === 'undefined') return
    if (visible) {
      this.ensure_element().hidden = false
      for (const selector of this.blocked_selectors) {
        document.querySelectorAll<HTMLElement>(selector).forEach((element) => {
          if (!this.previous_inert.has(element)) this.previous_inert.set(element, element.inert)
          element.inert = true
        })
      }
    } else {
      if (this.element !== null) this.element.hidden = true
      for (const [element, inert] of this.previous_inert) element.inert = inert
      this.previous_inert.clear()
    }
  }

  public is_visible (): boolean {
    return this.element !== null && !this.element.hidden
  }

  private ensure_element (): HTMLElement {
    if (this.element !== null) return this.element
    const element = document.createElement('div')
    element.className = 'm2m-busy-indicator'
    element.innerHTML = '<span class="m2m-busy-spinner" aria-hidden="true"></span><span class="m2m-busy-text" role="status"></span>'
    const text = element.querySelector('.m2m-busy-text')
    if (text !== null) text.textContent = this.message
    if (this.cancel !== undefined) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'm2m-busy-cancel'
      button.textContent = 'Cancel'
      button.addEventListener('click', this.cancel)
      element.append(button)
    }
    element.hidden = true
    const mount = document.getElementById('viewport-stage') ?? document.body
    mount.appendChild(element)
    this.element = element
    return element
  }
}
