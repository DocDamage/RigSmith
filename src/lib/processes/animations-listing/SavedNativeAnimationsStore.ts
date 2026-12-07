import { AnimationClip, type AnimationClipJSON } from 'three'
import { type SkeletonType } from '../../enums/SkeletonType.ts'
import { AnimationUtility } from './AnimationUtility.ts'

const DB_NAME = 'mesh2motion-native-animations'
const STORE_NAME = 'animations'
const DB_VERSION = 1

export interface SavedNativeAnimationRecord {
  id: string
  name: string
  skeleton_type: SkeletonType
  tags: string[]
  clip_json: AnimationClipJSON
  preview_frames?: string[]
  created_at: number
}

function open_animations_db (): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' })
        store.createIndex('skeleton_type', 'skeleton_type', { unique: false })
      }
    }
    request.onsuccess = () => { resolve(request.result) }
    request.onerror = () => { reject(request.error ?? new Error('Failed to open animations database')) }
  })
}

function generate_id (): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `saved-native-${crypto.randomUUID()}`
  }
  return `saved-native-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/**
 * Persists user-imported animations in IndexedDB so they behave as native
 * animations across page reloads, built-in characters, and custom rigs.
 */
export class SavedNativeAnimationsStore {
  public static async list_for_skeleton (skeleton_type: SkeletonType): Promise<SavedNativeAnimationRecord[]> {
    if (typeof indexedDB === 'undefined') {
      return []
    }

    try {
      const db = await open_animations_db()
      return await new Promise<SavedNativeAnimationRecord[]>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const store = tx.objectStore(STORE_NAME)
        const index = store.index('skeleton_type')
        const req = index.getAll(skeleton_type)

        req.onsuccess = () => {
          db.close()
          const records = (req.result as SavedNativeAnimationRecord[] | undefined) ?? []
          records.sort((a, b) => a.name.localeCompare(b.name))
          resolve(records)
        }
        req.onerror = () => {
          db.close()
          reject(req.error ?? new Error('Failed to list saved native animations'))
        }
      })
    } catch (error) {
      console.warn('Could not read saved native animations:', error)
      return []
    }
  }

  public static async save_animation (
    name: string,
    skeleton_type: SkeletonType,
    clip: AnimationClip,
    tags: string[] = ['custom'],
    source_skeleton_scale: number = 1.0,
    preview_frames?: string[]
  ): Promise<SavedNativeAnimationRecord> {
    const canonical_clip = AnimationUtility.deep_clone_animation_clip(clip)
    canonical_clip.name = name

    // Normalize position tracks back to skeleton_scale = 1.0 so the clip
    // scales properly when loaded onto characters of different sizes.
    if (source_skeleton_scale > 0 && source_skeleton_scale !== 1.0) {
      AnimationUtility.apply_skeleton_scale_to_position_keyframes([canonical_clip], 1 / source_skeleton_scale)
    }

    const record: SavedNativeAnimationRecord = {
      id: generate_id(),
      name,
      skeleton_type,
      tags: tags.length > 0 ? tags : ['custom'],
      clip_json: AnimationClip.toJSON(canonical_clip),
      preview_frames,
      created_at: Date.now()
    }

    const db = await open_animations_db()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      store.put(record)
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        reject(tx.error ?? new Error('Failed to save native animation'))
      }
    })

    return record
  }

  public static async delete_animation (id: string): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      return
    }

    const db = await open_animations_db()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      store.delete(id)
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        reject(tx.error ?? new Error('Failed to delete saved native animation'))
      }
    })
  }

  public static parse_record_clip (record: SavedNativeAnimationRecord, skeleton_scale: number): AnimationClip {
    const parsed_clip = AnimationClip.parse(record.clip_json)
    parsed_clip.name = record.name
    if (skeleton_scale !== 1.0 && skeleton_scale > 0) {
      AnimationUtility.apply_skeleton_scale_to_position_keyframes([parsed_clip], skeleton_scale)
    }
    return parsed_clip
  }
}
