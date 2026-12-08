import { type SkeletonType } from '../enums/SkeletonType.ts'
import { type ProcessStep } from '../enums/ProcessStep.ts'
import { type BoneTransformSnapshot, type Vec3Tuple } from '../processes/edit-skeleton/SkeletonSnapshot.ts'
import { type ManualWeightOverrides } from '../processes/weight-painting/interfaces/ManualWeightOverrides.ts'

/**
 * Persistence for the Auto-Rigger's in-progress work ("rig session"), so a reload,
 * a crash or a closed tab doesn't throw away the bones and markers a user placed.
 *
 * A session is three records, written at different rates:
 * - `model`: the source file (or reference model path). Written once per model load.
 * - `geometry`: the model's vertex positions/normals after any rotate, move or
 *   floor-align done in the Load Skeleton step. Written when bone editing starts.
 * - `rig`: skeleton choice plus every bone transform and marker. Small; rewritten
 *   whenever it changes while bones are being edited.
 *
 * Every record carries the `session_id` of the model it belongs to, so a reader can
 * never pair one model with another model's bones.
 */

export const RIG_SESSION_VERSION = 1

/** Drafts older than this are dropped instead of offered for restore. */
export const RIG_SESSION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

export type RigSessionModelSource =
  | { kind: 'file', name: string, type: string, buffer: ArrayBuffer }
  | { kind: 'reference', path: string }

export interface RigSessionModelRecord {
  version: number
  session_id: string
  saved_at: number
  display_name: string
  source: RigSessionModelSource
}

export interface RigSessionGeometryRecord {
  version: number
  session_id: string
  /** one entry per mesh, in `traverse()` order of the loaded model */
  meshes: Array<{ position: Float32Array, normal: Float32Array | null }>
  /** Present while the draft is at the Orient step, before the gizmo position is baked. */
  model_position?: Vec3Tuple
  saved_at?: number
}

export type RigSessionBoneTransform = BoneTransformSnapshot

export interface RigSessionRigState {
  skeleton_type: SkeletonType
  hand_skeleton_type: string
  skeleton_scale: number
  bones: RigSessionBoneTransform[]
  /** Standard-mode joint markers (chin, wrists, ...), when that overlay is in use */
  markers: Record<string, Vec3Tuple> | null
  step?: ProcessStep.EditSkeleton | ProcessStep.WeightPainting | ProcessStep.AnimationsListing
  weight_overrides?: ManualWeightOverrides
}

export interface RigSessionRigRecord extends RigSessionRigState {
  version: number
  session_id: string
  saved_at: number
}

export interface RigSessionDraft {
  session_id: string
  saved_at: number
  display_name: string
  source: RigSessionModelSource
  geometry: RigSessionGeometryRecord | null
  rig: RigSessionRigRecord | null
}

type RecordKey = 'model' | 'geometry' | 'rig'

/** Minimal key-value surface so tests can swap IndexedDB for a Map. */
export interface RigSessionBackend {
  get: (key: RecordKey) => Promise<unknown>
  put: (key: RecordKey, value: unknown) => Promise<void>
  delete_all: () => Promise<void>
}

const DB_NAME = 'mesh2motion-rig-session'
const STORE_NAME = 'records'
const DB_VERSION = 1

class IndexedDbBackend implements RigSessionBackend {
  private db_promise: Promise<IDBDatabase> | null = null

  private async open (): Promise<IDBDatabase> {
    this.db_promise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) {
          request.result.createObjectStore(STORE_NAME)
        }
      }
      request.onsuccess = () => { resolve(request.result) }
      request.onerror = () => { reject(request.error ?? new Error('Failed to open the rig session database')) }
    }).catch((error: unknown) => {
      this.db_promise = null // let a later call try again
      throw error
    })
    return await this.db_promise
  }

  private async run (mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest | undefined): Promise<unknown> {
    const db = await this.open()
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode)
      const request = action(tx.objectStore(STORE_NAME))
      tx.oncomplete = () => { resolve(request?.result) }
      tx.onerror = () => { reject(tx.error ?? new Error('Rig session database transaction failed')) }
      tx.onabort = () => { reject(tx.error ?? new Error('Rig session database transaction aborted')) }
    })
  }

  public async get (key: RecordKey): Promise<unknown> {
    return await this.run('readonly', (store) => store.get(key))
  }

  public async put (key: RecordKey, value: unknown): Promise<void> {
    await this.run('readwrite', (store) => store.put(value, key))
  }

  public async delete_all (): Promise<void> {
    await this.run('readwrite', (store) => store.clear())
  }
}

/** In-memory backend: used by tests, and as a no-persistence fallback. */
export class MemoryRigSessionBackend implements RigSessionBackend {
  public readonly records = new Map<RecordKey, unknown>()

  public async get (key: RecordKey): Promise<unknown> {
    return this.records.get(key)
  }

  public async put (key: RecordKey, value: unknown): Promise<void> {
    this.records.set(key, structuredClone(value))
  }

  public async delete_all (): Promise<void> {
    this.records.clear()
  }
}

function is_current (record: unknown, session_id?: string): boolean {
  if (typeof record !== 'object' || record === null) return false
  const candidate = record as { version?: unknown, session_id?: unknown }
  if (candidate.version !== RIG_SESSION_VERSION) return false
  return session_id === undefined || candidate.session_id === session_id
}

export class RigSessionStore {
  private readonly backend: RigSessionBackend | null

  constructor (backend?: RigSessionBackend) {
    if (backend !== undefined) {
      this.backend = backend
    } else {
      this.backend = typeof indexedDB === 'undefined' ? null : new IndexedDbBackend()
    }
  }

  public is_available (): boolean {
    return this.backend !== null
  }

  /** Starts a new session: anything saved for an earlier model stops being readable. */
  public async save_model (record: RigSessionModelRecord): Promise<void> {
    await this.backend?.put('model', record)
  }

  public async save_geometry (record: RigSessionGeometryRecord): Promise<void> {
    await this.backend?.put('geometry', record)
  }

  public async save_rig (record: RigSessionRigRecord): Promise<void> {
    await this.backend?.put('rig', record)
  }

  public async clear (): Promise<void> {
    await this.backend?.delete_all()
  }

  /**
   * The saved draft, or null when there is none, it is from an older format, or it
   * has expired (expired drafts are deleted).
   */
  public async load (now: number = Date.now()): Promise<RigSessionDraft | null> {
    if (this.backend === null) return null

    const model = await this.backend.get('model')
    if (!is_current(model)) return null
    const model_record = model as RigSessionModelRecord

    const stored_geometry = await this.backend.get('geometry')
    const geometry = is_current(stored_geometry, model_record.session_id) ? stored_geometry as RigSessionGeometryRecord : null
    const rig = await this.backend.get('rig')
    const rig_record = geometry?.model_position === undefined && is_current(rig, model_record.session_id) ? rig as RigSessionRigRecord : null
    const saved_at = Math.max(model_record.saved_at, rig_record?.saved_at ?? 0, geometry?.saved_at ?? 0)

    if (now - saved_at > RIG_SESSION_MAX_AGE_MS) {
      await this.clear()
      return null
    }

    return {
      session_id: model_record.session_id,
      saved_at,
      display_name: model_record.display_name,
      source: model_record.source,
      geometry,
      rig: rig_record
    }
  }
}
