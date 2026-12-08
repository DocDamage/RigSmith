import { WorkbenchDraftStore } from '../session/WorkbenchDraftStore.ts'
import { type WorkbenchRigDraft, type WorkbenchSession } from './WorkbenchSession.ts'

export interface WorkbenchDraftState {
  tab: string
  rigId: string
  rigs: Array<[string, WorkbenchRigDraft]>
}

export class WorkbenchRecovery {
  public readonly store = new WorkbenchDraftStore<WorkbenchDraftState>()
  public status = 'No browser checkpoint yet'
  private revision: string | null = null
  private saved = ''
  private timer: ReturnType<typeof setTimeout> | undefined
  private saving: Promise<void> | null = null
  private failed = ''
  private disposed = false
  private generation = 0

  constructor (
    private readonly session: WorkbenchSession,
    private readonly get_tab: () => string,
    private readonly update_status: () => void
  ) {}

  private capture () {
    const project = this.session.get_project()
    const state: WorkbenchDraftState = {
      tab: this.get_tab(), rigId: this.session.editor.registry.get_rig_id(),
      rigs: this.session.snapshot_rig_settings()
    }
    const assets = Array.from(this.session.editors, ([id, editor]) => this.session.asset_fingerprint(id, editor, project))
    return { project, state, fingerprint: JSON.stringify([project, state, assets]) }
  }

  public queue (): void {
    if (this.disposed || this.session.editors.size === 0 || this.session.is_busy() || this.saving !== null) return
    if (Array.from(this.session.editors.values()).some((editor) => editor.registry.get_pending_reviews().length > 0)) {
      this.set_status('Review bone identities to resume autosave')
      return
    }
    const { fingerprint } = this.capture()
    if (fingerprint === this.saved || fingerprint === this.failed) return
    clearTimeout(this.timer)
    this.set_status('Unsaved edits')
    this.timer = setTimeout(() => { void this.flush() }, 500)
  }

  public async flush (): Promise<void> {
    clearTimeout(this.timer)
    if (this.saving !== null) return await this.saving
    if (this.disposed || this.session.editors.size === 0 || this.session.is_busy() ||
      Array.from(this.session.editors.values()).some((editor) => editor.registry.get_pending_reviews().length > 0)) return

    const { fingerprint, project, state } = this.capture()
    if (fingerprint === this.saved) return
    const savedProject = structuredClone(project)
    const savedState = structuredClone(state)
    const generation = this.generation
    this.set_status('Autosaving…')
    this.saving = (async () => {
      try {
        const assets = await this.session.build_assets_for_package(savedProject, true)
        // Keep the last complete checkpoint if an edit or job changed the inputs during encoding.
        if (this.disposed || generation !== this.generation || this.session.is_busy() || fingerprint !== this.capture().fingerprint) return
        const header = await this.store.save({ project: savedProject, assets }, savedState, this.revision)
        if (this.disposed || generation !== this.generation) return
        this.revision = header.revision
        this.saved = fingerprint
        this.failed = ''
        this.set_status('Saved in this browser')
      } catch (error) {
        if (this.disposed || generation !== this.generation) return
        this.failed = fingerprint
        const reason = error instanceof Error ? ` ${error.message}` : ''
        this.set_status(`Autosave failed.${reason} Save a Project ZIP to keep your edits.`)
      }
    })()
    try {
      await this.saving
    } finally {
      this.saving = null
      this.queue()
    }
  }

  public adopt (revision: string | null): void {
    this.generation++
    clearTimeout(this.timer)
    this.revision = revision
    this.failed = ''
    this.saved = revision === null ? '' : this.capture().fingerprint
    this.set_status(revision === null ? 'No browser checkpoint yet' : 'Saved in this browser')
  }

  public dispose (): void {
    this.disposed = true
    clearTimeout(this.timer)
  }

  private set_status (status: string): void {
    if (this.status === status) return
    this.status = status
    this.update_status()
  }
}
