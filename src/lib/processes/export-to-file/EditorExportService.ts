import { type AnimationClip, type Scene, type SkinnedMesh } from 'three'
import { RetargetUtils } from '../../../retarget/RetargetUtils.ts'
import { type RiggedCharacterHandoff, RiggedCharacterStore } from '../../RiggedCharacterStore.ts'
import { type DownloadSettings, ExportFormat } from './DownloadSettings.ts'
import { ExportAnimationCleanupService } from './ExportAnimationCleanupService.ts'
import { ExportHierarchyService } from './ExportHierarchyService.ts'
import { GlbSkinCleanupService } from './GlbSkinCleanupService.ts'
import { type StepExportToFile } from './StepExportToFile.ts'

export class EditorExportService {
  constructor (
    private readonly settings: DownloadSettings,
    private readonly file_export: StepExportToFile
  ) {}

  public async export_baked_clip (clip: AnimationClip, format: 'fbx' | 'glb', name: string, meshes: SkinnedMesh[]): Promise<void> {
    if (meshes.length === 0) throw new Error('No active skinned meshes to export.')
    const { scene, clips } = this.prepare_character(meshes, [clip])
    await this.file_export.export_scene(scene, clips, name,
      format === 'fbx' ? ExportFormat.FBX : ExportFormat.GLB, this.settings.fbx_export_preset())
  }

  public async build_character_glb_bytes (
    animations: AnimationClip[], meshes: SkinnedMesh[], preserveKeys = false
  ): Promise<Uint8Array | null> {
    if (meshes.length === 0) return null
    const { scene, clips } = this.prepare_character(meshes, animations, preserveKeys)
    return new Uint8Array(await this.serialize_glb(scene, clips))
  }

  public async save_studio_handoff (
    meshes: SkinnedMesh[],
    character: Omit<RiggedCharacterHandoff, 'created_at' | 'glb_buffer'>
  ): Promise<void> {
    // The preview mixer keeps running while the exporter loads and serializes the GLB.
    const scene = ExportHierarchyService.clone_character_scene(meshes)
    RetargetUtils.reset_skinned_mesh_to_rest_pose(scene)
    const glb_buffer = await this.serialize_glb(scene)
    await RiggedCharacterStore.save_handoff_and_library({ ...character, glb_buffer })
  }

  private prepare_character (
    meshes: SkinnedMesh[], animations: AnimationClip[], preserveKeys = false
  ): { scene: Scene, clips: AnimationClip[] } {
    const scene = ExportHierarchyService.clone_character_scene(meshes)
    const clips = animations.map((clip) => clip.clone())
    ExportAnimationCleanupService.clean_clips_for_export(clips, scene.children, preserveKeys ? undefined : {
      fps: this.settings.export_fps(),
      keyframe_reduction: this.settings.keyframe_reduction()
    })
    return { scene, clips }
  }

  private async serialize_glb (scene: Scene, animations: AnimationClip[] = []): Promise<ArrayBuffer> {
    const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js')
    const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      new GLTFExporter().parse(scene, (result) => {
        if (result instanceof ArrayBuffer) resolve(result)
        else reject(new Error('Expected binary GLB ArrayBuffer'))
      }, (error) => { reject(error instanceof Error ? error : new Error(String(error))) }, {
        binary: true, onlyVisible: false, embedImages: true, animations
      })
    })
    return GlbSkinCleanupService.remove_skin_skeleton_properties(buffer)
  }
}
