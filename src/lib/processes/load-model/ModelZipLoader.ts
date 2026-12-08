import JSZip from 'jszip'
import { type Group, MeshPhongMaterial } from 'three'
import { type MTLLoader as MaterialLoader } from 'three/examples/jsm/loaders/MTLLoader.js'
import { FBXLoader } from '../../io/FBXLoader.ts'

import { CustomGLTFLoader } from './CustomGLTFLoader'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js'
import { CustomDAELoader } from './CustomDAELoader'
import { type ModelFormat } from './interfaces/ModelFormat'
import { type ZipModelInfo } from './interfaces/ZipModelInfo'
import { ZipModelResources } from './ZipModelResources.ts'

export class ModelZipLoader {
  /**
   * Unzips and analyzes a ZIP file buffer, returning model file info and format.
   * @param buffer - ZIP file as ArrayBuffer
   * @returns ZipModelInfo or throws error if not found
   */
  public async analyzeZip (buffer: ArrayBuffer): Promise<ZipModelInfo> {
    const zip = await JSZip.loadAsync(buffer)
    return await this.analyze_archive(zip)
  }

  private async analyze_archive (zip: JSZip): Promise<ZipModelInfo> {
    const file_names = Object.values(zip.files).filter((entry) => !entry.dir).map((entry) => entry.name)
    const model_file = this.findModelFile(file_names)
    if (model_file == null || model_file === '') {
      throw new Error('The ZIP must contain a glTF, Collada, FBX, or OBJ model.')
    }
    const format = this.detectFormat(model_file)
    const file_data = await zip.files[model_file].async('arraybuffer')
    return { format, fileName: model_file, fileData: file_data }
  }

  /**
   * Loads a model from a ZIP buffer using the appropriate loader and returns the loaded object.
   * @param buffer - ZIP file as ArrayBuffer
   * @returns Promise<Object3D> - The loaded model object
   */
  public async loadModelFromZip (buffer: ArrayBuffer): Promise<Group> {
    const zip = await JSZip.loadAsync(buffer)
    const info = await this.analyze_archive(zip)
    switch (info.format) {
      case 'gltf': {
        const gltf_loader_instance = new GLTFLoader()
        const custom_gltf_loader = new CustomGLTFLoader(gltf_loader_instance)
        // Wrap callback in a Promise to return the loaded scene
        return await new Promise((resolve, reject) => {
          custom_gltf_loader.load_from_zip(
            buffer,
            (scene) => { resolve(scene) },
            (err) => { reject(err) }
          )
        })
      }
      case 'obj':
        return await this.load_obj(zip, info)
      case 'fbx': {
        const resources = new ZipModelResources(Object.values(zip.files))
        const loader = new FBXLoader(resources.manager)
        return await resources.parse(() => loader.parse(info.fileData, resources.directory_url(info.fileName)))
      }
      case 'dae': {
        console.log('Using DAE loader since DAE file detected in ZIP')
        // use custom dae loader
        const collada_loader_instance = new CustomDAELoader(new ColladaLoader())
        return await new Promise((resolve, reject) => {
          collada_loader_instance.load_from_zip(
            buffer,
            (scene) => { resolve(scene) },
            (err) => { reject(err) }
          )
        })
      }
      default:
        throw new Error('Unsupported model format')
    }
  }

  private async load_obj (zip: JSZip, info: ZipModelInfo): Promise<Group> {
    const [{ OBJLoader }, { MTLLoader }] = await Promise.all([
      import('three/examples/jsm/loaders/OBJLoader.js'),
      import('three/examples/jsm/loaders/MTLLoader.js')
    ])
    const obj = new TextDecoder().decode(info.fileData)
    const resources = new ZipModelResources(Object.values(zip.files))
    const materials = new Map<string, MaterialLoader.MaterialCreator>()
    const directory = resources.directory_url(info.fileName)
    const references = Array.from(obj.matchAll(/^\s*mtllib[ \t]+(.+)$/gm), (match) => match[1].trim())
    for (const reference of references) {
      const single = resources.file(reference, directory)
      const libraries = single === undefined
        ? reference.split(/\s+/).flatMap((name) => resources.file(name, directory) ?? [])
        : [single]
      for (const library of libraries) {
        const creator = new MTLLoader(resources.manager).parse(await library.async('text'), resources.directory_url(library.name))
        for (const name of Object.keys(creator.materialsInfo)) materials.set(name, creator)
      }
    }

    const loader = new OBJLoader(resources.manager)
    if (materials.size === 0) return loader.parse(obj)
    const creator = new MTLLoader(resources.manager).parse('', '')
    creator.create = (name) => materials.get(name)?.create(name) ?? new MeshPhongMaterial({ name })
    loader.setMaterials(creator)
    return await resources.parse(() => loader.parse(obj))
  }

  private findModelFile (file_names: string[]): string | null {
    // Preserve the existing glTF and Collada priority, then prefer FBX over a mesh-only OBJ.
    const priorities = [/\.gltf$/i, /\.dae$/i, /\.fbx$/i, /\.obj$/i]
    for (const regex of priorities) {
      const found = file_names.find(name => regex.test(name))
      if (found != null && found !== '') return found
    }
    return null
  }

  private detectFormat (file_name: string): ModelFormat {
    if (/\.gltf$/i.test(file_name)) return 'gltf'
    if (/\.dae$/i.test(file_name)) return 'dae'
    if (/\.obj$/i.test(file_name)) return 'obj'
    if (/\.fbx$/i.test(file_name)) return 'fbx'
    return 'unknown'
  }
}
