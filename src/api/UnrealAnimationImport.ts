import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, basename } from 'node:path'
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Document, NodeIO, type vec3, type vec4 } from '@gltf-transform/core'
import { dedup, resample } from '@gltf-transform/functions'
import JSZip from 'jszip'

const execute = promisify(execFile)
const require = createRequire(import.meta.url)
const decoder_options = { windowsHide: true, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 }

interface PsaFile {
  bones: Array<{ name: string, parentIndex: number, translation: vec3, rotation: vec4 }>
  sequences: Array<{ name: string, package?: string, skeleton?: string }>
}

interface ClipOrigin {
  name: string
  package?: string
  skeleton?: string
}

interface Decoder {
  ensureModernConverter: (environment: NodeJS.ProcessEnv) => Promise<{ path: string }>
  modernSdkExecutable: (environment: NodeJS.ProcessEnv) => Promise<string>
}

interface PsaCodec {
  parsePsa: (data: Buffer) => PsaFile
  attachPsaAnimations: (doc: Document, clips: PsaFile[], options: { skeleton?: string }) => { attached: string[], clips: ClipOrigin[] }
}

async function get_decoder (): Promise<string> {
  const provision_url = pathToFileURL(join(dirname(require.resolve('threenative-asset-mcp')), 'unreal', 'provision.js'))
  const tools = await import(/* @vite-ignore */ provision_url.href) as Decoder
  const cache = join(process.env.LOCALAPPDATA ?? join(homedir(), '.cache'), 'RigSmith', 'unreal-decoder')
  const environment = { ...process.env, THREENATIVE_TOOLCHAIN_DIR: cache }
  try {
    return (await tools.ensureModernConverter(environment)).path
  } catch (error) {
    // Retry the published source with an explicit NuGet config if Windows machine-wide config failed.
    const project = join(cache, 'modern', 'source', 'ThreeNativeConverter', 'ThreeNativeConverter.csproj')
    if (process.platform !== 'win32' || process.env.THREENATIVE_TOOLCHAIN_AUTOINSTALL === '0' ||
        !await access(project).then(() => true, () => false)) throw error
    const config = join(cache, 'nuget.config')
    await writeFile(config, '<configuration><packageSources><clear/><add key="nuget.org" value="https://api.nuget.org/v3/index.json"/></packageSources></configuration>')
    const sdk = await tools.modernSdkExecutable(environment)
    const runtime = process.arch === 'arm64' ? 'win-arm64' : 'win-x64'
    await execute(sdk, ['publish', project, '-c', 'Release', '-r', runtime, '--self-contained', 'true',
      `-p:RestoreConfigFile=${config}`, '-o', join(cache, 'modern', 'bin'), '-v', 'quiet'],
    { ...decoder_options, timeout: 600_000 })
    return (await tools.ensureModernConverter({ ...environment, THREENATIVE_TOOLCHAIN_AUTOINSTALL: '0' })).path
  }
}

/** The glTF skin declares animation joints. The source mannequin mesh is unnecessary for retargeting. */
function create_source_rig (reference: PsaFile): Document {
  const doc = new Document()
  doc.createBuffer()
  const scene = doc.createScene()
  const skin = doc.createSkin()
  const nodes = reference.bones.map(bone => doc.createNode(bone.name)
    .setTranslation(bone.translation)
    // ActorX reference quaternions use the opposite scalar sign from the animated glTF tracks.
    .setRotation([bone.rotation[0], bone.rotation[1], bone.rotation[2], -bone.rotation[3]]))
  nodes.forEach((node, index) => {
    const parent = reference.bones[index].parentIndex
    if (parent === index || parent === -1) scene.addChild(node)
    else if (parent >= 0 && parent < index) nodes[parent].addChild(node)
    else throw new Error('The source skeleton has an invalid bone hierarchy.')
    skin.addJoint(node)
  })
  return doc
}

export async function convert_unreal_animations (source: string, output: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const executable = await get_decoder()
  await mkdir(output, { recursive: true })
  await execute(executable, [source, '--export-dir', output, '--animations'], { ...decoder_options, signal })

  const psa_url = pathToFileURL(join(dirname(require.resolve('threenative-asset-mcp')), 'unreal', 'psa.js'))
  const { parsePsa, attachPsaAnimations } = await import(/* @vite-ignore */ psa_url.href) as PsaCodec
  const files = await readdir(output, { recursive: true, withFileTypes: true })
  const groups = new Map<string, PsaFile[]>()
  const warnings: string[] = []
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.psa')) continue
    const path = join(file.parentPath, file.name)
    const source_name = basename(file.name, '.psa')
    try {
      const clip = parsePsa(await readFile(path))
      const info = JSON.parse(await readFile(path.slice(0, -4) + '.clip.json', 'utf8')) as ClipOrigin
      clip.sequences = clip.sequences.map(sequence => ({ ...sequence, package: info.package, skeleton: info.skeleton }))
      const key = JSON.stringify([info.skeleton, clip.bones])
      const group = groups.get(key) ?? []
      group.push(clip)
      groups.set(key, group)
    } catch (error) {
      warnings.push(`${source_name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (groups.size === 0) {
    throw new Error('No Unreal animation tracks were decoded. Select a content folder containing the animations and their referenced skeletons.')
  }

  const zip = new JSZip()
  const manifest = []
  const io = new NodeIO()
  for (const clips of groups.values()) {
    signal.throwIfAborted()
    const doc = create_source_rig(clips[0])
    const result = attachPsaAnimations(doc, clips, { skeleton: clips[0].sequences[0]?.skeleton })
    if (result.attached.length === 0) continue
    await doc.transform(resample(), dedup())
    const name: string = `animation-set-${manifest.length + 1}.glb`
    zip.file(name, await io.writeBinary(doc))
    manifest.push({ file: name, clips: result.clips })
  }
  if (manifest.length === 0) throw new Error('No decoded animation matched its source skeleton.')
  zip.file('animations.json', JSON.stringify({ sets: manifest, warnings }))
  return zip.generateAsync({ type: 'uint8array' }) as Promise<Uint8Array<ArrayBuffer>>
}
