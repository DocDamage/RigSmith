import {
  RIG_SESSION_VERSION,
  type RigSessionGeometryRecord,
  type RigSessionModelSource,
  type RigSessionRigState,
  type RigSessionStore
} from './RigSessionStore.ts'
import { type ManualWeightOverrides } from '../processes/weight-painting/interfaces/ManualWeightOverrides.ts'
import { type Vec3Tuple } from '../processes/edit-skeleton/SkeletonSnapshot.ts'

/** Where the model on screen came from, before it is turned into storable bytes. */
export type LiveModelSource =
  | { kind: 'file', file: File }
  | { kind: 'reference', path: string }

/** What the autosave needs to read from the editor. */
export interface RigSessionHost {
  get_model_source: () => LiveModelSource | null
  get_display_name: () => string
  capture_geometry: () => RigSessionGeometryRecord['meshes']
  /** null when there is no editable skeleton to read */
  capture_rig: () => RigSessionRigState | null
  get_weight_revision: () => number
  get_weight_overrides: () => ManualWeightOverrides
}

export interface RigSessionAutosaveOptions {
  now?: () => number
  generate_session_id?: () => string
}

function default_session_id (): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Decides what to write and when; {@link RigSessionStore} decides how.
 *
 * Writes go through one promise chain, so records always land in the order they were
 * captured (a model is stored before the bones placed on it), and a slow write of the
 * source file can't race a newer model load.
 */
export class RigSessionAutosave {
  private session_id: string | null = null
  private last_rig_fingerprint: string | null = null
  private suspended = false
  private adopted_session_id: string | null = null
  private write_chain: Promise<void> = Promise.resolve()
  private readonly now: () => number
  private readonly generate_session_id: () => string

  constructor (
    private readonly store: RigSessionStore,
    private readonly host: RigSessionHost,
    options: RigSessionAutosaveOptions = {}
  ) {
    this.now = options.now ?? Date.now
    this.generate_session_id = options.generate_session_id ?? default_session_id
  }

  public current_session_id (): string | null {
    return this.session_id
  }

  /** A model finished loading: start a session for it and store its source. */
  public model_loaded (): void {
    this.last_rig_fingerprint = null

    if (this.adopted_session_id !== null) {
      // restoring a draft: the model is already stored under this id
      this.session_id = this.adopted_session_id
      this.adopted_session_id = null
      return
    }

    const source = this.host.get_model_source()
    if (source === null) {
      this.session_id = null
      return
    }

    const session_id = this.generate_session_id()
    this.session_id = session_id
    const display_name = this.host.get_display_name()

    this.enqueue(async () => {
      const stored_source: RigSessionModelSource = source.kind === 'file'
        ? { kind: 'file', name: source.file.name, type: source.file.type, buffer: await source.file.arrayBuffer() }
        : source
      if (this.session_id !== session_id) return // another model replaced this one meanwhile
      await this.store.save_model({
        version: RIG_SESSION_VERSION,
        session_id,
        saved_at: this.now(),
        display_name,
        source: stored_source
      })
    })
  }

  /** Bone editing began: the model's geometry is final for this rig, so store it with the bones. */
  public editing_started (): void {
    this.save_geometry()
    this.last_rig_fingerprint = null
    this.save_rig_if_changed()
  }

  /** Saves the geometry and remaining gizmo offset so the Orient step can be resumed. */
  public orientation_changed (position: Vec3Tuple): void {
    this.save_geometry(position)
  }

  private save_geometry (model_position?: Vec3Tuple): void {
    const session_id = this.session_id
    if (this.suspended || session_id === null) return

    const meshes = this.host.capture_geometry()
    const saved_at = this.now()
    this.enqueue(async () => {
      await this.store.save_geometry({ version: RIG_SESSION_VERSION, session_id, meshes, model_position, saved_at })
    })
  }

  /** Cheap to call often: writes only when a bone or marker actually moved. */
  public save_rig_if_changed (): void {
    const session_id = this.session_id
    if (this.suspended || session_id === null) return

    const rig = this.host.capture_rig()
    if (rig === null) return

    const fingerprint = JSON.stringify([rig, this.host.get_weight_revision()])
    if (fingerprint === this.last_rig_fingerprint) return
    this.last_rig_fingerprint = fingerprint

    const saved_at = this.now()
    const weight_overrides = structuredClone(this.host.get_weight_overrides())
    this.enqueue(async () => {
      try {
        await this.store.save_rig({ ...rig, weight_overrides, version: RIG_SESSION_VERSION, session_id, saved_at })
      } catch (error) {
        if (this.session_id === session_id && this.last_rig_fingerprint === fingerprint) this.last_rig_fingerprint = null
        throw error
      }
    })
  }

  /**
   * The next {@link model_loaded} reuses this stored session instead of starting a new one.
   * Pass null to cancel (e.g. the restore failed before the model loaded).
   */
  public adopt_session (session_id: string | null): void {
    this.adopted_session_id = session_id
  }

  /** Pause capturing (e.g. while a restore puts the editor back together). */
  public suspend (): void {
    this.suspended = true
  }

  public resume (): void {
    this.suspended = false
  }

  /** Forget the draft, e.g. once the rig has been handed off to the Studio. */
  public async clear (): Promise<void> {
    this.session_id = null
    this.adopted_session_id = null
    this.last_rig_fingerprint = null
    this.enqueue(async () => { await this.store.clear() })
    await this.flush()
  }

  /** Resolves once every write queued so far has finished (or failed). */
  public async flush (): Promise<void> {
    await this.write_chain
  }

  private enqueue (write: () => Promise<void>): void {
    this.write_chain = this.write_chain.then(write).catch((error: unknown) => {
      // autosave is best effort (private mode, full disk...): never break editing over it
      console.warn('Could not autosave the rig session:', error)
    })
  }
}
