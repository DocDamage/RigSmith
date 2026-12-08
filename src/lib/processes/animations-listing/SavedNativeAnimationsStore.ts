import { AnimationClip, type AnimationClipJSON } from 'three'
import { type SkeletonType } from '../../enums/SkeletonType.ts'
import { AnimationUtility } from './AnimationUtility.ts'
import { type ImportedMotionSource } from './ImportedMotionSource.ts'

const DB_NAME = 'mesh2motion-native-animations'
const STORE_NAME = 'animations'
const DB_VERSION = 1

export interface SavedNativeAnimationRecord {
  id: string
  name: string
  skeleton_type: SkeletonType
  tags: string[]
  pack?: string
  retarget_revision?: number
  imported_motion?: ImportedMotionSource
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
    preview_frames?: string[],
    imported_motion?: ImportedMotionSource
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
      imported_motion,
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

  /** Save one folder import atomically. Stable clip IDs let a repeat import skip identical clips. */
  public static async save_folder_animations (skeleton_type: SkeletonType, clips: Array<{
    clip: AnimationClip
    pack: string
    scale: number
    origin?: { package_path: string, clip: AnimationClip }
    retarget_revision?: number
    imported_motion?: ImportedMotionSource
  }>): Promise<Array<{ record: SavedNativeAnimationRecord, updated: boolean } | null>> {
    if (clips.length === 0) return []
    const records = await Promise.all(clips.map(async ({ clip, pack, scale, origin, retarget_revision, imported_motion }): Promise<SavedNativeAnimationRecord> => {
      const canonical = AnimationUtility.deep_clone_animation_clip(clip)
      if (scale > 0 && scale !== 1) AnimationUtility.apply_skeleton_scale_to_position_keyframes([canonical], 1 / scale)
      const clip_json = AnimationClip.toJSON(canonical)
      const identity = origin === undefined
        ? [clip_json.name, clip_json.duration, clip_json.tracks]
        : [origin.package_path.toLowerCase(), origin.clip.duration, AnimationClip.toJSON(origin.clip).tracks.sort((a, b) => a.name.localeCompare(b.name))]
      const bytes = new TextEncoder().encode(JSON.stringify([skeleton_type, identity]))
      const digest = await globalThis.crypto?.subtle?.digest('SHA-256', bytes)
      const id = digest === undefined ? generate_id() : `saved-native-folder-${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`
      return { id, name: clip.name, tags: ['custom'], pack, skeleton_type, clip_json, created_at: Date.now(), retarget_revision, imported_motion }
    }))

    const db = await open_animations_db()
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        const changes: Array<{ record: SavedNativeAnimationRecord, updated: boolean } | null> = records.map(() => null)
        const scheduled = new Set<string>()
        records.forEach((record, index) => {
          if (scheduled.has(record.id)) return
          scheduled.add(record.id)
          const request = store.get(record.id)
          request.onsuccess = () => {
            const existing = request.result as SavedNativeAnimationRecord | undefined
            if (existing !== undefined) {
              if ((record.retarget_revision ?? 0) <= (existing.retarget_revision ?? 0)) return
              const updated = {
                ...existing,
                clip_json: record.clip_json,
                retarget_revision: record.retarget_revision,
                imported_motion: record.imported_motion,
                // A preview generated for the earlier motion is stale.
                preview_frames: undefined
              }
              store.put(updated)
              changes[index] = { record: updated, updated: true }
            } else {
              store.add(record)
              changes[index] = { record, updated: false }
            }
          }
        })
        tx.oncomplete = () => { resolve(changes) }
        tx.onabort = () => { reject(tx.error ?? new Error('Could not save the animation folder.')) }
      })
    } finally {
      db.close()
    }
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
