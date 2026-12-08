const PRO_MODE_STORAGE_KEY = 'mixamo-offline-pro-mode'

/**
 * Manages the global & per-step "Pro" mode toggle.
 *
 * Basic presents the guided controls. Pro reveals the advanced controls for the same project.
 */
export class ProModeManager extends EventTarget {
  private static instance: ProModeManager | null = null
  private pro_enabled: boolean
  private switch_blocker: (() => string | null) | null = null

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

  public set_switch_blocker (blocker: () => string | null): void {
    this.switch_blocker = blocker
  }

  public set_pro (enabled: boolean): void {
    if (this.pro_enabled === enabled) {
      this.sync_dom_state()
      return
    }

    const status = typeof document === 'undefined' ? null : document.querySelector('#mx-mode-status')
    const blocked = this.switch_blocker?.()
    if (blocked != null) {
      this.sync_dom_state()
      if (status !== null) status.textContent = blocked
      return
    }
    const focused = typeof document === 'undefined' ? null : document.activeElement
    this.pro_enabled = enabled
    this.persist_state(enabled)
    this.sync_dom_state()

    this.dispatchEvent(new CustomEvent<{ enabled: boolean }>('pro-mode-changed', {
      detail: { enabled }
    }))
    if (status !== null) status.textContent = ''
    if (typeof HTMLElement !== 'undefined' && focused instanceof HTMLElement && focused !== document.body &&
      (!focused.isConnected || (focused.closest('.mx-pro-only, .mx-standard-only') !== null && focused.getClientRects().length === 0))) {
      document.querySelector<HTMLElement>('#mx-global-pro-toggle')?.focus()
    }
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

    document.body?.classList.toggle('mx-pro-mode', this.pro_enabled)

    const global_toggle = document.querySelector<HTMLInputElement>('#mx-global-pro-toggle')
    if (global_toggle !== null) {
      global_toggle.checked = this.pro_enabled
    }

    const global_pill = document.querySelector<HTMLElement>('#mx-global-pro-pill')
    if (global_pill !== null) {
      global_pill.classList.toggle('is-active', this.pro_enabled)
      const mode = global_pill.querySelector('.mx-pro-nav-label')
      if (mode !== null) mode.textContent = this.pro_enabled ? 'Pro' : 'Basic'
    }

    document.querySelectorAll<HTMLInputElement>('.mx-step-pro-checkbox').forEach((checkbox) => {
      checkbox.checked = this.pro_enabled
    })

    document.querySelectorAll<HTMLElement>('.mx-step-pro-toggle').forEach((btn) => {
      btn.classList.toggle('is-active', this.pro_enabled)
      btn.setAttribute('aria-pressed', String(this.pro_enabled))
    })
  }

  public static render_global_toggle_markup (): string {
    return `
      <label id="mx-global-pro-pill" class="mx-pro-nav-pill" title="Show advanced editing controls">
        <input type="checkbox" role="switch" id="mx-global-pro-toggle" aria-label="Pro Mode" />
        <span class="mx-pro-nav-track" aria-hidden="true"><span class="mx-pro-nav-thumb"></span></span>
        <span class="mx-pro-nav-label" aria-hidden="true">Basic</span>
      </label>
      <span id="mx-mode-status" role="status"></span>
    `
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
  public static render_step_pro_toggle_markup (label: string = 'Pro Options', tooltip: string = 'Show advanced RigSmith controls for this step'): string {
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
