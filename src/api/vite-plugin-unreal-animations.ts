import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { type IncomingMessage, type ServerResponse } from 'node:http'
import { type Plugin } from 'vite'
import { convert_unreal_animations } from './UnrealAnimationImport.ts'

const endpoint = '/api/local/animation-import'
const max_upload_bytes = 256 * 1024 * 1024
const package_files = /\.(uasset|uexp|ubulk|uptnl)$/i

function is_local_request (request: IncomingMessage): boolean {
  const { host, origin } = request.headers
  return host !== undefined && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host) &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '') &&
    (request.method === 'GET' || origin === `http://${host}` || origin === `https://${host}`)
}

function safe_parts (path: string): string[] {
  const parts = path.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[<>:"\\|?*]|[ .]$/.test(part) ||
    Array.from(part).some(character => character.charCodeAt(0) < 32) ||
    /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('The folder contains an invalid Unreal package path.')
  }
  return parts
}

/** Prefer the editor package's own /Game path so its skeleton references survive folder selection. */
function content_path (path: string, bytes: Uint8Array): string[] {
  const parts = safe_parts(path)
  const header = new TextDecoder().decode(bytes.subarray(0, 16_384))
  const name = basename(path, extname(path)).toLowerCase()
  for (const entry of header.matchAll(/\/Game\/([-\p{L}\p{N}_/]+)\0/gu)) {
    const own_path = entry[1]
    if (basename(own_path).toLowerCase() === name) return safe_parts(own_path + '.uasset')
  }
  const content = parts.findIndex(part => part.toLowerCase() === 'content')
  return content === -1 ? parts : parts.slice(content + 1)
}

async function stage_packages (request: IncomingMessage, source: string): Promise<void> {
  if (!request.headers['content-type']?.startsWith('multipart/form-data;')) throw new Error('Expected an Unreal asset folder upload.')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    bytes += chunk.length
    if (bytes > max_upload_bytes) throw new Error('The Unreal animation upload exceeds 256 MB. Select a smaller folder.')
    chunks.push(chunk)
  }
  const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': request.headers['content-type'] } }).formData()
  const packages = new Map<string, string>()
  const stored_paths = new Set<string>()
  for (const [path, file] of form.entries()) {
    if (typeof file === 'string' || !path.toLowerCase().endsWith('.uasset')) continue
    const data = new Uint8Array(await file.arrayBuffer())
    const parts = content_path(path, data)
    const staged = join(source, 'Content', ...parts)
    const key = staged.toLowerCase()
    if (stored_paths.has(key)) throw new Error(`Two Unreal packages resolve to the same path: ${parts.join('/')}`)
    stored_paths.add(key)
    packages.set(path.slice(0, -7).toLowerCase(), staged.slice(0, -7))
    await mkdir(dirname(staged), { recursive: true })
    await writeFile(staged, data, { flag: 'wx' })
  }
  for (const [path, file] of form.entries()) {
    if (typeof file === 'string' || !package_files.test(path) || path.toLowerCase().endsWith('.uasset')) continue
    const suffix = extname(path).toLowerCase()
    const package_path = packages.get(path.slice(0, -suffix.length).toLowerCase())
    if (package_path !== undefined) await writeFile(package_path + suffix, Buffer.from(await file.arrayBuffer()), { flag: 'wx' })
  }
  if (packages.size === 0) throw new Error('No Unreal animation packages were selected.')
}

export function unreal_animation_import_plugin (): Plugin {
  let converting = false
  function respond (response: ServerResponse, status: number, message: string): void {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    response.end(JSON.stringify({ message }))
  }

  async function handle (request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!is_local_request(request)) return respond(response, 403, 'Unreal animation conversion is available in the local RigSmith app.')
    if (request.method === 'GET') return respond(response, 200, 'Local converter available.')
    if (request.method !== 'POST') return respond(response, 405, 'Use POST to send Unreal animation packages.')
    if (converting) return respond(response, 409, 'An Unreal animation folder is already being converted.')
    if (Number(request.headers['content-length']) > max_upload_bytes) return respond(response, 413, 'The Unreal animation upload exceeds 256 MB. Select a smaller folder.')

    converting = true
    const controller = new AbortController()
    response.once('close', () => { if (!response.writableEnded) controller.abort() })
    let job: string | undefined
    try {
      job = await mkdtemp(join(tmpdir(), 'rigsmith-animation-import-'))
      const source = join(job, 'source')
      await stage_packages(request, source)
      const archive = await convert_unreal_animations(source, join(job, 'decoded'), controller.signal)
      if (controller.signal.aborted) return
      response.writeHead(200, { 'Content-Type': 'application/zip', 'Cache-Control': 'no-store' })
      response.end(archive)
    } catch (error) {
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      respond(response, 422, message.split('\n')[0])
    } finally {
      converting = false
      if (job !== undefined) await rm(job, { recursive: true, force: true, maxRetries: 3 }).catch(console.warn)
    }
  }

  const middleware = (request: IncomingMessage, response: ServerResponse, next: () => void): void => {
    if (request.url?.split('?')[0] !== endpoint) return next()
    void handle(request, response)
  }
  return {
    name: 'rigsmith-local-animation-import',
    configureServer (server) { server.middlewares.use(middleware) },
    configurePreviewServer (server) { server.middlewares.use(middleware) }
  }
}
