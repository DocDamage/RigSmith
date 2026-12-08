import { afterEach, describe, expect, it, vi } from 'vitest'
import { Scene } from 'three'
import { WorkbenchLauncher } from './WorkbenchLauncher.ts'
import { type WorkbenchHostAdapter } from './WorkbenchSession.ts'

const host: WorkbenchHostAdapter = {
  get_scene: () => new Scene(),
  get_active_skinned_meshes: () => [],
  get_active_clips: () => new Map(),
  get_current_clip_id: () => null,
  get_skeleton_type: () => 'human',
  get_attached_props: () => [],
  export_baked_clip: async () => {},
  build_character_glb_bytes: async () => null
}

/** Minimal stand-in for MotionCombatWorkbench: mounts a dock with a toggle that opens a panel. */
function fake_module () {
  const frame_change = vi.fn()
  const constructed = vi.fn()
  class FakeWorkbench {
    public frame_change = frame_change
    constructor () { constructed() }
    mount (): void {
      const dock = document.createElement('div')
      dock.id = 'm2m-workbench-dock'
      dock.innerHTML = '<div id="m2m-workbench-panel" hidden></div><button id="m2m-workbench-toggle" aria-expanded="false"></button>'
      dock.querySelector('#m2m-workbench-toggle')?.addEventListener('click', () => {
        const panel = dock.querySelector<HTMLElement>('#m2m-workbench-panel')
        if (panel !== null) panel.hidden = false
      })
      document.body.appendChild(dock)
    }

    dispose (): void {}
  }
  return { module: { MotionCombatWorkbench: FakeWorkbench } as never, frame_change, constructed }
}

const flush = async (): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, 0)) }

describe('WorkbenchLauncher', () => {
  afterEach(() => { document.body.innerHTML = '' })

  it('shows only a placeholder toggle and does not load the workbench up front', () => {
    const importer = vi.fn()
    const launcher = new WorkbenchLauncher(host, importer)
    launcher.mount()

    expect(document.querySelectorAll('#m2m-workbench-toggle')).toHaveLength(1)
    expect(document.querySelector('#m2m-workbench-panel')).toBeNull()
    expect(importer).not.toHaveBeenCalled()
    expect(launcher.is_loaded()).toBe(false)
    expect(() => { launcher.frame_change(0.016) }).not.toThrow()
  })

  it('loads, mounts and opens the real workbench on first click', async () => {
    const fake = fake_module()
    const importer = vi.fn(async () => fake.module)
    const launcher = new WorkbenchLauncher(host, importer)
    launcher.mount()

    document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')?.click()
    await flush()

    expect(importer).toHaveBeenCalledTimes(1)
    expect(fake.constructed).toHaveBeenCalledTimes(1)
    expect(document.querySelectorAll('#m2m-workbench-dock')).toHaveLength(1) // placeholder replaced
    expect(document.querySelector<HTMLElement>('#m2m-workbench-panel')?.hidden).toBe(false)

    launcher.frame_change(0.5)
    expect(fake.frame_change).toHaveBeenCalledWith(0.5)
  })

  it('shares one download between a hover prefetch and the click', async () => {
    const fake = fake_module()
    const importer = vi.fn(async () => fake.module)
    const launcher = new WorkbenchLauncher(host, importer)
    launcher.mount()

    const toggle = document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')
    toggle?.dispatchEvent(new Event('pointerenter'))
    toggle?.click()
    await flush()

    expect(importer).toHaveBeenCalledTimes(1)
    expect(fake.constructed).toHaveBeenCalledTimes(1)
  })

  it('offers a retry when the chunk fails to download', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = fake_module()
    const importer = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(fake.module)
    const launcher = new WorkbenchLauncher(host, importer)
    launcher.mount()

    const toggle = document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')
    toggle?.click()
    await flush()
    expect(toggle?.textContent).toContain('Retry')
    expect(toggle?.disabled).toBe(false)
    expect(launcher.is_loaded()).toBe(false)

    toggle?.click()
    await flush()
    expect(importer).toHaveBeenCalledTimes(2)
    expect(launcher.is_loaded()).toBe(true)
    expect(document.querySelector<HTMLElement>('#m2m-workbench-panel')?.hidden).toBe(false)
  })
})
