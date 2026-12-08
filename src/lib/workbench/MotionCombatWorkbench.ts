import { AssetValidator } from '../asset-validation/AssetValidator.ts'
import { type UniversalExportPreset } from '../asset-validation/UniversalExportCenter.ts'
import { type MotionProject } from '../project/ProjectSchema.ts'
import { ProjectArchive } from '../project/ProjectArchive.ts'
import { MotionRuntime } from '../motion-runtime/MotionRuntime.ts'
import { is_text_editing_target } from '../history/HistoryManager.ts'
import { type UndoTarget } from '../history/CommandHistory.ts'
import { ProModeManager } from '../ProModeManager.ts'
import { ACTIONS, get_action, is_workbench_tab, WORKBENCH_TABS, type WorkbenchTab } from './ActionRegistry.ts'
import { ClipOwnershipPanel } from './ClipOwnershipPanel.ts'
import { IdentityReviewPanel } from './IdentityReviewPanel.ts'
import { load_project_characters } from './WorkbenchProjectLoader.ts'
import { WorkbenchPreferences } from './WorkbenchPreferences.ts'
import { WorkbenchRecovery } from './WorkbenchRecovery.ts'
import { configurable_commands, WorkbenchShortcuts, type ShortcutCommand } from './WorkbenchShortcuts.ts'
import { type ArchivedCharacter, type WorkbenchHostAdapter, WorkbenchSession } from './WorkbenchSession.ts'
import { AnimationEditorWorkspace } from './workspaces/AnimationEditorWorkspace.ts'
import { CombatWorkspace } from './workspaces/CombatWorkspace.ts'
import { ExportAutomationWorkspace } from './workspaces/ExportAutomationWorkspace.ts'
import { LocomotionWorkspace } from './workspaces/LocomotionWorkspace.ts'
import { RigWorkspace } from './workspaces/RigWorkspace.ts'
import { StudioTestWorkspace } from './workspaces/StudioTestWorkspace.ts'
import { type WorkspaceController } from './workspaces/WorkspaceController.ts'

export type { AttachedPropEntry, WorkbenchHostAdapter } from './WorkbenchSession.ts'

const tabs = Object.keys(WORKBENCH_TABS) as WorkbenchTab[]

/** The dock, navigation and recovery all operate on the same Workbench session. */
export class MotionCombatWorkbench {
  private readonly session: WorkbenchSession
  private readonly workspaces: Record<WorkbenchTab, WorkspaceController>
  private readonly identityReview: IdentityReviewPanel
  private readonly clipOwnership: ClipOwnershipPanel
  private readonly recovery: WorkbenchRecovery
  private readonly events = new AbortController()
  private openingProject = false
  private taskTab: WorkbenchTab | null = null
  private taskAction: string | null = null
  private taskMessage = ''
  private readonly preferences = new WorkbenchPreferences()
  private activeTab: WorkbenchTab = this.preferences.layout.tab
  private rootEl: HTMLElement | null = null
  private panelEl: HTMLElement | null = null
  private toggleBtn: HTMLButtonElement | null = null
  private readonly panels = new Map<WorkbenchTab, HTMLElement>()
  private readonly scrollPositions = new Map<WorkbenchTab, number>()
  private renderedEditor: WorkbenchSession['editor'] | null = null
  private renderedReviews: readonly unknown[] = []
  private ownershipState = ''
  private latestEntries: WorkbenchSession['notifications']['activity'][number] | undefined
  private readonly shortcuts = new WorkbenchShortcuts()
  private readonly recentActions: string[] = []

  constructor (host: WorkbenchHostAdapter) {
    this.session = new WorkbenchSession(host, {
      render: () => this.render(),
      refresh_character_selector: () => this.render_character_selector(),
      update_status: () => this.render_status()
    })
    this.recovery = new WorkbenchRecovery(this.session, () => this.activeTab, () => { this.render_status() })
    this.workspaces = {
      rig: new RigWorkspace(this.session),
      editor: new AnimationEditorWorkspace(this.session),
      contacts: new LocomotionWorkspace(this.session),
      combat: new CombatWorkspace(this.session),
      test: new StudioTestWorkspace(this.session),
      auto: new ExportAutomationWorkspace(this.session, async (file) => { await this.open_project_file(file) })
    }
    this.identityReview = new IdentityReviewPanel(this.session)
    this.clipOwnership = new ClipOwnershipPanel(this.session)
  }

  public dispose (): void {
    this.events.abort()
    this.recovery.dispose()
    this.session.dispose()
    this.rootEl?.remove()
  }

  public mount (): void {
    if (typeof document === 'undefined' || this.rootEl !== null) return
    const dock = document.createElement('div')
    dock.id = 'm2m-workbench-dock'
    dock.innerHTML = `
      <section id="m2m-workbench-panel" hidden aria-label="Motion and Combat Workbench">
        <div class="m2m-wb-header">
          <strong id="wb-project-name">Motion &amp; Combat Workbench</strong>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-commands" aria-haspopup="dialog">Actions</button>
            <button type="button" class="m2m-wb-btn" id="wb-undo" title="Undo (Ctrl or ⌘+Z)">Undo</button>
            <button type="button" class="m2m-wb-btn" id="wb-redo" title="Redo (Ctrl or ⌘+Shift+Z)">Redo</button>
            <button type="button" class="m2m-wb-btn" id="wb-quick-save">Save</button>
            <button type="button" class="m2m-wb-btn" id="wb-quick-export">Export</button>
            <button type="button" class="m2m-wb-btn primary" id="wb-done-viewport" hidden>Done Editing in Viewport</button>
            <button type="button" class="m2m-wb-btn" id="m2m-wb-close">Close</button>
          </div>
        </div>
        <div class="m2m-wb-context">
          <div class="m2m-wb-row" id="wb-character-picker" hidden>
            <label for="wb-active-character">Character</label>
            <select id="wb-active-character"></select>
          </div>
          <div class="m2m-wb-row" id="wb-clip-picker" hidden>
            <label for="wb-active-clip">Animation</label>
            <select id="wb-active-clip"></select>
            <button type="button" class="m2m-wb-btn" id="wb-preview-clip">Play</button>
            <button type="button" class="m2m-wb-btn" id="wb-stop-preview" hidden>Stop</button>
            <button type="button" class="m2m-wb-btn" id="wb-favorite-clip" aria-pressed="false">Favorite</button>
            <details data-wb-section="clip-filters">
              <summary>Filter clips</summary>
              <label>Search loaded clips <input type="search" id="wb-clip-search" /></label>
              <label>Show <select id="wb-clip-filter">
                <option value="all">All loaded clips</option>
                <option value="favorites">Favorites</option>
                <option value="recent">Recently played</option>
              </select></label>
              <small id="wb-clip-match-count" role="status"></small>
            </details>
          </div>
        </div>
        <div id="wb-task-guide" class="m2m-wb-guide" hidden></div>
        <section class="m2m-wb-card" id="wb-clip-ownership" hidden aria-label="Animation clip ownership"></section>
        <div class="m2m-wb-tabs" role="tablist" aria-label="Workbench workspaces">
          ${tabs.map((tab) => `<button type="button" class="m2m-wb-tab" id="wb-tab-${tab}" role="tab"
            aria-controls="wb-panel-${tab}" aria-selected="false" tabindex="-1" data-wb-tab="${tab}">${WORKBENCH_TABS[tab]}</button>`).join('')}
        </div>
        ${tabs.map((tab) => `<div class="m2m-wb-body" id="wb-panel-${tab}" role="tabpanel" aria-labelledby="wb-tab-${tab}" tabindex="0" hidden></div>`).join('')}
        <div id="wb-review-panel" class="m2m-wb-body" role="tabpanel" tabindex="0" hidden></div>
        <footer class="m2m-wb-status">
          <div class="m2m-wb-row">
            <span id="wb-save-status" role="status"></span>
            <button type="button" id="wb-cancel-job" class="m2m-wb-btn" hidden>Cancel job</button>
          </div>
          <div class="m2m-wb-log" id="wb-latest-status" role="status"></div>
          <p id="wb-job-guidance" hidden>Keep the browser tab open until the job finishes.</p>
          <button type="button" id="wb-status-action" class="m2m-wb-btn" hidden></button>
          <details id="wb-activity">
            <summary>Recent activity</summary>
            <ol id="wb-activity-list"></ol>
          </details>
        </footer>
      </section>
      <button type="button" id="m2m-workbench-toggle" aria-expanded="false" aria-controls="m2m-workbench-panel">Motion &amp; Combat</button>
    `
    document.body.appendChild(dock)
    this.rootEl = dock
    this.panelEl = dock.querySelector('#m2m-workbench-panel')
    this.update_layout()
    this.toggleBtn = dock.querySelector('#m2m-workbench-toggle')
    for (const tab of tabs) this.panels.set(tab, this.find(`#wb-panel-${tab}`)!)
    this.toggleBtn?.addEventListener('click', () => {
      if (this.is_open()) this.close()
      else this.open()
    })
    this.find('#m2m-wb-close')?.addEventListener('click', () => { this.close() })
    let handleOpener: HTMLElement | undefined
    const viewport = this.session.host.viewport
    viewport?.addEventListener('change', () => {
      const done = this.find<HTMLButtonElement>('#wb-done-viewport')!
      this.panelEl?.classList.toggle('is-editing-viewport', viewport.active)
      done.hidden = !viewport.active
      if (viewport.active) {
        handleOpener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
        done.focus()
      } else handleOpener?.focus()
    }, { signal: this.events.signal })
    this.find('#wb-done-viewport')?.addEventListener('click', () => { viewport?.stop() })
    this.find('#wb-cancel-job')?.addEventListener('click', () => {
      this.session.cancel_job()
      this.find('#wb-latest-status')?.focus()
    })
    this.find('#wb-commands')?.addEventListener('click', (event) => { this.open_actions(event.currentTarget as HTMLElement) })
    this.find('#wb-undo')?.addEventListener('click', () => {
      if (this.session.host.history !== undefined) this.session.host.history.undo()
      else this.get_active_history()?.undo()
      this.render()
    })
    this.find('#wb-redo')?.addEventListener('click', () => {
      if (this.session.host.history !== undefined) this.session.host.history.redo()
      else this.get_active_history()?.redo()
      this.render()
    })
    this.session.host.history?.addEventListener('change', () => this.render_status(), { signal: this.events.signal })
    this.find('#wb-quick-save')?.addEventListener('click', () => { this.run_action('save-project') })
    this.find('#wb-quick-export')?.addEventListener('click', () => { this.open('auto', true) })
    this.find<HTMLSelectElement>('#wb-active-character')?.addEventListener('change', (event) => {
      const editor = this.session.editors.get((event.target as HTMLSelectElement).value)
      if (editor === undefined || this.session.is_busy()) return
      this.session.lastExportInspection = null
      this.session.testModeActive = false
      this.session.overlayPool.update([], [])
      this.session.activate_editor(editor)
      this.render()
    })
    this.find<HTMLSelectElement>('#wb-active-clip')?.addEventListener('change', (event) => {
      this.session.lastExportInspection = null
      this.session.editor.selectedClipId = (event.target as HTMLSelectElement).value
      this.render()
    })
    this.find('#wb-clip-search')?.addEventListener('input', () => this.render_clip_picker())
    this.find('#wb-clip-filter')?.addEventListener('change', () => this.render_clip_picker())
    this.find('#wb-favorite-clip')?.addEventListener('click', () => {
      const id = this.session.get_editor_clip_id()
      if (id === null) return
      this.preferences.toggle_favorite(this.clip_preference_key(id))
      this.render_clip_picker()
    })
    this.find('#wb-preview-clip')?.addEventListener('click', () => {
      const id = this.session.get_editor_clip_id()
      if (id !== null && this.session.preview_clip(id)) {
        this.preferences.mark_recent(this.clip_preference_key(id))
        this.render_clip_picker()
      }
    })
    this.find('#wb-stop-preview')?.addEventListener('click', () => {
      this.session.stop_preview()
      this.render()
    })
    for (const tab of tabs) {
      this.find(`#wb-tab-${tab}`)?.addEventListener('click', () => { this.select_tab(tab) })
    }
    this.find('[role="tablist"]')?.addEventListener('keydown', (event) => {
      const index = tabs.indexOf(this.activeTab)
      const target = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key]
      if (target === undefined) return
      event.preventDefault()
      this.select_tab(tabs[target], true)
    })
    this.panelEl?.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('[aria-disabled="true"]') !== null) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }, { capture: true })
    this.panelEl?.addEventListener('change', () => { this.recovery.queue() })
    document.addEventListener('keydown', (event) => {
      if (event.defaultPrevented || !this.is_open() ||
        Array.from(document.querySelectorAll('dialog[open], [aria-modal="true"]')).some((modal) => modal.getClientRects().length > 0)) return
      if (event.key === 'Escape' && this.panelEl?.contains(document.activeElement)) {
        event.preventDefault()
        if (viewport?.active === true) viewport.stop()
        else this.close()
      } else if (!event.isComposing && !is_text_editing_target(event.target)) {
        const action = this.shortcuts.match(event)
        if (action !== undefined) {
          event.preventDefault()
          if (action === 'actions') this.open_actions()
          else this.run_action(action)
        }
      }
    }, { signal: this.events.signal })
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void this.recovery.flush()
    }, { signal: this.events.signal })
    window.addEventListener('pagehide', () => { void this.recovery.flush() }, { signal: this.events.signal })
    this.select_tab(this.activeTab)
  }

  public open (tab?: WorkbenchTab, focus = false): void {
    this.mount()
    if (this.panelEl === null) return
    const wasOpen = this.is_open()
    this.panelEl.hidden = false
    this.toggleBtn?.setAttribute('aria-expanded', 'true')
    if (!wasOpen) this.session.sync_from_host()
    this.select_tab(tab ?? this.activeTab, focus)
  }

  public open_task (tab: WorkbenchTab, message: string, action: string): void {
    this.taskTab = tab
    this.taskAction = action
    this.taskMessage = message
    this.open(tab, true)
    const guide = this.find('#wb-task-guide')!
    const launch = document.createElement('button')
    launch.type = 'button'
    launch.className = 'm2m-wb-btn primary'
    const text = document.createElement('p')
    guide.replaceChildren(text, launch)
    guide.hidden = false
    this.render_task_guide()
  }

  private close (): void {
    this.session.host.viewport?.stop()
    if (this.panelEl !== null) this.panelEl.hidden = true
    this.toggleBtn?.setAttribute('aria-expanded', 'false')
    this.toggleBtn?.focus()
    void this.recovery.flush()
  }

  public is_open (): boolean { return this.panelEl !== null && !this.panelEl.hidden }

  public get_active_history (): UndoTarget | null {
    if (!this.is_open() || this.session.is_busy() || this.session.editor.registry.get_pending_reviews().length > 0) return null
    const history = this.workspaces[this.activeTab].history?.()
    if (history == null) return null
    return {
      can_undo: () => history.can_undo(),
      can_redo: () => history.can_redo(),
      undo: () => {
        this.session.host.viewport?.stop()
        return history.undo()
      },
      redo: () => {
        this.session.host.viewport?.stop()
        return history.redo()
      }
    }
  }

  public frame_change (deltaSeconds: number): void { this.session.advance(deltaSeconds) }

  public get_runtime (): MotionRuntime { return this.session.runtime }

  public get_project (): MotionProject { return this.session.get_project() }

  public set_project (project: MotionProject, assets = new Map<string, Uint8Array>(), characters: ArchivedCharacter[] = []): void {
    this.recovery.adopt(null)
    this.session.set_project(project, assets, characters)
  }

  public hydrate_from_project (project: MotionProject): void { this.session.hydrate_from_project(project) }

  public sync_from_host (): void {
    this.session.sync_from_host()
    this.render()
  }

  public host_clip_changed (): void {
    if (!this.is_open() || this.session.archivedCharacters.length > 0 || this.session.is_busy()) return
    this.session.editor.selectedClipId = null
    this.session.lastExportInspection = null
    this.sync_from_host()
  }

  public async run_validated_export (preset: UniversalExportPreset): Promise<void> {
    await this.session.run_validated_export(preset)
  }

  public async restore_project (id: string): Promise<void> {
    await this.with_project_load('Restoring browser checkpoint', async () => {
      await this.load_checkpoint(id)
    })
  }

  private async open_project_file (file: File): Promise<void> {
    await this.with_project_load('Opening Project ZIP', async () => {
      const { project, assets } = await ProjectArchive.unpack(await file.arrayBuffer())
      const existing = await this.recovery.store.list().then((recent) => recent.find((draft) => draft.id === project.projectId), () => undefined)
      if (existing !== undefined) {
        const choice = await this.choose_project_version(existing.savedAt, project.updatedAtIso)
        if (choice === '') {
          this.session.log('Project open cancelled.', 'ready')
          return
        }
        if (choice === 'draft') {
          await this.load_checkpoint(existing.id)
          return
        }
        project.projectId = `proj_${crypto.randomUUID()}`
      }
      const characters = await load_project_characters(project, assets)
      this.set_project(project, assets, characters)
      this.session.log(`Opened “${project.name}” from Project ZIP.`)
    })
  }

  private async load_checkpoint (id: string): Promise<void> {
    const draft = await this.recovery.store.load(id)
    if (draft === null) throw new Error('This browser checkpoint was not found.')
    const characters = await load_project_characters(draft.project, draft.assets)
    this.session.set_project(draft.project, draft.assets, characters)
    this.session.restore_rig_settings(draft.state.rigs)
    const editor = this.session.editors.get(draft.state.rigId)
    if (editor !== undefined) this.session.activate_editor(editor)
    if (is_workbench_tab(draft.state.tab)) this.select_tab(draft.state.tab)
    this.recovery.adopt(draft.header.revision)
    this.session.log(`Restored “${draft.project.name}” from this browser.`)
  }

  private async with_project_load (message: string, load: () => Promise<void>): Promise<void> {
    if (this.openingProject || this.session.is_busy()) return
    this.openingProject = true
    try {
      await this.recovery.flush()
      if (this.session.is_busy()) return
      this.session.projectLoading = true
      this.session.log(message, 'working')
      await load()
    } catch (error) {
      this.session.log(`Could not open project. ${error instanceof Error ? error.message : String(error)}`, 'error', 'open-project')
    } finally {
      this.openingProject = false
      this.session.projectLoading = false
      this.render()
    }
  }

  private async choose_project_version (savedAt: number, archiveDate: string): Promise<string> {
    const dialog = document.createElement('dialog')
    dialog.className = 'm2m-wb-dialog'
    dialog.setAttribute('aria-labelledby', 'wb-project-conflict-title')
    dialog.innerHTML = `
      <h2 id="wb-project-conflict-title">Choose a project version</h2>
      <p></p>
      <form method="dialog" class="m2m-wb-row">
        <button class="m2m-wb-btn primary" value="draft">Resume browser checkpoint</button>
        <button class="m2m-wb-btn" value="file">Open ZIP as a separate copy</button>
        <button class="m2m-wb-btn" value="" autofocus>Cancel</button>
      </form>`
    dialog.querySelector('p')!.textContent = `Browser checkpoint saved ${new Date(savedAt).toLocaleString()}. Project ZIP saved ${new Date(archiveDate).toLocaleString()}.`
    return await new Promise((resolve) => {
      dialog.addEventListener('close', () => {
        dialog.remove()
        resolve(dialog.returnValue)
        this.find(`#wb-tab-${this.activeTab}`)?.focus()
      }, { once: true })
      this.rootEl?.append(dialog)
      dialog.showModal()
    })
  }

  private find<E extends HTMLElement = HTMLElement> (selector: string): E | null {
    return this.rootEl?.querySelector<E>(selector) ?? null
  }

  private select_tab (tab: WorkbenchTab, focus = false): void {
    const oldPanel = this.panels.get(this.activeTab)
    if (tab !== this.activeTab && oldPanel !== undefined && !oldPanel.hidden) {
      this.scrollPositions.set(this.activeTab, oldPanel.scrollTop)
    }
    const changed = tab !== this.activeTab
    if (changed) this.session.host.viewport?.stop()
    this.activeTab = tab
    if (changed) {
      this.preferences.layout.tab = tab
      this.preferences.save()
    }
    const guide = this.find('#wb-task-guide')
    if (guide !== null) guide.hidden = tab !== this.taskTab
    for (const id of tabs) {
      const button = this.find(`#wb-tab-${id}`)
      button?.classList.toggle('is-active', id === tab)
      button?.setAttribute('aria-selected', String(id === tab))
      if (button !== null) button.tabIndex = id === tab ? 0 : -1
    }
    this.render()
    const panel = this.panels.get(tab)
    if (changed && panel !== undefined) panel.scrollTop = this.scrollPositions.get(tab) ?? 0
    if (focus) this.find(`#wb-tab-${tab}`)?.focus()
  }

  private update_options (select: HTMLSelectElement, options: Array<[string, string]>, selected: string | null): void {
    if (options.length !== select.options.length ||
      options.some(([value, label], i) => select.options[i].value !== value || select.options[i].textContent !== label)) {
      select.replaceChildren(...options.map(([value, label]) => new Option(label, value)))
    }
    if (selected !== null && select.value !== selected) select.value = selected
  }

  private render_character_selector (): void {
    const picker = this.find('#wb-character-picker')
    const select = picker?.querySelector('select')
    if (picker === null || select == null) return
    picker.hidden = this.session.editors.size === 0
    this.update_options(select, Array.from(this.session.editors, ([id, editor]) => [id, editor.label]),
      this.session.editor.registry.get_rig_id())
    select.disabled = this.session.is_busy()
  }

  private render (): void {
    if (this.rootEl === null) return
    this.render_character_selector()
    this.render_clip_picker()
    const clipCard = this.find('#wb-clip-ownership')!
    const ownership = JSON.stringify([this.session.get_unassigned_clips(), Array.from(this.session.editors, ([id, editor]) => [id, editor.label]),
      this.session.editor.registry.get_rig_id(), this.session.is_busy()])
    if (ownership !== this.ownershipState) {
      this.ownershipState = ownership
      this.clipOwnership.render(clipCard)
    }
    if (this.renderedEditor !== this.session.editor) {
      this.renderedEditor = this.session.editor
      for (const panel of this.panels.values()) panel.replaceChildren()
      this.scrollPositions.clear()
      this.renderedReviews = []
    }

    const reviews = this.session.editor.registry.get_pending_reviews()
    const review = this.find('#wb-review-panel')!
    const reviewChanged = reviews.length !== this.renderedReviews.length || reviews.some((item, i) => this.renderedReviews[i] !== item)
    if (reviewChanged) {
      this.renderedReviews = [...reviews]
      if (!this.identityReview.render(review)) review.replaceChildren()
    }
    review.hidden = reviews.length === 0
    review.setAttribute('aria-labelledby', `wb-tab-${this.activeTab}`)
    for (const [tab, panel] of this.panels) {
      panel.hidden = tab !== this.activeTab || !review.hidden
      this.find(`#wb-tab-${tab}`)?.setAttribute('aria-controls',
        tab === this.activeTab && !review.hidden ? review.id : panel.id)
    }
    const body = this.panels.get(this.activeTab)!
    if (review.hidden) this.workspaces[this.activeTab].render(body)
    this.render_status()
    this.recovery.queue()
  }

  private clip_preference_key (id: string): string {
    const editor = this.session.editor
    const library = this.session.host.get_active_clips().has(id) && this.session.archivedCharacters.length === 0
    return JSON.stringify([library ? this.session.host.get_skeleton_type() : editor.registry.get_rig_id(), id])
  }

  private render_clip_picker (): void {
    const clipPicker = this.find('#wb-clip-picker')!
    const clipSelect = this.find<HTMLSelectElement>('#wb-active-clip')!
    const clips = this.session.available_clips()
    clipPicker.hidden = clips.size === 0
    clipSelect.disabled = this.session.is_busy()
    const selected = this.session.get_editor_clip_id()
    const query = this.find<HTMLInputElement>('#wb-clip-search')?.value.trim().toLowerCase() ?? ''
    const filter = this.find<HTMLSelectElement>('#wb-clip-filter')?.value
    const options = Array.from(clips, ([id, clip]): [string, string] => [id, clip.name]).filter(([id, name]) => {
      if (!name.toLowerCase().includes(query)) return false
      if (filter !== 'favorites' && filter !== 'recent') return true
      const key = this.clip_preference_key(id)
      return filter === 'favorites' ? this.preferences.is_favorite(key) : this.preferences.is_recent(key)
    })
    this.find('#wb-clip-match-count')!.textContent = `${options.length} matching clips`
    const current = selected === null ? undefined : clips.get(selected)
    if (current !== undefined && selected !== null && !options.some(([id]) => id === selected)) options.unshift([selected, current.name])
    this.update_options(clipSelect, options, selected)
    this.find<HTMLButtonElement>('#wb-stop-preview')!.hidden = !this.session.is_previewing()
    const favorited = selected !== null && this.preferences.is_favorite(this.clip_preference_key(selected))
    this.find('#wb-favorite-clip')!.setAttribute('aria-pressed', String(favorited))
  }

  private update_layout (): void {
    if (this.rootEl === null) return
    this.rootEl.dataset.dock = this.preferences.layout.dock
    this.rootEl.style.setProperty('--wb-panel-width', `${this.preferences.layout.width}px`)
  }

  private render_status (): void {
    if (this.panelEl === null) return
    this.render_task_guide()
    const commands = this.find('#wb-commands')!
    const shortcut = this.shortcuts.label('actions')
    commands.title = shortcut === '' ? 'Find actions' : `Find actions (${shortcut})`
    const keys = this.shortcuts.aria('actions')
    if (keys === '') commands.removeAttribute('aria-keyshortcuts')
    else commands.setAttribute('aria-keyshortcuts', keys)
    this.find('#wb-project-name')!.textContent = this.session.project.name
    const save = this.find('#wb-save-status')!
    if (save.textContent !== this.recovery.status) save.textContent = this.recovery.status
    const entries = this.session.notifications.activity
    const latest = entries[0]
    const message = this.session.job ?? latest?.message ??
      (this.session.editors.size === 0 ? 'Ready. Open a rigged character to begin.' : 'Ready.')
    const status = this.find('#wb-latest-status')!
    if (status.textContent !== message) status.textContent = message
    status.dataset.status = this.session.job !== null ? 'working' : latest?.type ?? 'ready'
    status.tabIndex = -1
    this.find('#wb-cancel-job')!.hidden = this.session.activeWorkerAbort === null
    this.find('#wb-job-guidance')!.hidden = !this.session.is_busy()
    const history = this.get_active_history()
    this.find<HTMLButtonElement>('#wb-undo')!.disabled = !(history?.can_undo() ?? false)
    this.find<HTMLButtonElement>('#wb-redo')!.disabled = !(history?.can_redo() ?? false)
    const action = this.find<HTMLButtonElement>('#wb-status-action')!
    const next = latest?.action ?? (this.session.editors.size === 0 && !this.session.is_busy() ? 'open-character' : undefined)
    action.hidden = next === undefined
    if (next !== undefined) {
      action.textContent = get_action(next)?.label ?? ''
      action.onclick = () => this.run_action(next, true)
    }
    if (latest !== this.latestEntries) {
      this.latestEntries = latest
      this.find('#wb-activity-list')!.replaceChildren(...entries.map((entry) => {
        const row = document.createElement('li')
        const context = [entry.character, entry.clip].filter(Boolean).join(' / ')
        const date = new Date(entry.at)
        const time = document.createElement('time')
        time.dateTime = date.toISOString()
        time.textContent = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
        row.dataset.status = entry.type
        row.append(time, ` · ${entry.type} · ${context ? `${context} · ` : ''}${entry.message}`)
        if (entry.action !== undefined) {
          const id = entry.action
          const label = get_action(id)?.label
          if (label !== undefined) {
            const button = document.createElement('button')
            button.type = 'button'
            button.className = 'm2m-wb-btn'
            button.textContent = label
            button.onclick = () => this.run_action(id, true)
            row.append(' ', button)
          }
        }
        return row
      }))
    }
    for (const control of this.panelEl.querySelectorAll<HTMLButtonElement>('.m2m-wb-body button, #wb-preview-clip, #wb-quick-save')) {
      const locked = this.session.is_busy() && !control.id.startsWith('wb-cancel-')
      if (locked) control.setAttribute('aria-disabled', 'true')
      else control.removeAttribute('aria-disabled')
      if (locked) control.title = 'Wait for the current job or cancel it below.'
      else if (control.title === 'Wait for the current job or cancel it below.') control.removeAttribute('title')
    }
  }

  private render_task_guide (): void {
    if (this.taskAction === null || this.activeTab !== this.taskTab) return
    const guide = this.find('#wb-task-guide')
    const text = guide?.querySelector('p')
    const button = guide?.querySelector('button')
    if (text == null || button == null) return
    let id = this.taskAction
    let message = this.taskMessage
    if (this.taskTab === 'combat' && this.session.editor.meshes.length > 0) {
      const editor = this.session.editor
      const attached = editor.importedWeaponObject !== null ||
        this.session.host.get_attached_props?.().some((prop) => prop.parentBone !== null && editor.skeleton.bones.includes(prop.parentBone)) === true
      if (!attached) {
        id = 'example-sword'
        message = 'Attach a weapon to begin. Try the bundled sword or import your own weapon GLB.'
      } else if (this.session.project.attachments.some((anchor) => anchor.semanticRole === 'main-hand')) {
        id = 'attack-window'
        message = 'Weapon setup applied. Choose an animation, review its attack window, then launch the test arena.'
      } else if (editor.lastWeaponProposal !== null) {
        id = 'apply-weapon'
        message = 'Grip and tip suggested. Inspect the handles in the viewport, then apply the weapon setup.'
      } else message = 'Weapon attached. Suggest its grip and tip to continue.'
    }
    const reason = this.disabled_reason(id)
    const detail = reason === '' ? message : `${message} ${reason}`
    const label = get_action(id)?.label ?? 'Continue'
    if (text.textContent !== detail) text.textContent = detail
    if (button.textContent !== label) button.textContent = label
    button.onclick = () => this.run_action(id)
  }

  private disabled_reason (id: string): string {
    const action = get_action(id)
    if (this.session.is_busy() && id !== 'review-rig' && id !== 'assign-clips') return 'Wait for the current job.'
    if (action?.needs === undefined) return ''
    if (action.needs === 'idle') return ''
    if (this.session.editor.meshes.length === 0) return 'Open a rigged character first.'
    if (this.session.editor.registry.get_pending_reviews().length > 0) return 'Review bone identities first.'
    return action.needs === 'clip' && this.session.get_editor_clip_id() === null ? 'Select an animation first.' : ''
  }

  private run_action (id: string, review = false): void {
    const action = get_action(id)
    if (action === undefined) return
    const reason = this.disabled_reason(id)
    if (reason !== '') {
      this.session.log(reason, 'warning', this.session.is_busy() ? undefined
        : this.session.editor.meshes.length === 0 ? 'open-character'
        : this.session.editor.registry.get_pending_reviews().length > 0 ? 'review-rig' : 'select-animation')
      return
    }
    if (!review) {
      const previous = this.recentActions.indexOf(id)
      if (previous >= 0) this.recentActions.splice(previous, 1)
      this.recentActions.unshift(id)
      this.recentActions.length = Math.min(5, this.recentActions.length)
    }
    if (action.href !== undefined) {
      window.location.href = action.href
      return
    }
    if (action.tab !== undefined) this.open(action.tab)
    if (action.handler === 'export-glb') {
      void this.session.run_validated_export('glb-standard')
      return
    }
    if (action.handler === 'select-animation') {
      const picker = this.find<HTMLSelectElement>('#wb-active-clip')
      if (picker !== null && picker.options.length > 0) picker.focus()
      else {
        document.querySelector<HTMLElement>('#mx-tab-animations')?.click()
        document.querySelector<HTMLElement>('#animation-filter')?.focus()
      }
      return
    }
    const target = action.control === undefined ? null
      : Array.from(this.rootEl?.querySelectorAll<HTMLElement>(action.control) ?? [])
        .find((control) => control.closest('[hidden]') === null) ?? null
    if (target === null) return
    target.closest('details')?.setAttribute('open', '')
    if (target.closest('.mx-pro-only') !== null && !ProModeManager.getInstance().is_pro()) {
      document.querySelector<HTMLElement>('#mx-global-pro-toggle')?.focus()
      this.session.log('Switch to Pro to use this editing control.', 'warning')
      return
    }
    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1
    target.focus()
    if (target instanceof HTMLButtonElement && (!review || id.startsWith('retry-'))) target.click()
  }

  private open_actions (opener = document.activeElement): void {
    const existing = this.find<HTMLDialogElement>('#wb-action-dialog')
    if (existing?.open === true) return
    existing?.remove()
    const dialog = document.createElement('dialog')
    dialog.id = 'wb-action-dialog'
    dialog.className = 'm2m-wb-dialog'
    dialog.setAttribute('aria-labelledby', 'wb-action-title')
    dialog.innerHTML = `
      <div class="m2m-wb-row">
        <h2 id="wb-action-title">Workbench actions</h2>
        <form method="dialog"><button class="m2m-wb-btn">Close</button></form>
      </div>
      <label>Find an action <input type="search" autofocus></label>
      <ul aria-label="Matching actions"></ul>
      <details>
        <summary>Keyboard shortcuts</summary>
        <p>Ctrl or ⌘+Z to undo. Add Shift to redo.</p>
        <p>Choose a letter for each Ctrl or ⌘ + Shift shortcut.</p>
        ${configurable_commands.map(([id, label]) => `<label>${label} <select data-shortcut="${id}">
          <option value="">None</option>
          ${id === 'actions' ? '<option value="default">Ctrl or ⌘ + K (default)</option>' : ''}
          ${'ABCDEFGHIJKLMNOPQRSTUVWX'.split('').map((letter) =>
            `<option value="${letter.toLowerCase()}">${letter}</option>`).join('')}
        </select></label>`).join('')}
        <button type="button" id="wb-reset-shortcuts" class="m2m-wb-btn">Restore Defaults</button>
        <p role="status"></p>
      </details>
      <details>
        <summary>Workbench layout</summary>
        <label>Dock position <select id="wb-dock-setting">
          <option value="default">Beside Studio controls</option>
          <option value="left">Left</option>
          <option value="right">Right</option>
        </select></label>
        <label>Panel width <input type="range" min="340" max="720" step="10" id="wb-width-setting" /></label>
        <button type="button" class="m2m-wb-btn" id="wb-reset-layout">Restore Layout</button>
      </details>`
    const query = dialog.querySelector('input')!
    const list = dialog.querySelector('ul')!
    const fields = Array.from(dialog.querySelectorAll<HTMLSelectElement>('[data-shortcut]'))
    const shortcutStatus = dialog.querySelector<HTMLElement>('[role="status"]')!
    const dockSetting = dialog.querySelector<HTMLSelectElement>('#wb-dock-setting')!
    const widthSetting = dialog.querySelector<HTMLInputElement>('#wb-width-setting')!
    dockSetting.value = this.preferences.layout.dock
    widthSetting.value = String(this.preferences.layout.width)
    dockSetting.onchange = () => {
      this.preferences.layout.dock = dockSetting.value as 'default' | 'left' | 'right'
      this.preferences.save()
      this.update_layout()
    }
    widthSetting.oninput = () => {
      this.preferences.layout.width = widthSetting.valueAsNumber
      this.update_layout()
    }
    widthSetting.onchange = () => this.preferences.save()
    dialog.querySelector('#wb-reset-layout')?.addEventListener('click', () => {
      this.preferences.layout.dock = 'default'
      this.preferences.layout.width = 450
      this.preferences.save()
      this.update_layout()
      dockSetting.value = 'default'
      widthSetting.value = '450'
    })
    const syncFields = (): void => {
      for (const field of fields) {
        const shortcut = this.shortcuts.get(field.dataset.shortcut as ShortcutCommand)
        field.value = shortcut === undefined ? '' : shortcut.shift ? shortcut.key : 'default'
      }
      this.render_status()
    }
    let chosen: string | undefined
    const results = (): void => {
      const terms = query.value.trim().toLowerCase().split(/\s+/)
      list.replaceChildren()
      const keys = new Set([...this.recentActions, ...Object.keys(ACTIONS)])
      for (const id of keys) {
        if (id.startsWith('retry-')) continue
        const action = get_action(id)!
        const match = `${action.label} ${action.search ?? ''}`.toLowerCase()
        if (!terms.every((term) => match.includes(term))) continue
        const row = document.createElement('li')
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'm2m-wb-btn'
        button.textContent = action.label
        const category = action.tab === undefined ? 'Project' : WORKBENCH_TABS[action.tab]
        const commandShortcut = this.shortcuts.label(id as ShortcutCommand)
        const reason = this.disabled_reason(id)
        button.disabled = reason !== ''
        row.append(button, ` ${category}${commandShortcut === '' ? '' : ` · ${commandShortcut}`}`)
        if (reason !== '') row.append(` ${reason}`)
        button.onclick = () => {
          chosen = id
          dialog.close()
        }
        list.append(row)
      }
      if (!list.hasChildNodes()) {
        const empty = document.createElement('li')
        empty.textContent = 'No matching actions.'
        list.append(empty)
      }
    }
    for (const field of fields) {
      field.addEventListener('change', () => {
        shortcutStatus.textContent = this.shortcuts.set(field.dataset.shortcut as ShortcutCommand, field.value) ?? 'Shortcut saved.'
        syncFields()
        results()
      })
    }
    dialog.querySelector('#wb-reset-shortcuts')?.addEventListener('click', () => {
      this.shortcuts.reset()
      shortcutStatus.textContent = 'Default shortcuts restored.'
      syncFields()
      results()
    })
    query.addEventListener('input', results)
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        dialog.close()
      }
    })
    query.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') list.querySelector<HTMLButtonElement>('button:enabled')?.click()
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        list.querySelector<HTMLButtonElement>('button:enabled')?.focus()
      }
    })
    dialog.addEventListener('close', () => {
      const wasConnected = dialog.isConnected
      dialog.remove()
      if (wasConnected && opener instanceof HTMLElement) opener.focus()
      if (chosen !== undefined) this.run_action(chosen)
    }, { once: true })
    syncFields()
    results()
    this.rootEl?.append(dialog)
    dialog.showModal()
  }
}

export { AssetValidator }
