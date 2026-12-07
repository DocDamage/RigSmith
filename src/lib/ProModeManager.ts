const PRO_MODE_STORAGE_KEY = 'mixamo-offline-pro-mode'

/**
 * Manages the global & per-step "Pro" mode toggle.
 *
 * Standard (Pro = false) presents Mixamo's streamlined workflow and controls.
 * Pro (Pro = true) reveals Mesh2Motion's advanced rigging, weight painting,
 * non-humanoid rigs, Retarget/Remix tools, and batch export features.
 */
export class ProModeManager extends EventTarget {
  private static instance: ProModeManager | null = null
  private pro_enabled: boolean

  private constructor () {
    super()
    this.pro_enabled = this.read_persisted_state()
    this.sync_dom_state()
  }

  public static getInstance (): ProModeManager {
    if (ProModeManager.instance === null) {
      ProModeManager.instance = new ProModeManager()
    }
    return ProModeManager.instance
  }

  public is_pro (): boolean {
    return this.pro_enabled
  }

  public set_pro (enabled: boolean): void {
    if (this.pro_enabled === enabled) {
      this.sync_dom_state()
      return
    }

    this.pro_enabled = enabled
    this.persist_state(enabled)
    this.sync_dom_state()

    this.dispatchEvent(new CustomEvent<{ enabled: boolean }>('pro-mode-changed', {
      detail: { enabled }
    }))
  }

  public toggle (): boolean {
    this.set_pro(!this.pro_enabled)
    return this.pro_enabled
  }

  /**
   * Synchronizes body class, global navbar toggle, and any per-step Pro toggle
   * checkboxes/buttons in the current DOM.
   */
  public sync_dom_state (): void {
    if (typeof document === 'undefined') {
      return
    }

    document.body.classList.toggle('mx-pro-mode', this.pro_enabled)

    const global_toggle = document.querySelector<HTMLInputElement>('#mx-global-pro-toggle')
    if (global_toggle !== null) {
      global_toggle.checked = this.pro_enabled
    }

    const global_pill = document.querySelector<HTMLElement>('#mx-global-pro-pill')
    if (global_pill !== null) {
      global_pill.classList.toggle('is-active', this.pro_enabled)
      global_pill.setAttribute('aria-pressed', String(this.pro_enabled))
    }

    document.querySelectorAll<HTMLInputElement>('.mx-step-pro-checkbox').forEach((checkbox) => {
      checkbox.checked = this.pro_enabled
    })

    document.querySelectorAll<HTMLElement>('.mx-step-pro-toggle').forEach((btn) => {
      btn.classList.toggle('is-active', this.pro_enabled)
      btn.setAttribute('aria-pressed', String(this.pro_enabled))
    })
  }

  /**
   * Binds click/change handlers on any `.mx-step-pro-checkbox` or `.mx-step-pro-toggle`
   * buttons present in the page so per-step Pro toggles stay synchronized with the
   * global Pro toggle.
   */
  public bind_toggle_controls (root: ParentNode = document): void {
    const global_toggle = root.querySelector<HTMLInputElement>('#mx-global-pro-toggle')
    if (global_toggle !== null && global_toggle.dataset.proBound !== 'true') {
      global_toggle.dataset.proBound = 'true'
      global_toggle.checked = this.pro_enabled
      global_toggle.addEventListener('change', () => {
        this.set_pro(global_toggle.checked)
      })
    }

    root.querySelectorAll<HTMLInputElement>('.mx-step-pro-checkbox').forEach((checkbox) => {
      if (checkbox.dataset.proBound === 'true') {
        return
      }
      checkbox.dataset.proBound = 'true'
      checkbox.checked = this.pro_enabled
      checkbox.addEventListener('change', () => {
        this.set_pro(checkbox.checked)
      })
    })

    root.querySelectorAll<HTMLElement>('.mx-step-pro-toggle').forEach((button) => {
      if (button.dataset.proBound === 'true') {
        return
      }
      button.dataset.proBound = 'true'
      button.setAttribute('aria-pressed', String(this.pro_enabled))
      button.addEventListener('click', () => {
        this.toggle()
      })
    })

    this.sync_dom_state()
  }

  /**
   * Renders a reusable per-step Pro toggle pill markup string.
   */
  public static render_step_pro_toggle_markup (label: string = 'Pro Options', tooltip: string = 'Show advanced Mesh2Motion controls for this step'): string {
    return `
      <label class="mx-step-pro-switch" data-tippy-content="${tooltip}" title="${tooltip}">
        <input type="checkbox" class="mx-step-pro-checkbox" aria-label="${label}" />
        <span class="mx-step-pro-track" aria-hidden="true"><span class="mx-step-pro-thumb"></span></span>
        <span class="mx-step-pro-text">${label}</span>
        <span class="mx-pro-chip">PRO</span>
      </label>
    `
  }

  private read_persisted_state (): boolean {
    try {
      if (typeof localStorage === 'undefined') {
        return false
      }
      return localStorage.getItem(PRO_MODE_STORAGE_KEY) === 'true'
    } catch {
      return false
    }
  }

  private persist_state (enabled: boolean): void {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(PRO_MODE_STORAGE_KEY, String(enabled))
      }
    } catch {
      // ignore storage errors in restricted environments
    }
  }
}
