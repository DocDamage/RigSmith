import { type SkeletonType } from './enums/SkeletonType.ts'

const DB_NAME = 'mesh2motion-custom-characters'
const STORE_HANDOFF = 'handoff'
const STORE_SAVED = 'saved-characters'
const PENDING_KEY = 'pending-rigged-character'
const DB_VERSION = 1

export interface RiggedCharacterHandoff {
  name: string
  skeleton_type: SkeletonType
  skeleton_scale: number
  glb_buffer: ArrayBuffer
  expand_arms?: number
  thumbnail_data_url?: string
  created_at: number
}

export interface SavedCustomCharacterRecord {
  id: string
  name: string
  skeleton_type: SkeletonType
  skeleton_scale: number
  glb_buffer: ArrayBuffer
  expand_arms?: number
  thumbnail_data_url?: string
  created_at: number
}

function open_characters_db (): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_HANDOFF)) {
        db.createObjectStore(STORE_HANDOFF)
      }
      if (!db.objectStoreNames.contains(STORE_SAVED)) {
        db.createObjectStore(STORE_SAVED, { keyPath: 'id' })
      }
    }
    request.onsuccess = () => { resolve(request.result) }
    request.onerror = () => { reject(request.error ?? new Error('Failed to open custom characters DB')) }
  })
}

function generate_character_id (): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `custom-char-${crypto.randomUUID()}`
  }
  return `custom-char-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/**
 * Stores auto-rigged custom characters in IndexedDB so finishing the
 * Auto-Rigger hands the rigged character directly back to the Studio (/)
 * and keeps it available in the Characters tab.
 */
export class RiggedCharacterStore {
  public static async save_handoff_and_library (handoff: Omit<RiggedCharacterHandoff, 'created_at'>): Promise<SavedCustomCharacterRecord> {
    const now = Date.now()
    const full_handoff: RiggedCharacterHandoff = { ...handoff, created_at: now }
    const saved_record: SavedCustomCharacterRecord = {
      id: generate_character_id(),
      name: handoff.name,
      skeleton_type: handoff.skeleton_type,
      skeleton_scale: handoff.skeleton_scale,
      glb_buffer: handoff.glb_buffer,
      expand_arms: handoff.expand_arms,
      thumbnail_data_url: handoff.thumbnail_data_url,
      created_at: now
    }

    const db = await open_characters_db()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_HANDOFF, STORE_SAVED], 'readwrite')
      tx.objectStore(STORE_HANDOFF).put(full_handoff, PENDING_KEY)
      tx.objectStore(STORE_SAVED).put(saved_record)
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        reject(tx.error ?? new Error('Failed to store rigged character'))
      }
    })

    return saved_record
  }

  public static async consume_handoff (): Promise<RiggedCharacterHandoff | null> {
    if (typeof indexedDB === 'undefined') {
      return null
    }

    try {
      const db = await open_characters_db()
      return await new Promise<RiggedCharacterHandoff | null>((resolve, reject) => {
        const tx = db.transaction(STORE_HANDOFF, 'readwrite')
        const store = tx.objectStore(STORE_HANDOFF)
        const req = store.get(PENDING_KEY)
        req.onsuccess = () => {
          const record = req.result as RiggedCharacterHandoff | undefined
          if (record === undefined) {
            db.close()
            resolve(null)
            return
          }
          store.delete(PENDING_KEY)
          tx.oncomplete = () => {
            db.close()
            resolve(record)
          }
        }
        req.onerror = () => {
          db.close()
          reject(req.error ?? new Error('Failed to read rigged character handoff'))
        }
      })
    } catch (error) {
      console.warn('Could not read rigged character handoff:', error)
      return null
    }
  }

  public static async list_saved_characters (): Promise<SavedCustomCharacterRecord[]> {
    if (typeof indexedDB === 'undefined') {
      return []
    }

    try {
      const db = await open_characters_db()
      return await new Promise<SavedCustomCharacterRecord[]>((resolve, reject) => {
        const tx = db.transaction(STORE_SAVED, 'readonly')
        const store = tx.objectStore(STORE_SAVED)
        const req = store.getAll()
        req.onsuccess = () => {
          db.close()
          const records = (req.result as SavedCustomCharacterRecord[] | undefined) ?? []
          records.sort((a, b) => b.created_at - a.created_at)
          resolve(records)
        }
        req.onerror = () => {
          db.close()
          reject(req.error ?? new Error('Failed to list saved custom characters'))
        }
      })
    } catch (error) {
      console.warn('Could not list saved custom characters:', error)
      return []
    }
  }

  public static async delete_saved_character (id: string): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      return
    }

    const db = await open_characters_db()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SAVED, 'readwrite')
      tx.objectStore(STORE_SAVED).delete(id)
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        reject(tx.error ?? new Error('Failed to delete custom character'))
      }
    })
  }
}
