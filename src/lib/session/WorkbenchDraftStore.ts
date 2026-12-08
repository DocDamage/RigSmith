import { migrate_motion_project, type MotionProject } from '../project/ProjectSchema.ts'

interface Snapshot {
  project: MotionProject
  assets: Map<string, Uint8Array>
}

interface DraftHeader {
  version: 1
  id: string
  name: string
  savedAt: number
  revision: string
}

interface DraftRecord<State> {
  header: DraftHeader
  project: MotionProject
  assetPaths: string[]
  state: State
}

export class WorkbenchDraftConflict extends Error {
  constructor () {
    super('A newer checkpoint exists in another tab. Open it from Quick Start or save a Project ZIP to keep this version.')
  }
}

/** Metadata and changed assets are committed together. Asset keys are scoped to a project. */
export class WorkbenchDraftStore<State = unknown> {
  private db: Promise<IDBDatabase> | null = null
  private readonly persistedAssets = new Map<string, Map<string, Uint8Array>>()

  private async open (): Promise<IDBDatabase> {
    this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('rigsmith-workbench', 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('recent', { keyPath: 'id' })
        request.result.createObjectStore('projects')
        request.result.createObjectStore('assets')
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(new Error('The recovery database is unavailable.'))
    }).catch((error: unknown) => {
      this.db = null
      throw error
    })
    return await this.db
  }

  public async list (): Promise<DraftHeader[]> {
    const db = await this.open()
    return await new Promise((resolve, reject) => {
      const request = db.transaction('recent').objectStore('recent').getAll()
      request.onsuccess = () => resolve((request.result as DraftHeader[])
        .filter((entry) => entry.version === 1).sort((a, b) => b.savedAt - a.savedAt))
      request.onerror = () => reject(request.error)
    })
  }

  public async load (id: string): Promise<(Snapshot & { header: DraftHeader, state: State }) | null> {
    const db = await this.open()
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['projects', 'assets'])
      const request = tx.objectStore('projects').get(id)
      const assets = new Map<string, Uint8Array>()
      let record: DraftRecord<State> | undefined
      request.onsuccess = () => {
        record = request.result as DraftRecord<State> | undefined
        if (record?.header.version !== 1) return
        for (const path of record.assetPaths) {
          const asset = tx.objectStore('assets').get([id, path])
          asset.onsuccess = () => {
            if (asset.result instanceof Uint8Array) assets.set(path, asset.result)
          }
        }
      }
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error ?? new Error('Could not read the checkpoint.'))
      tx.oncomplete = () => {
        if (record?.header.version !== 1) return resolve(null)
        try {
          if (assets.size !== record.assetPaths.length) throw new Error('A saved project asset is missing.')
          const project = migrate_motion_project(record.project)
          this.persistedAssets.set(id, assets)
          resolve({ project, assets, header: record.header, state: record.state })
        } catch (error) {
          reject(error)
        }
      }
    })
  }

  public async save (snapshot: Snapshot, state: State, expectedRevision: string | null): Promise<DraftHeader> {
    const db = await this.open()
    const id = snapshot.project.projectId
    const header: DraftHeader = {
      version: 1, id, name: snapshot.project.name, savedAt: Date.now(), revision: crypto.randomUUID()
    }
    const previousAssets = this.persistedAssets.get(id)
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['recent', 'projects', 'assets'], 'readwrite')
      const recent = tx.objectStore('recent')
      const projects = tx.objectStore('projects')
      const assets = tx.objectStore('assets')
      const previous = projects.get(id)
      let conflict = false
      previous.onsuccess = () => {
        const record = previous.result as DraftRecord<State> | undefined
        if ((record?.header.revision ?? null) !== expectedRevision) {
          conflict = true
          tx.abort()
          return
        }
        for (const path of record?.assetPaths ?? []) {
          if (!snapshot.assets.has(path)) assets.delete([id, path])
        }
        for (const [path, bytes] of snapshot.assets) {
          if (previousAssets?.get(path) !== bytes) assets.put(bytes, [id, path])
        }
        const checkpoint: DraftRecord<State> = { header, project: snapshot.project, assetPaths: [...snapshot.assets.keys()], state }
        projects.put(checkpoint, id)
        recent.put(header)
      }
      tx.onabort = () => reject(conflict ? new WorkbenchDraftConflict() : (tx.error ?? new Error('Could not save the checkpoint.')))
      tx.oncomplete = () => {
        this.persistedAssets.set(id, new Map(snapshot.assets))
        resolve(header)
      }
    })
  }
}
