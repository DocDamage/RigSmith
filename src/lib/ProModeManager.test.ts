import { describe, it, expect, beforeEach } from 'vitest'
import { ProModeManager } from './ProModeManager'

describe('ProModeManager', () => {
  beforeEach(() => {
    localStorage.clear()
    document.body.className = ''
    document.body.innerHTML = ''
    ProModeManager.getInstance().set_pro(false)
  })

  it('defaults to Standard Mixamo mode (pro = false) and persists changes', () => {
    const manager = ProModeManager.getInstance()
    expect(manager.is_pro()).toBe(false)
    expect(document.body.classList.contains('mx-pro-mode')).toBe(false)

    manager.set_pro(true)
    expect(manager.is_pro()).toBe(true)
    expect(document.body.classList.contains('mx-pro-mode')).toBe(true)
    expect(localStorage.getItem('mixamo-offline-pro-mode')).toBe('true')
  })

  it('synchronizes global and per-step toggle checkboxes and fires pro-mode-changed', () => {
    document.body.innerHTML = `
      <label id="mx-global-pro-pill"><input type="checkbox" id="mx-global-pro-toggle" /></label>
      <input type="checkbox" class="mx-step-pro-checkbox" id="step-toggle-1" />
      <input type="checkbox" class="mx-step-pro-checkbox" id="step-toggle-2" />
    `

    const manager = ProModeManager.getInstance()
    manager.bind_toggle_controls()

    let observed_event: boolean | null = null
    manager.addEventListener('pro-mode-changed', (ev) => {
      observed_event = (ev as CustomEvent<{ enabled: boolean }>).detail.enabled
    })

    const step1 = document.getElementById('step-toggle-1') as HTMLInputElement
    step1.checked = true
    step1.dispatchEvent(new Event('change'))

    expect(observed_event).toBe(true)
    expect(manager.is_pro()).toBe(true)
    expect((document.getElementById('mx-global-pro-toggle') as HTMLInputElement).checked).toBe(true)
    expect((document.getElementById('step-toggle-2') as HTMLInputElement).checked).toBe(true)
    expect(document.getElementById('mx-global-pro-pill')?.classList.contains('is-active')).toBe(true)
  })
})
