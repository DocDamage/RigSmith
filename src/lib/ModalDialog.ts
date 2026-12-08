// Generic modal dialog for displaying any content (credits, errors, etc.)
export class ModalDialog {
  private dialog_element: HTMLDivElement | null = null
  private close_button: HTMLButtonElement | null = null
  private return_focus: HTMLElement | null = null

  constructor (
    private readonly title: string,
    private readonly content_html: string,
    private readonly options?: { onClose?: () => void, customClass?: string }
  ) {}

  public show (): void {
    this.remove()
    this.return_focus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    this.dialog_element = document.createElement('div')
    this.dialog_element.className = 'modal-dialog-overlay' + (this.options?.customClass ? ' ' + this.options.customClass : '')
    this.dialog_element.setAttribute('role', 'dialog')
    this.dialog_element.setAttribute('aria-modal', 'true')
    this.dialog_element.setAttribute('aria-label', this.title)

    // HTML template for the content
    this.dialog_element.innerHTML = `
      <div class="modal-dialog-content">
        <h2></h2>
        <div class="modal-dialog-body">${this.content_html}</div>
        <button class="modal-dialog-close">Close</button>
      </div>
    `
    this.dialog_element.querySelector('h2')!.textContent = this.title
    document.body.appendChild(this.dialog_element)
    this.close_button = this.dialog_element.querySelector('.modal-dialog-close')
    this.close_button?.focus()
    this.close_button?.addEventListener('click', () => { this.remove() })
    this.dialog_element.addEventListener('click', (e) => {
      if (e.target === this.dialog_element) this.remove()
    })
    this.dialog_element.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        this.remove()
      }
      if (event.key !== 'Tab') return
      const controls = Array.from(this.dialog_element?.querySelectorAll<HTMLElement>(
        'a[href], button:enabled, input:enabled, select:enabled, textarea:enabled, [tabindex="0"]'
      ) ?? []).filter((element) => element.getClientRects().length > 0)
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (event.shiftKey && document.activeElement === first && last !== undefined) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last && first !== undefined) {
        event.preventDefault()
        first.focus()
      }
    })
  }

  /** Body element of the open dialog, for wiring up interactive content */
  public get_body_element (): HTMLElement | null {
    return this.dialog_element?.querySelector('.modal-dialog-body') ?? null
  }

  public remove (): void {
    if (this.dialog_element && this.dialog_element.parentNode) {
      this.dialog_element.parentNode.removeChild(this.dialog_element)
      this.dialog_element = null
      this.return_focus?.focus()
      this.return_focus = null
      if (this.options?.onClose) this.options.onClose()
    }
  }
}
