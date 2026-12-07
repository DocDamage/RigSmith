import {
  type AnimationClip,
  type Bone,
  type Group,
  type Object3D,
  Scene,
  type SkinnedMesh
} from 'three'
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import { FBXLoader } from '../../io/FBXLoader.ts'
import { SkeletonType } from '../../enums/SkeletonType.ts'
import { RigConfig } from '../../RigConfig.ts'
import { RetargetUtils } from '../../../retarget/RetargetUtils.ts'
import { UniversalClipRetargeter } from './UniversalClipRetargeter.ts'
import { AnimationUtility } from './AnimationUtility.ts'
import { SavedNativeAnimationsStore, type SavedNativeAnimationRecord } from './SavedNativeAnimationsStore.ts'
import {
  ExportContents,
  ExportFormat,
  FbxExportPreset,
  KeyframeReduction,
  fbx_export_axis_overrides
} from '../export-to-file/DownloadSettings.ts'
import { ExportHierarchyService } from '../export-to-file/ExportHierarchyService.ts'
import { ExportAnimationCleanupService } from '../export-to-file/ExportAnimationCleanupService.ts'
import { GlbSkinCleanupService } from '../export-to-file/GlbSkinCleanupService.ts'
import { FbxTextureCompatibilityService } from '../export-to-file/FbxTextureCompatibilityService.ts'
import CustomAnimationValidation from './CustomAnimationValidation.ts'

export interface ExtractedClipEntry {
  id: string
  name: string
  clip: AnimationClip
  duration: number
  track_count: number
  animated_bones: string[]
}

export interface LoadedAnimatedCharacter {
  file_name: string
  scene: Object3D
  bones: Bone[]
  skinned_meshes: SkinnedMesh[]
  clips: ExtractedClipEntry[]
}

export interface DirectExtractExportOptions {
  format: ExportFormat
  contents: ExportContents
  fps: number
  keyframe_reduction: KeyframeReduction
  fbx_preset: FbxExportPreset
  separate_files: boolean
  base_filename: string
}

/**
 * Loads animated 3D characters (GLB, GLTF, FBX, or ZIP with GLTF+BIN / DAE)
 * regardless of skeleton topology (humanoid or creature/custom), inspects their
 * embedded clips, retargets them onto any Mesh2Motion rig, or exports them
 * directly as standalone animation/character files.
 */
export class AnimationExtractionService {
  private static readonly gltf_loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)
  private static readonly fbx_loader = new FBXLoader()

  public static async load_animated_character (file: File): Promise<LoadedAnimatedCharacter> {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
    if (!['glb', 'gltf', 'fbx', 'zip'].includes(ext)) {
      throw new Error('Unsupported file format. Please choose a .GLB, .GLTF, .FBX, or .ZIP file.')
    }

    let scene: Object3D
    let raw_animations: AnimationClip[]

    if (ext === 'fbx') {
      const result = await this.load_fbx(file)
      scene = result.scene
      raw_animations = result.animations
    } else if (ext === 'zip') {
      const result = await this.load_zip(file)
      scene = result.scene
      raw_animations = result.animations
    } else {
      const result = await this.load_gltf_or_glb(file)
      scene = result.scene
      raw_animations = result.animations
    }

    if (raw_animations.length === 0) {
      throw new Error(`No animations were found inside "${file.name}".`)
    }

    scene.updateMatrixWorld(true)
    const bones = RetargetUtils.collect_bones(scene)
    const skinned_meshes: SkinnedMesh[] = []
    scene.traverse((obj) => {
      if (obj.type === 'SkinnedMesh') {
        skinned_meshes.push(obj as SkinnedMesh)
      }
    })

    const base_name = file.name.replace(/\.[^.]+$/, '')
    const clips: ExtractedClipEntry[] = raw_animations.map((clip, idx) => {
      const clean_name = (clip.name === '' || clip.name.toLowerCase() === 'mixamo.com')
        ? (raw_animations.length === 1 ? base_name : `${base_name}_${idx + 1}`)
        : clip.name
      const cloned = AnimationUtility.deep_clone_animation_clip(clip)
      cloned.name = clean_name

      const animated_bones = Array.from(CustomAnimationValidation.get_animation_bone_names([cloned]))
      return {
        id: `extracted-${idx}-${clean_name}`,
        name: clean_name,
        clip: cloned,
        duration: cloned.duration,
        track_count: cloned.tracks.length,
        animated_bones
      }
    })

    return {
      file_name: file.name,
      scene,
      bones,
      skinned_meshes,
      clips
    }
  }

  public static async load_target_rig_armature (
    skeleton_type: SkeletonType,
    static_root_path: string = '../'
  ): Promise<{ armature: Object3D, bones: Bone[] }> {
    const rig_file = RigConfig.rig_file_for(skeleton_type)
    if (rig_file === undefined) {
      throw new Error(`No rig template found for skeleton type "${skeleton_type}".`)
    }

    const gltf = await this.gltf_loader.loadAsync(`${static_root_path}${rig_file}`)
    gltf.scene.updateMatrixWorld(true)
    const bones = RetargetUtils.collect_bones(gltf.scene)
    return { armature: gltf.scene, bones }
  }

  public static async retarget_and_save_to_native_library (
    source_character: LoadedAnimatedCharacter,
    selected_entries: Array<{ entry: ExtractedClipEntry, custom_name: string, trim_start?: number, trim_end?: number, preview_frames?: string[] }>,
    target_skeleton_type: SkeletonType,
    bone_mapping: Map<string, string>,
    tags: string[],
    static_root_path: string = '../'
  ): Promise<{ records: SavedNativeAnimationRecord[], clips: AnimationClip[] }> {
    if (selected_entries.length === 0) {
      throw new Error('Select at least one animation clip to extract.')
    }
    if (bone_mapping.size === 0) {
      throw new Error('No bones are mapped between the uploaded character and the target rig.')
    }

    const { armature } = await this.load_target_rig_armature(target_skeleton_type, static_root_path)
    const tracking_bone = RigConfig.by_skeleton_type(target_skeleton_type)?.position_tracking_bone_name

    const saved_records: SavedNativeAnimationRecord[] = []
    const retargeted_clips: AnimationClip[] = []

    for (const { entry, custom_name, trim_start, trim_end, preview_frames } of selected_entries) {
      const clip_name = custom_name.trim() || entry.name
      const source_clip = (trim_start !== undefined && trim_end !== undefined)
        ? AnimationUtility.trim_clip(entry.clip, trim_start, trim_end)
        : entry.clip

      const retargeted = UniversalClipRetargeter.retarget(
        source_clip,
        source_character.scene,
        armature,
        {
          target_skeleton_type,
          bone_mapping,
          clip_name
        }
      )

      AnimationUtility.clean_track_data([retargeted], tracking_bone)
      const record = await SavedNativeAnimationsStore.save_animation(
        clip_name,
        target_skeleton_type,
        retargeted,
        tags,
        1.0,
        preview_frames
      )
      saved_records.push(record)
      retargeted_clips.push(retargeted)
    }

    return { records: saved_records, clips: retargeted_clips }
  }

  /**
   * Exports extracted animation clips directly from the uploaded character
   * (supports any skeleton topology, humanoid or creature/custom).
   */
  public static async export_extracted_clips_directly (
    source_character: LoadedAnimatedCharacter,
    selected_entries: Array<{ entry: ExtractedClipEntry, custom_name: string, trim_start?: number, trim_end?: number }>,
    options: DirectExtractExportOptions
  ): Promise<void> {
    if (selected_entries.length === 0) {
      throw new Error('Select at least one animation clip to export.')
    }

    const skeleton_only = options.contents === ExportContents.Skeleton
    const prepare_clip = (item: { entry: ExtractedClipEntry, custom_name: string, trim_start?: number, trim_end?: number }): AnimationClip => {
      const base = (item.trim_start !== undefined && item.trim_end !== undefined)
        ? AnimationUtility.trim_clip(item.entry.clip, item.trim_start, item.trim_end)
        : item.entry.clip
      return this.clone_named_clip(base, item.custom_name || item.entry.name)
    }

    const batches = options.separate_files
      ? selected_entries.map(item => ({
          filename: this.sanitize_filename(item.custom_name || item.entry.name),
          clips: [prepare_clip(item)]
        }))
      : [{
          filename: this.sanitize_filename(
            selected_entries.length === 1
              ? (selected_entries[0].custom_name || selected_entries[0].entry.name)
              : `${options.base_filename}_animations`
          ),
          clips: selected_entries.map(prepare_clip)
        }]

    for (const batch of batches) {
      await this.export_clip_batch(source_character, batch.clips, batch.filename, options, skeleton_only)
    }
  }

  private static async export_clip_batch (
    source_character: LoadedAnimatedCharacter,
    clips: AnimationClip[],
    filename: string,
    options: DirectExtractExportOptions,
    skeleton_only: boolean
  ): Promise<void> {
    const objects_to_export = this.collect_source_export_objects(source_character, skeleton_only)
    if (objects_to_export.length === 0) {
      throw new Error('No exportable skeleton or mesh objects found in this character.')
    }

    ExportAnimationCleanupService.clean_clips_for_export(clips, objects_to_export, {
      fps: options.fps,
      keyframe_reduction: options.keyframe_reduction
    })

    const export_scene = new Scene()
    const original_parents = new Map<Object3D, Object3D | null>()
    objects_to_export.forEach((obj) => {
      original_parents.set(obj, obj.parent)
      export_scene.add(obj)
    })

    try {
      if (options.format === ExportFormat.FBX) {
        await this.export_fbx_scene(export_scene, clips, filename, options.fbx_preset)
      } else {
        await this.export_glb_scene(export_scene, clips, filename)
      }
    } finally {
      objects_to_export.forEach((obj) => {
        const parent = original_parents.get(obj)
        if (parent != null) {
          parent.add(obj)
        } else {
          export_scene.remove(obj)
        }
      })
    }
  }

  private static collect_source_export_objects (
    source_character: LoadedAnimatedCharacter,
    skeleton_only: boolean
  ): Object3D[] {
    if (source_character.skinned_meshes.length > 0) {
      return ExportHierarchyService.collect_objects_to_export(source_character.skinned_meshes, skeleton_only)
    }

    if (skeleton_only && source_character.bones.length > 0) {
      const bone_set = new Set<Object3D>(source_character.bones)
      return source_character.bones.filter(b => b.parent === null || !bone_set.has(b.parent))
    }

    return [...source_character.scene.children]
  }

  private static async export_glb_scene (
    scene: Scene,
    clips: AnimationClip[],
    filename: string
  ): Promise<void> {
    const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js')
    const exporter = new GLTFExporter()
    const result = await new Promise<ArrayBuffer>((resolve, reject) => {
      exporter.parse(
        scene,
        (output) => {
          if (output instanceof ArrayBuffer) {
            resolve(GlbSkinCleanupService.remove_skin_skeleton_properties(output))
          } else {
            reject(new Error('GLB export did not produce binary data.'))
          }
        },
        (error) => { reject(error instanceof Error ? error : new Error(String(error))) },
        { binary: true, onlyVisible: false, embedImages: true, animations: clips }
      )
    })

    this.trigger_download(new Blob([result], { type: 'application/octet-stream' }), `${filename}.glb`)
  }

  private static async export_fbx_scene (
    scene: Scene,
    clips: AnimationClip[],
    filename: string,
    preset: FbxExportPreset
  ): Promise<void> {
    const { FBXExporter } = await import('@comfyorg/fbx-exporter-three')
    const fbx_exporter = new FBXExporter()
    scene.animations = clips
    const texture_session = new FbxTextureCompatibilityService(scene)

    try {
      const bytes = await fbx_exporter.parseAsync(scene, {
        preset,
        ...fbx_export_axis_overrides(preset),
        includeAnimations: true,
        animations: clips,
        onlyVisible: false,
        embedTextures: true
      })
      const buffer_copy = new Uint8Array(bytes).buffer
      this.trigger_download(new Blob([buffer_copy], { type: 'application/octet-stream' }), `${filename}.fbx`)
    } finally {
      texture_session.restore()
      scene.animations = []
    }
  }

  private static trigger_download (blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
  }

  private static clone_named_clip (clip: AnimationClip, name: string): AnimationClip {
    const cloned = AnimationUtility.deep_clone_animation_clip(clip)
    cloned.name = (name.trim() || clip.name).replace(/\s+/g, '_')
    return cloned
  }

  private static sanitize_filename (name: string): string {
    return (name.trim() || 'extracted_animation').replace(/[^a-zA-Z0-9._-]+/g, '_')
  }

  private static async load_gltf_or_glb (file: File): Promise<{ scene: Object3D, animations: AnimationClip[] }> {
    const url = URL.createObjectURL(file)
    try {
      const gltf: GLTF = await this.gltf_loader.loadAsync(url)
      return { scene: gltf.scene, animations: gltf.animations ?? [] }
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  private static async load_fbx (file: File): Promise<{ scene: Object3D, animations: AnimationClip[] }> {
    const url = URL.createObjectURL(file)
    try {
      const fbx: Group = await new Promise((resolve, reject) => {
        this.fbx_loader.load(url, resolve, undefined, reject)
      })
      return { scene: fbx, animations: fbx.animations ?? [] }
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  private static async load_zip (file: File): Promise<{ scene: Object3D, animations: AnimationClip[] }> {
    const { default: JSZip } = await import('jszip')
    const buffer = await file.arrayBuffer()
    const zip = await JSZip.loadAsync(buffer)
    const names = Object.keys(zip.files)

    const gltf_name = names.find(n => /\.gltf$/i.test(n))
    const dae_name = names.find(n => /\.dae$/i.test(n))

    const file_map: Record<string, Uint8Array> = {}
    for (const rel of names) {
      const entry = zip.files[rel]
      if (!entry.dir) {
        const bytes = await entry.async('uint8array')
        file_map[rel] = bytes
        const base = rel.split('/').pop()
        if (base !== undefined) {
          file_map[base] = bytes
        }
      }
    }

    const blob_urls: string[] = []
    const url_modifier = (requested: string): string => {
      const clean = decodeURIComponent(requested.split('/').pop() ?? requested)
      const bytes = file_map[requested] ?? file_map[clean]
      if (bytes !== undefined) {
        const copy = new Uint8Array(bytes).buffer
        const url = URL.createObjectURL(new Blob([copy]))
        blob_urls.push(url)
        return url
      }
      return requested
    }

    try {
      if (gltf_name !== undefined) {
        const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)
        loader.manager.setURLModifier(url_modifier)
        const text = await zip.files[gltf_name].async('text')
        const gltf_url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
        blob_urls.push(gltf_url)
        const gltf = await loader.loadAsync(gltf_url)
        return { scene: gltf.scene, animations: gltf.animations ?? [] }
      }

      if (dae_name !== undefined) {
        const { ColladaLoader } = await import('three/examples/jsm/loaders/ColladaLoader.js')
        const loader = new ColladaLoader()
        loader.manager.setURLModifier(url_modifier)
        const text = await zip.files[dae_name].async('text')
        const dae_url = URL.createObjectURL(new Blob([text], { type: 'text/xml' }))
        blob_urls.push(dae_url)
        const collada = await loader.loadAsync(dae_url)
        if (collada === null) {
          throw new Error('Failed to parse DAE file inside ZIP archive.')
        }
        const collada_anims = (collada as unknown as { animations?: AnimationClip[] }).animations ?? collada.scene.animations ?? []
        return { scene: collada.scene, animations: collada_anims }
      }

      throw new Error('No .GLTF or .DAE file found inside the ZIP archive.')
    } finally {
      blob_urls.forEach(u => { URL.revokeObjectURL(u) })
    }
  }
}
