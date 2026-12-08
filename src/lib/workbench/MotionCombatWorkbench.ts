import { AssetValidator } from '../asset-validation/AssetValidator.ts'
import { type UniversalExportPreset } from '../asset-validation/UniversalExportCenter.ts'
import { type MotionProject } from '../project/ProjectSchema.ts'
import { MotionRuntime } from '../motion-runtime/MotionRuntime.ts'
import { ClipOwnershipPanel } from './ClipOwnershipPanel.ts'
import { IdentityReviewPanel } from './IdentityReviewPanel.ts'
import { type ArchivedCharacter, type WorkbenchHostAdapter, WorkbenchSession } from './WorkbenchSession.ts'
import { AnimationEditorWorkspace } from './workspaces/AnimationEditorWorkspace.ts'
import { CombatWorkspace } from './workspaces/CombatWorkspace.ts'
import { ExportAutomationWorkspace } from './workspaces/ExportAutomationWorkspace.ts'
import { LocomotionWorkspace } from './workspaces/LocomotionWorkspace.ts'
import { RigWorkspace } from './workspaces/RigWorkspace.ts'
import { StudioTestWorkspace } from './workspaces/StudioTestWorkspace.ts'
import { type UndoTarget } from '../history/CommandHistory.ts'
import { type WorkspaceController } from './workspaces/WorkspaceController.ts'

export type { AttachedPropEntry, WorkbenchHostAdapter } from './WorkbenchSession.ts'

type WorkbenchTab = 'rig' | 'editor' | 'contacts' | 'combat' | 'test' | 'auto'

/**
 * Contextual Motion & Combat Workbench UI.
 * Unifies Universal Rig Intelligence, Non-destructive Animation Editor,
 * Advanced Foot IK & Locomotion, Visual Combat Authoring & Hitbox Debugger,
 * Procedural Wings & Tails, Animation Repair Assistant, Multi-Character Studio,
 * Motion Matching, A1-A4 Automation, and Universal Export Validation.
 *
 * This class is only the shell: the dock, tabs and character picker. Each tab is a
 * {@link WorkspaceController}, and all of them share one {@link WorkbenchSession} that owns the
 * project, the per-character rig editors and the simulation runtime.
 */
export class MotionCombatWorkbench {
  private readonly session: WorkbenchSession
  private readonly workspaces: Record<WorkbenchTab, WorkspaceController>
  private readonly identityReview: IdentityReviewPanel
  private readonly clipOwnership: ClipOwnershipPanel
  private activeTab: WorkbenchTab = 'rig'

  private rootEl: HTMLElement | null = null
  private panelEl: HTMLElement | null = null
  private toggleBtn: HTMLButtonElement | null = null
  private bodyEl: HTMLElement | null = null

  constructor (host: WorkbenchHostAdapter) {
    this.session = new WorkbenchSession(host, {
      render: () => this.render(),
      refresh_character_selector: () => this.render_character_selector(),
      set_busy: (busy) => {
        if (this.bodyEl !== null) this.bodyEl.inert = busy
        this.render_character_selector()
      }
    })
    this.workspaces = {
      rig: new RigWorkspace(this.session),
      editor: new AnimationEditorWorkspace(this.session),
      contacts: new LocomotionWorkspace(this.session),
      combat: new CombatWorkspace(this.session),
      test: new StudioTestWorkspace(this.session),
      auto: new ExportAutomationWorkspace(this.session)
    }
    this.identityReview = new IdentityReviewPanel(this.session)
    this.clipOwnership = new ClipOwnershipPanel(this.session)
  }

  public dispose (): void {
    this.session.dispose()
  }

  public mount (): void {
    if (typeof document === 'undefined' || this.rootEl !== null) {
      return
    }
    const dock = document.createElement('div')
    dock.id = 'm2m-workbench-dock'
    dock.innerHTML = `
      <div id="m2m-workbench-panel" hidden role="region" aria-label="Motion and Combat Workbench">
        <div class="m2m-wb-header">
          <strong>Motion &amp; Combat Workbench</strong>
          <button type="button" class="m2m-wb-btn" id="m2m-wb-close">Close</button>
        </div>
        <div class="m2m-wb-row" id="wb-character-picker" hidden>
          <label for="wb-active-character">Active character</label>
          <select id="wb-active-character"></select>
        </div>
        <section class="m2m-wb-card" id="wb-clip-ownership" hidden aria-label="Animation clip ownership"></section>
        <div class="m2m-wb-tabs" role="tablist">
          <button type="button" class="m2m-wb-tab is-active" data-wb-tab="rig">Rig &amp; AI</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="editor">Anim Editor</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="contacts">Locomotion</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="combat">Combat Graph</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="test">Studio &amp; Test</button>
          <button type="button" class="m2m-wb-tab" data-wb-tab="auto">Export &amp; Auto</button>
        </div>
        <div class="m2m-wb-body" id="m2m-wb-body"></div>
      </div>
      <button type="button" id="m2m-workbench-toggle" aria-expanded="false">
        Motion &amp; Combat
      </button>
    `
    document.body.appendChild(dock)
    this.rootEl = dock
    this.panelEl = dock.querySelector('#m2m-workbench-panel')
    this.toggleBtn = dock.querySelector('#m2m-workbench-toggle')
    this.bodyEl = dock.querySelector('#m2m-wb-body')

    dock.querySelector<HTMLSelectElement>('#wb-active-character')?.addEventListener('change', (event) => {
      const editor = this.session.editors.get((event.target as HTMLSelectElement).value)
      if (editor === undefined || this.session.activeWorkerAbort !== null || this.session.exportInProgress) return
      this.session.testModeActive = false
      this.session.overlayPool.update([], [])
      this.session.activate_editor(editor)
      this.render()
    })

    this.toggleBtn?.addEventListener('click', () => {
      const open = this.panelEl?.hidden ?? true
      if (this.panelEl !== null) this.panelEl.hidden = !open
      this.toggleBtn?.setAttribute('aria-expanded', String(open))
      if (open) {
        this.session.sync_from_host()
        this.render()
      }
    })
    dock.querySelector('#m2m-wb-close')?.addEventListener('click', () => {
      if (this.panelEl !== null) this.panelEl.hidden = true
      this.toggleBtn?.setAttribute('aria-expanded', 'false')
    })

    dock.querySelectorAll<HTMLButtonElement>('[data-wb-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.wbTab as WorkbenchTab | undefined
        if (tab === undefined) return
        this.activeTab = tab
        dock.querySelectorAll('[data-wb-tab]').forEach((b) => {
          b.classList.toggle('is-active', b === btn)
        })
        this.render()
      })
    })
  }

  public is_open (): boolean {
    return this.panelEl !== null && !this.panelEl.hidden
  }

  /** Undo stack of the tab on screen; null while the panel is closed or the tab has none. */
  public get_active_history (): UndoTarget | null {
    if (!this.is_open()) return null
    return this.workspaces[this.activeTab].history?.() ?? null
  }

  public frame_change (deltaSeconds: number): void {
    this.session.advance(deltaSeconds)
  }

  public get_runtime (): MotionRuntime {
    return this.session.runtime
  }

  public get_project (): MotionProject {
    return this.session.get_project()
  }

  public set_project (project: MotionProject, assets = new Map<string, Uint8Array>(), characters: ArchivedCharacter[] = []): void {
    this.session.set_project(project, assets, characters)
  }

  /**
   * Reconstructs all in-memory editor subsystems from a loaded/restored MotionProject
   * before any host synchronization runs, preserving saved chains, stacks, graphs, and anchors.
   */
  public hydrate_from_project (project: MotionProject): void {
    this.session.hydrate_from_project(project)
  }

  public sync_from_host (): void {
    this.session.sync_from_host()
  }

  public async run_validated_export (preset: UniversalExportPreset): Promise<void> {
    await this.session.run_validated_export(preset)
  }

  private render_character_selector (): void {
    const picker = this.rootEl?.querySelector<HTMLElement>('#wb-character-picker')
    const select = picker?.querySelector('select')
    if (picker == null || select == null) return
    picker.hidden = this.session.editors.size === 0
    select.replaceChildren(...Array.from(this.session.editors, ([id, editor]) => new Option(editor.label, id)))
    select.value = this.session.editor.registry.get_rig_id()
    select.disabled = this.session.activeWorkerAbort !== null || this.session.exportInProgress
  }

  private render (): void {
    if (this.bodyEl === null) return
    this.render_character_selector()
    const clipCard = this.rootEl?.querySelector<HTMLElement>('#wb-clip-ownership')
    if (clipCard != null) this.clipOwnership.render(clipCard)
    if (this.identityReview.render(this.bodyEl)) return
    this.workspaces[this.activeTab].render(this.bodyEl)
  }
}

export { AssetValidator }
