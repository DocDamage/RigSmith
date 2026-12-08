import type { MotionCombatWorkbench } from './MotionCombatWorkbench.ts'
import type { WorkbenchHostAdapter } from './WorkbenchSession.ts'
import type { WorkbenchTab } from './ActionRegistry.ts'

type WorkbenchModule = typeof import('./MotionCombatWorkbench.ts')

/**
 * Stand-in for the Motion & Combat Workbench until someone actually opens it.
 *
 * The workbench (rig intelligence, combat graph, motion matching, export automation…)
 * is a large slice of the app that most visitors never touch, so it is code-split into
 * its own chunk. This launcher renders only the dock's toggle button; the first click
 * (or hover/focus, as a prefetch) downloads the real workbench, mounts it in place of
 * the placeholder and opens it.
 */
export class WorkbenchLauncher {
  private workbench: MotionCombatWorkbench | null = null
  private loading: Promise<MotionCombatWorkbench> | null = null
  private placeholder: HTMLElement | null = null
  private readonly host: WorkbenchHostAdapter
  private readonly import_module: () => Promise<WorkbenchModule>

  constructor (
    host: WorkbenchHostAdapter,
    import_module: () => Promise<WorkbenchModule> = async () => await import('./MotionCombatWorkbench.ts')
  ) {
    this.host = host
    this.import_module = import_module
  }

  /** Adds the placeholder toggle button. Same ids/classes as the real dock so styling matches. */
  public mount (): void {
    if (typeof document === 'undefined' || this.placeholder !== null || this.workbench !== null) {
      return
    }
    const dock = document.createElement('div')
    dock.id = 'm2m-workbench-dock'
    dock.innerHTML = `
      <button type="button" id="m2m-workbench-toggle" aria-expanded="false">
        Motion &amp; Combat
      </button>
    `
    const toggle = dock.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')
    const prefetch = (): void => { this.load().catch(() => { /* reported on click */ }) }
    toggle?.addEventListener('pointerenter', prefetch, { once: true })
    toggle?.addEventListener('focus', prefetch, { once: true })
    toggle?.addEventListener('click', () => { void this.open_from_placeholder(toggle) })

    document.body.appendChild(dock)
    this.placeholder = dock
  }

  /** The loaded workbench, or null while it has not been opened yet. */
  public get (): MotionCombatWorkbench | null {
    return this.workbench
  }

  public is_loaded (): boolean {
    return this.workbench !== null
  }

  /** Downloads and constructs the workbench once; later calls share the same promise. */
  public async load (): Promise<MotionCombatWorkbench> {
    if (this.workbench !== null) return this.workbench
    if (this.loading === null) {
      this.loading = this.import_module()
        .then(({ MotionCombatWorkbench }) => {
          this.workbench = new MotionCombatWorkbench(this.host)
          return this.workbench
        })
        .catch((error: unknown) => {
          this.loading = null // allow a retry, e.g. after the network comes back
          throw error
        })
    }
    return await this.loading
  }

  /** Per-frame hook from the render loop. A workbench that was never opened has nothing to advance. */
  public frame_change (delta_seconds: number): void {
    this.workbench?.frame_change(delta_seconds)
  }

  public dispose (): void {
    this.workbench?.dispose()
    this.placeholder?.remove()
    this.placeholder = null
  }

  public async open_route (route: { task?: { tab: WorkbenchTab, guide: string, action: string }, recoveryId?: string }): Promise<void> {
    const workbench = await this.load()
    this.mount_loaded(workbench)
    if (route.task !== undefined) {
      workbench.open_task(route.task.tab, route.task.guide, route.task.action)
    } else if (route.recoveryId !== undefined) {
      await workbench.restore_project(route.recoveryId)
      workbench.open(undefined, true)
    } else {
      workbench.open_task('auto', 'Choose a Project ZIP to continue editing.', 'open-project')
    }
  }

  private mount_loaded (workbench: MotionCombatWorkbench): void {
    this.placeholder?.remove()
    this.placeholder = null
    workbench.mount()
  }

  private async open_from_placeholder (toggle: HTMLButtonElement | null): Promise<void> {
    if (toggle === null || toggle.disabled) return
    const original_label = toggle.textContent
    toggle.disabled = true
    toggle.setAttribute('aria-busy', 'true')
    toggle.textContent = 'Loading…'
    try {
      const workbench = await this.load()
      this.mount_loaded(workbench)
      // open it: the real dock's toggle handles syncing from the host and rendering
      document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')?.click()
      document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')?.focus()
    } catch (error) {
      console.error('Failed to load the Motion & Combat Workbench', error)
      toggle.disabled = false
      toggle.removeAttribute('aria-busy')
      toggle.textContent = 'Workbench failed to load. Retry'
      toggle.title = 'Check your connection, then click to try again.'
      return
    }
    toggle.textContent = original_label
  }
}
