import { type AnimationClip, type SkinnedMesh } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { type MotionProject } from '../project/ProjectSchema.ts'
import { matching_animation_assets, resolve_rig_owner } from '../project/ProjectRigReferences.ts'
import { type ArchivedCharacter } from './WorkbenchSession.ts'

export async function load_project_characters (project: MotionProject, assets: Map<string, Uint8Array>): Promise<ArchivedCharacter[]> {
  const loader = new GLTFLoader()
  const characters: ArchivedCharacter[] = []
  const read_glb = async (path: string) => {
    const bytes = assets.get(path)
    if (bytes === undefined) throw new Error(`Project asset "${path}" is missing.`)
    return await loader.parseAsync(new Uint8Array(bytes).buffer, '')
  }
  for (const asset of project.assets) {
    if (asset.kind !== 'character' || asset.format !== 'glb') continue
    const gltf = await read_glb(asset.path)
    const rigId = resolve_rig_owner(project, asset.rigId)
    const meshes: SkinnedMesh[] = []
    gltf.scene.traverse((object) => {
      const mesh = object as SkinnedMesh
      if (mesh.isSkinnedMesh) {
        if (rigId !== undefined) mesh.userData.m2mRigId = rigId
        meshes.push(mesh)
      }
    })
    if (meshes.length === 0) throw new Error(`Character asset "${asset.path}" has no skinned meshes.`)
    const clips = new Map<string, AnimationClip>()
    const add_clips = (source: typeof asset, animations: AnimationClip[]): void => {
      const metadata = project.clips.filter((entry) =>
        (entry.assetId !== undefined ? entry.assetId === source.assetId :
          entry.assetPath !== undefined ? entry.assetPath === source.path : source.clipIds?.includes(entry.clipId) === true) &&
        (entry.rigId === undefined || entry.rigId === rigId))
      for (const [index, clip] of animations.entries()) {
        const clipId = source.clipIds?.[index]
        const entry = metadata.find((entry) => entry.clipId === clipId && entry.name === clip.name) ??
          metadata.find((entry) => entry.name === clip.name && !clips.has(entry.clipId))
        if (entry === undefined && source.kind === 'animation' && source.clipIds !== undefined) continue
        const id = entry?.clipId ?? clip.name
        if (!clips.has(id)) clips.set(id, clip)
      }
    }
    add_clips(asset, gltf.animations)
    if (rigId !== undefined) {
      for (const extra of matching_animation_assets(project, rigId, asset)) {
        if (extra.format === 'glb') add_clips(extra, (await read_glb(extra.path)).animations)
      }
    }
    characters.push({ root: gltf.scene, meshes, clips })
  }
  return characters
}
