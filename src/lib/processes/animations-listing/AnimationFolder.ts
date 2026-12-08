import JSZip from 'jszip'

const local_import_url = '/api/local/animation-import'
const standard_formats = /\.(fbx|glb|gltf)$/i
const unreal_packages = /\.(uasset|uexp|ubulk|uptnl)$/i

export interface FolderAnimationFile {
  file: File
  path: string
  resources?: ReadonlyMap<string, File>
  clip_paths?: ReadonlyMap<string, string>
}

interface FolderScan {
  files: FolderAnimationFile[]
  warnings: string[]
}

export async function scan_animation_folder (selection: File[], on_status: (message: string) => void, signal: AbortSignal): Promise<FolderScan> {
  const files: FolderAnimationFile[] = []
  const warnings: string[] = []
  const folder_files = new Map(selection.map(file => [file.webkitRelativePath || file.name, file]))
  const selections = [folder_files]
  for (const [path, file] of folder_files) {
    signal.throwIfAborted()
    if (!path.toLowerCase().endsWith('.zip')) continue
    try {
      const archive = await JSZip.loadAsync(await file.arrayBuffer())
      const entries = new Map<string, File>()
      for (const entry of Object.values(archive.files)) {
        signal.throwIfAborted()
        if (entry.dir) continue
        entries.set(`${path.slice(0, -4)}/${entry.name}`, new File([await entry.async('arraybuffer')], entry.name.split('/').pop()!))
      }
      selections.push(entries)
    } catch {
      signal.throwIfAborted()
      warnings.push(`Couldn't open ${file.name}.`)
    }
  }

  for (const resources of selections) {
    signal.throwIfAborted()
    for (const [path, file] of resources) {
      if (standard_formats.test(path)) files.push({ file, path, resources })
    }
    if (!Array.from(resources.keys()).some(path => path.toLowerCase().endsWith('.uasset'))) continue
    try {
      on_status('Converting Unreal animations locally…')
      const converted = await convert_unreal_folder(resources, signal)
      files.push(...converted.files)
      warnings.push(...converted.warnings)
    } catch (error) {
      signal.throwIfAborted()
      warnings.push(error instanceof Error ? error.message : String(error))
    }
  }
  return { files, warnings }
}

async function convert_unreal_folder (files: ReadonlyMap<string, File>, signal: AbortSignal): Promise<FolderScan> {
  const response = await fetch(local_import_url, { cache: 'no-store', signal })
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('Unreal assets require the local RigSmith app. FBX and glTF animations can import in the browser.')
  }

  const packages = new Map(Array.from(files).filter(([path]) => unreal_packages.test(path)))
  const relevant = new Set<string>()
  let found_clips = false
  for (const [path, file] of packages) {
    signal.throwIfAborted()
    if (!path.toLowerCase().endsWith('.uasset')) continue
    const header = new TextDecoder().decode(await file.slice(0, 256 * 1024).arrayBuffer())
    const clip = /\0(?:\/Script\/Engine\.)?AnimSequence\0|\0BoneAnimationTracks\0/.test(header)
    const skeleton = /\0\/Script\/Engine\.Skeleton\0|\0ReferenceSkeleton\0/.test(header)
    if (clip || skeleton) relevant.add(path.slice(0, -7).toLowerCase())
    found_clips ||= clip
  }
  const form = new FormData()
  for (const [path, file] of packages) {
    const stem = path.slice(0, path.lastIndexOf('.')).toLowerCase()
    if (!found_clips || relevant.has(stem)) form.append(path, file)
  }

  const result = await fetch(local_import_url, { method: 'POST', body: form, signal })
  if (!result.ok) {
    const error = await result.json().catch(() => null) as { message?: string } | null
    throw new Error(error?.message ?? 'Unreal animation conversion failed.')
  }
  const archive = await JSZip.loadAsync(await result.arrayBuffer())
  const metadata = archive.file('animations.json')
  if (metadata === null) throw new Error('The animation converter returned an incomplete result.')
  const manifest = JSON.parse(await metadata.async('string')) as {
    sets: Array<{ file: string, clips: Array<{ name: string, package?: string }> }>, warnings: string[]
  }
  const converted: FolderAnimationFile[] = []
  for (const set of manifest.sets) {
    const entry = archive.file(set.file)
    if (entry === null) throw new Error('The animation converter returned an incomplete clip set.')
    const file = new File([await entry.async('arraybuffer')], set.file, { type: 'model/gltf-binary' })
    const clip_paths = new Map(set.clips.map(clip => [clip.name, clip.package ?? clip.name]))
    converted.push({ file, path: set.file, clip_paths })
  }
  return { files: converted, warnings: manifest.warnings }
}
