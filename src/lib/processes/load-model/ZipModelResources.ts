import { LoadingManager } from 'three'
import { type JSZipObject } from 'jszip'

const archive_origin = 'https://rigsmith-archive.invalid/'
const image_types: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif'
}

/** Resolve model sidecars within the archive, including exporter paths that differ in case. */
export class ZipModelResources {
  private readonly files = new Map<string, JSZipObject>()
  private readonly by_filename = new Map<string, JSZipObject | null>()
  private readonly urls = new Map<string, string>()
  public readonly manager = new LoadingManager()

  constructor (files: JSZipObject[]) {
    for (const file of files) {
      if (file.dir) continue
      const path = this.resolve(file.name).toLowerCase()
      const basename = path.split('/').pop()!
      this.files.set(path, file)
      this.by_filename.set(basename, this.by_filename.has(basename) ? null : file)
    }
    this.manager.setURLModifier((url) => {
      // The FBX parser creates these for textures embedded in the model itself.
      if (url.startsWith('blob:') || url.startsWith('data:')) return url
      const image = this.file(url)
      return (image === undefined ? undefined : this.urls.get(image.name)) ?? 'data:,'
    })
  }

  public directory_url (path: string): string {
    const clean = this.resolve(path)
    return archive_origin + clean.slice(0, clean.lastIndexOf('/') + 1)
  }

  public file (reference: string, directory = archive_origin): JSZipObject | undefined {
    const path = this.resolve(reference.trim().replace(/^"|"$/g, ''), directory).toLowerCase()
    return this.files.get(path) ?? this.by_filename.get(path.split('/').pop()!) ?? undefined
  }

  public async prepare_images (): Promise<void> {
    const images = await Promise.all(Array.from(this.files.values()).flatMap((file) => {
      const extension = file.name.split('.').pop()?.toLowerCase() ?? ''
      if (!Object.prototype.hasOwnProperty.call(image_types, extension)) return []
      return [file.async('arraybuffer').then((bytes) => ({ file, bytes, type: image_types[extension] }))]
    }))
    for (const { file, bytes, type } of images) this.urls.set(file.name, URL.createObjectURL(new Blob([bytes], { type })))
  }

  /** Keep image URLs valid until synchronous parsing and every image request have finished. */
  public async parse<T> (parser: () => T): Promise<T> {
    try {
      await this.prepare_images()
      const done = new Promise<void>((resolve) => { this.manager.onLoad = resolve })
      this.manager.itemStart(archive_origin)
      try {
        return parser()
      } finally {
        this.manager.itemEnd(archive_origin)
        await done
      }
    } finally {
      this.urls.forEach((url) => URL.revokeObjectURL(url))
      this.urls.clear()
    }
  }

  private resolve (path: string, directory = archive_origin): string {
    const normalized = path.replace(/\\/g, '/')
    let pathname: string
    try {
      pathname = new URL(normalized, directory).pathname.slice(1)
    } catch { return normalized }
    try { return decodeURIComponent(pathname) } catch { return pathname }
  }
}
