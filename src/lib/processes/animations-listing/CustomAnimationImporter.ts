import { ModalDialog } from '../../ModalDialog.ts'
import { type AnimationClip, type SkinnedMesh } from 'three'
import { type AnimationLoader } from './AnimationLoader.ts'
import { type LoadedAnimationSource } from './interfaces/LoadedAnimationSource'
import CustomAnimationValidation from './CustomAnimationValidation.ts'
import { IncompatibleSkeletonError } from './AnimationImportErrors.ts'
import { ImportedAnimationRetargeter } from './ImportedAnimationRetargeter.ts'
import { type AnimationClipMetadata, type TransformedAnimationClipPair } from './interfaces/TransformedAnimationClipPair.ts'
import { SkeletonType } from '../../enums/SkeletonType.ts'
import { type AnimationImportContext } from './interfaces/AnimationImportContext'
import { SavedNativeAnimationsStore } from './SavedNativeAnimationsStore.ts'

/**
 * Imports custom animations from GLB and FBX files.
 * This is only the import logic: it doesn't touch the DOM. Whatever page owns the import
 * button wires it up (see ImportAnimationsButton) and hands the chosen files to import_files().
 *
 * Animations authored on the Mesh2Motion rig are used as they are. Animations authored on
 * another humanoid rig (Mixamo, etc) are retargeted onto the human skeleton.
 */
export class CustomAnimationImporter extends EventTarget {
  private readonly animation_loader: AnimationLoader
  private skinned_meshes_to_animate: SkinnedMesh[] = []
  private skeleton_scale: number = 1.0
  private skeleton_type: SkeletonType = SkeletonType.None
  private import_context_provider: (() => AnimationImportContext) | null = null
  private extractor_fallback_handler: ((file: File) => void) | null = null

  constructor (animation_loader: AnimationLoader) {
    super()
    this.animation_loader = animation_loader
  }

  public set_extractor_fallback_handler (handler: (file: File) => void): void {
    this.extractor_fallback_handler = handler
  }

  public set_import_context (context: AnimationImportContext): void {
    this.skinned_meshes_to_animate = context.skinned_meshes_to_animate
    this.skeleton_scale = context.skeleton_scale
    this.skeleton_type = context.skeleton_type
  }

  public set_import_context_provider (provider: () => AnimationImportContext): void {
    this.import_context_provider = provider
  }

  /**
   * Imports each file in turn. Results are shown in dialogs, and every successful file
   * dispatches an 'import-success' event with its clips.
   */
  public async import_files (files: File[]): Promise<void> {
    this.sync_import_context_from_provider()

    for (const file of files) {
      const file_name = file.name.toLowerCase()
      if ((file_name.endsWith('.zip') || file_name.endsWith('.gltf')) && this.extractor_fallback_handler !== null) {
        this.extractor_fallback_handler(file)
        continue
      }
      if (!file_name.endsWith('.glb') && !file_name.endsWith('.fbx')) {
        new ModalDialog('Unsupported file type. Please select a GLB, GLTF, FBX, or ZIP file.', 'Error').show()
        continue
      }
      await this.import_animation_file(file)
    }
  }

  private sync_import_context_from_provider (): void {
    if (this.import_context_provider === null) {
      return
    }

    this.set_import_context(this.import_context_provider())
  }

  private async import_animation_file (file: File): Promise<{ success: boolean, clipCount: number }> {
    // tell the animation data these are custom animations to help differentiate for custom video previews
    // tags are unused right now, but I want to eventually use them to help filtering
    const metadata_override: Partial<AnimationClipMetadata> = {
      source_type: 'custom-import',
      tags: []
    }

    try {
      const source: LoadedAnimationSource = await this.animation_loader.load_animation_source_file(file)

      let new_animation_clips: TransformedAnimationClipPair[]
      let success_note: string = ''
      let used_retargeter = false

      try {
        new_animation_clips = this.process_mesh2motion_animations(source, metadata_override)
      } catch (error) {
        // not authored on our rig. See if it is a rig we can retarget from
        if (!(error instanceof IncompatibleSkeletonError) || !this.can_retarget()) {
          throw error
        }

        const retargeter = ImportedAnimationRetargeter.create(source.scene, this.skinned_meshes_to_animate[0])
        new_animation_clips = this.process_retargeted_animations(source, retargeter, file.name, metadata_override)
        success_note = ` (retargeted from a ${retargeter.mapping_type} rig)`
        used_retargeter = true
      }

      const confirmed_clips = await this.prompt_save_native_animation(
        new_animation_clips,
        file.name,
        success_note,
        used_retargeter
      )
      if (confirmed_clips === null) {
        return { success: false, clipCount: 0 }
      }

      this.dispatchEvent(new CustomEvent<TransformedAnimationClipPair[]>('import-success', {
        detail: confirmed_clips
      }))

      return { success: true, clipCount: confirmed_clips.length }
    } catch (error) {
      if (error instanceof IncompatibleSkeletonError && this.extractor_fallback_handler !== null) {
        this.extractor_fallback_handler(file)
        return { success: false, clipCount: 0 }
      }
      return CustomAnimationValidation.handle_import_error(error)
    }
  }

  /**
   * Animations authored on the Mesh2Motion rig play as they are
   * @throws {IncompatibleSkeletonError} If the bones don't match our skeleton
   */
  private process_mesh2motion_animations (
    source: LoadedAnimationSource,
    metadata_override: Partial<AnimationClipMetadata>
  ): TransformedAnimationClipPair[] {
    const clip_pairs = this.animation_loader.process_loaded_animations(
      source.animations,
      this.skeleton_scale,
      metadata_override
    )

    // Validate custom animations against our target skeleton
    const clips_to_validate: AnimationClip[] = clip_pairs.map((clip_pair) => clip_pair.display_animation_clip)
    CustomAnimationValidation.validate_animation_bones_match(clips_to_validate, this.skinned_meshes_to_animate)

    return clip_pairs
  }

  /**
   * Animations from other rigs get baked onto our skeleton first
   * @throws {IncompatibleSkeletonError} If the file's rig can't be mapped onto ours
   */
  private process_retargeted_animations (
    source: LoadedAnimationSource,
    retargeter: ImportedAnimationRetargeter,
    file_name: string,
    metadata_override: Partial<AnimationClipMetadata>
  ): TransformedAnimationClipPair[] {
    // Mixamo names every clip "mixamo.com", so a single clip is better off named after its file
    const file_base_name: string = file_name.replace(/\.[^.]+$/, '')
    const retargeted_clips: AnimationClip[] = source.animations.map((clip) =>
      retargeter.retarget(clip, source.animations.length === 1 ? file_base_name : clip.name))

    // baked against the final skeleton, which already has the skeleton scale in it
    return this.animation_loader.process_loaded_animations(retargeted_clips, 1.0, metadata_override)
  }

  /**
   * Retargeting maps onto human chains (arms, legs, spine), so it only works for the human skeleton
   */
  private can_retarget (): boolean {
    return this.skeleton_type === SkeletonType.Human && this.skinned_meshes_to_animate.length > 0
  }

  /**
   * Lets the user name/tag imported animation(s) and save them permanently
   * into the app's native animation library (IndexedDB).
   */
  private async prompt_save_native_animation (
    clips: TransformedAnimationClipPair[],
    file_name: string,
    success_note: string,
    was_retargeted: boolean
  ): Promise<TransformedAnimationClipPair[] | null> {
    if (typeof document === 'undefined' || clips.length === 0) {
      return clips
    }

    const default_single_name = clips[0].display_animation_clip.name || file_name.replace(/\.[^.]+$/, '')
    const can_persist = this.skeleton_type !== SkeletonType.None && typeof indexedDB !== 'undefined'

    return await new Promise<TransformedAnimationClipPair[] | null>((resolve) => {
      let settled = false
      const finish = (result: TransformedAnimationClipPair[] | null): void => {
        if (settled) return
        settled = true
        resolve(result)
      }

      const names_section = clips.length === 1
        ? `
          <div class="mx-save-anim-field">
            <label for="mx-import-anim-name">Animation Name</label>
            <input id="mx-import-anim-name" type="text" value="${this.escape_attr(default_single_name)}" />
          </div>
        `
        : `
          <div class="mx-save-anim-field">
            <label>Imported Clips (${clips.length})</label>
            <div class="mx-save-anim-list">
              ${clips.map((pair, idx) => `
                <input class="mx-import-multi-name" data-clip-idx="${idx}" type="text" value="${this.escape_attr(pair.display_animation_clip.name)}" />
              `).join('')}
            </div>
          </div>
        `

      const html = `
        <div class="mx-save-anim-dialog">
          <p class="mx-save-anim-summary">
            Loaded ${clips.length} animation${clips.length === 1 ? '' : 's'} from <strong>${this.escape_html(file_name)}</strong>${this.escape_html(success_note)}.
          </p>
          ${names_section}
          <div class="mx-save-anim-field">
            <label for="mx-import-anim-tags">Tags (comma-separated)</label>
            <input id="mx-import-anim-tags" type="text" value="custom" placeholder="custom, combat, locomotion" />
          </div>
          ${can_persist
            ? `<label class="styled-checkbox mx-save-anim-persist">
                <input id="mx-import-anim-persist" type="checkbox" checked />
                <span>Save permanently in app as native animation${clips.length === 1 ? '' : 's'}</span>
              </label>`
            : ''
          }
          <div class="mx-save-anim-actions">
            <button type="button" id="mx-import-anim-cancel" class="secondary-button">Cancel</button>
            <button type="button" id="mx-import-anim-confirm" class="mx-btn-primary-inline">Add to Library</button>
          </div>
        </div>
      `

      const dialog = new ModalDialog('Add Animation', html, {
        customClass: 'mx-import-save-dialog',
        onClose: () => { finish(null) }
      })
      dialog.show()

      const body = dialog.get_body_element()
      const confirm_btn = body?.querySelector<HTMLButtonElement>('#mx-import-anim-confirm')
      const cancel_btn = body?.querySelector<HTMLButtonElement>('#mx-import-anim-cancel')

      cancel_btn?.addEventListener('click', () => {
        dialog.remove()
        finish(null)
      })

      confirm_btn?.addEventListener('click', () => {
        void (async () => {
          const tags_raw = body?.querySelector<HTMLInputElement>('#mx-import-anim-tags')?.value ?? 'custom'
          const parsed_tags = tags_raw
            .split(',')
            .map(t => t.trim())
            .filter(t => t.length > 0)
          const persist_checked = body?.querySelector<HTMLInputElement>('#mx-import-anim-persist')?.checked ?? false

          const scale_to_unbake = was_retargeted ? 1.0 : this.skeleton_scale

          for (let i = 0; i < clips.length; i++) {
            const pair = clips[i]
            const custom_name = clips.length === 1
              ? (body?.querySelector<HTMLInputElement>('#mx-import-anim-name')?.value.trim() || default_single_name)
              : (body?.querySelector<HTMLInputElement>(`.mx-import-multi-name[data-clip-idx="${i}"]`)?.value.trim() || pair.display_animation_clip.name)

            pair.original_animation_clip.name = custom_name
            pair.display_animation_clip.name = custom_name
            pair.metadata.tags = parsed_tags.length > 0 ? parsed_tags : ['custom']

            if (persist_checked && can_persist) {
              try {
                const saved = await SavedNativeAnimationsStore.save_animation(
                  custom_name,
                  this.skeleton_type,
                  pair.original_animation_clip,
                  pair.metadata.tags,
                  scale_to_unbake
                )
                pair.metadata.source_type = 'saved-native'
                pair.metadata.saved_id = saved.id
              } catch (err) {
                console.warn('Failed to persist native animation:', err)
              }
            }
          }

          settled = true
          dialog.remove()
          resolve(clips)
        })()
      })
    })
  }

  private escape_html (value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
  }

  private escape_attr (value: string): string {
    return this.escape_html(value).replace(/"/g, '&quot;')
  }
}
