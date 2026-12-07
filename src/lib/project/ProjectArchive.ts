import JSZip from 'jszip'
import {
  type MotionProject,
  migrate_motion_project,
  validate_motion_project_schema
} from './ProjectSchema.ts'

export interface ProjectArchiveAssetBlob {
  path: string
  data: Uint8Array
}

export interface LoadedProjectArchive {
  project: MotionProject
  assets: Map<string, Uint8Array>
}

const MANIFEST_ENTRY = 'manifest.json'
const ASSETS_PREFIX = 'assets/'

/**
 * Serializes and deserializes `.m2m.zip` editable project packages.
 * Keeps live Three.js/DOM objects out of persistence and validates schema/migrations on load.
 */
export class ProjectArchive {
  public static async pack (
    project: MotionProject,
    assetBlobs: Map<string, Uint8Array> = new Map()
  ): Promise<Uint8Array> {
    const validation = validate_motion_project_schema(project)
    if (!validation.valid) {
      throw new Error(`Cannot save invalid project: ${validation.errors.join(' ')}`)
    }

    const zip = new JSZip()
    const stamped: MotionProject = {
      ...project,
      updatedAtIso: new Date().toISOString()
    }
    zip.file(MANIFEST_ENTRY, JSON.stringify(stamped, null, 2))

    for (const [assetPath, bytes] of assetBlobs.entries()) {
      const normalized = assetPath.replace(/^\/+/, '')
      const targetPath = normalized.startsWith(ASSETS_PREFIX) ? normalized : `${ASSETS_PREFIX}${normalized}`
      zip.file(targetPath, bytes)
    }

    return await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
  }

  public static async unpack (archiveBytes: Uint8Array | ArrayBuffer): Promise<LoadedProjectArchive> {
    const zip = await JSZip.loadAsync(archiveBytes)
    const manifestFile = zip.file(MANIFEST_ENTRY)
    if (manifestFile === null) {
      throw new Error('Invalid .m2m.zip archive: missing manifest.json')
    }

    const manifestText = await manifestFile.async('string')
    const parsed: unknown = JSON.parse(manifestText)
    const project = migrate_motion_project(parsed)

    const assets = new Map<string, Uint8Array>()
    const assetEntries = Object.keys(zip.files).filter(
      (name) => name.startsWith(ASSETS_PREFIX) && !zip.files[name].dir
    )

    for (const entryPath of assetEntries) {
      const bytes = await zip.files[entryPath].async('uint8array')
      const relative = entryPath.slice(ASSETS_PREFIX.length)
      assets.set(relative, bytes)
    }

    return { project, assets }
  }
}
