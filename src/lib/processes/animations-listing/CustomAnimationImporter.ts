import { ModalDialog } from '../../ModalDialog.ts'
import { AnimationClip, type SkinnedMesh } from 'three'
import { type AnimationLoader } from './AnimationLoader.ts'
import { type LoadedAnimationSource } from './interfaces/LoadedAnimationSource'
import CustomAnimationValidation from './CustomAnimationValidation.ts'
import { IncompatibleSkeletonError, NoAnimationsError } from './AnimationImportErrors.ts'
import { ImportedAnimationRetargeter } from './ImportedAnimationRetargeter.ts'
import { type AnimationClipMetadata, type TransformedAnimationClipPair } from './interfaces/TransformedAnimationClipPair.ts'
import { SkeletonType } from '../../enums/SkeletonType.ts'
import { type AnimationImportContext } from './interfaces/AnimationImportContext'
import { SavedNativeAnimationsStore } from './SavedNativeAnimationsStore.ts'
import { scan_animation_folder, type FolderAnimationFile } from './AnimationFolder.ts'
import { animation_pack_names } from './AnimationPacks.ts'
import { capture_imported_rig, prepare_imported_motion, restore_imported_rig } from './ImportedMotionSource.ts'
import { type SoleSamples } from './FootGrounding.ts'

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
  private soles?: SoleSamples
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
    this.soles = context.soles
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
    const resources = new Map(files.map(file => [file.name, file]))

    for (const file of files) {
      const file_name = file.name.toLowerCase()
      if (file_name.endsWith('.zip')) {
        const scanned = await scan_animation_folder([file], () => {}, new AbortController().signal)
        if (scanned.files.length === 0) {
          if (this.extractor_fallback_handler !== null) this.extractor_fallback_handler(file)
          else CustomAnimationValidation.handle_import_error(new NoAnimationsError())
        }
        for (const input of scanned.files) await this.import_animation_file(input.file, input)
        continue
      }
      if (file_name.endsWith('.gltf')) {
        await this.import_animation_file(file, { file, path: file.name, resources })
        continue
      }
      if (!file_name.endsWith('.glb') && !file_name.endsWith('.fbx')) {
        new ModalDialog('Unsupported file type. Please select a GLB, GLTF, FBX, or ZIP file.', 'Error').show()
        continue
      }
      await this.import_animation_file(file)
    }
  }

  public async import_folder (files: File[], on_status: (message: string) => void, signal: AbortSignal): Promise<void> {
    this.sync_import_context_from_provider()
    const mesh = this.skinned_meshes_to_animate[0]
    const skeleton_type = this.skeleton_type
    const skeleton_scale = this.skeleton_scale
    const check_target = (): void => {
      signal.throwIfAborted()
      const current = this.import_context_provider?.()
      if (current !== undefined && (current.skinned_meshes_to_animate[0] !== mesh ||
          current.skeleton_type !== skeleton_type || current.skeleton_scale !== skeleton_scale)) {
        throw new Error('The active character changed. Select the folder again to import onto the current character.')
      }
    }

    on_status('Scanning animation folder…')
    const selection = await scan_animation_folder(files, on_status, signal)
    check_target()
    const prepared: Array<{
      pair: TransformedAnimationClipPair
      path: string
      name: string
      origin?: { package_path: string, clip: AnimationClip }
      retarget_revision?: number
    }> = []
    for (const [index, input] of selection.files.entries()) {
      on_status(`Reading animation file ${index + 1} of ${selection.files.length}…`)
      try {
        const source = await this.animation_loader.load_folder_animation_source(input.file, input.path, input.resources)
        check_target()
        const clip_paths = input.clip_paths ?? source.clip_paths
        const source_file_name = clip_paths === undefined || clip_paths.size === 0 ? input.file.name : ''
        const { clips, source_indices, used_retargeter } = this.prepare_animation_clips(source, source_file_name)
        clips.forEach((pair, index) => {
          const name = pair.original_animation_clip.name
          const package_path = clip_paths?.get(name)
          prepared.push({
            pair,
            name,
            path: package_path ?? input.path,
            origin: pair.imported_motion === undefined && package_path === undefined
              ? undefined
              : { package_path: package_path ?? input.file.name, clip: source.animations[source_indices?.[index] ?? index] },
            retarget_revision: used_retargeter ? ImportedAnimationRetargeter.revision : undefined
          })
        })
      } catch (error) {
        check_target()
        if (!(error instanceof NoAnimationsError)) {
          selection.warnings.push(`${input.path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    check_target()
    const packs = animation_pack_names(prepared)
    const saved = await SavedNativeAnimationsStore.save_folder_animations(skeleton_type, prepared.map(({ pair, origin, retarget_revision }, index) => ({
      clip: pair.original_animation_clip, scale: skeleton_scale, pack: packs[index], origin, retarget_revision, imported_motion: pair.imported_motion
    })))
    check_target()
    const imported = prepared.flatMap(({ pair }, index) => {
      const change = saved[index]
      if (change === null) return []
      const { record, updated } = change
      Object.assign(pair.metadata, { source_type: 'saved-native', saved_id: record.id, tags: record.tags, pack: record.pack })
      return [{ pair, updated }]
    })
    if (imported.length > 0) {
      this.dispatchEvent(new CustomEvent<TransformedAnimationClipPair[]>('import-success', { detail: imported.map(({ pair }) => pair) }))
    }
    const new_clips = imported.filter(({ updated }) => !updated)
    const updated_count = imported.length - new_clips.length
    const duplicate_count = prepared.length - imported.length
    const pack_count = new Set(new_clips.map(({ pair }) => pair.metadata.pack)).size
    let status = 'No usable animations found.'
    if (new_clips.length > 0) {
      status = `Added ${new_clips.length} animation${new_clips.length === 1 ? '' : 's'} in ${pack_count} pack${pack_count === 1 ? '' : 's'}.`
    } else if (updated_count > 0) {
      status = ''
    } else if (duplicate_count > 0) {
      status = 'No new animations added.'
    }
    const updates = updated_count === 0 ? '' : ` Updated ${updated_count} saved animation${updated_count === 1 ? '' : 's'}.`
    const duplicates = duplicate_count === 0 ? '' : ` ${duplicate_count} duplicate clip${duplicate_count === 1 ? '' : 's'} skipped.`
    const warnings = selection.warnings.slice(0, 2).join(' ')
    const more_warnings = selection.warnings.length > 2 ? ` ${selection.warnings.length - 2} more files or clips could not be imported.` : ''
    on_status(`${status}${updates}${duplicates}${warnings === '' ? '' : ` ${warnings}`}${more_warnings}`.trim())
  }

  private sync_import_context_from_provider (): void {
    if (this.import_context_provider === null) {
      return
    }

    this.set_import_context(this.import_context_provider())
  }

  private async import_animation_file (file: File, input?: FolderAnimationFile): Promise<{ success: boolean, clipCount: number }> {
    try {
      const source = input === undefined
        ? await this.animation_loader.load_animation_source_file(file)
        : await this.animation_loader.load_folder_animation_source(file, input.path, input.resources)
      const { clips, success_note } = this.prepare_animation_clips(source, input?.clip_paths === undefined ? file.name : '')
      const confirmed_clips = await this.prompt_save_native_animation(
        clips,
        file.name,
        success_note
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

  private prepare_animation_clips (source: LoadedAnimationSource, file_name: string): {
    clips: TransformedAnimationClipPair[]
    source_indices?: number[]
    success_note: string
    used_retargeter: boolean
  } {
    const metadata: Partial<AnimationClipMetadata> = { source_type: 'custom-import', tags: [] }
    const rig = this.can_retarget() ? capture_imported_rig(source.scene) : []
    if (rig.length === 0) {
      return { clips: this.process_mesh2motion_animations(source, metadata), success_note: '', used_retargeter: false }
    }

    let retargeter: ImportedAnimationRetargeter
    try {
      // Shared joint names do not establish a shared bind pose.
      retargeter = ImportedAnimationRetargeter.create(restore_imported_rig(rig), this.skinned_meshes_to_animate[0], this.soles)
    } catch (error) {
      if (!(error instanceof IncompatibleSkeletonError)) throw error
      return { clips: this.process_mesh2motion_animations(source, metadata), success_note: '', used_retargeter: false }
    }

    const usable = source.animations.flatMap((clip, index) => {
      const motion = prepare_imported_motion(clip, rig)
      return motion.tracks.length > 0 ? [{ motion, index }] : []
    })
    if (usable.length === 0) throw new NoAnimationsError('The file has no usable skeleton keyframes.')
    const clips = this.process_retargeted_animations(usable.map(item => item.motion), retargeter, file_name, metadata)
    for (const [index, pair] of clips.entries()) {
      pair.imported_motion = { rig, clip: AnimationClip.toJSON(usable[index].motion) }
    }
    return {
      clips,
      source_indices: usable.map(item => item.index),
      success_note: ' (fitted to your character)',
      used_retargeter: true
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
    motions: AnimationClip[],
    retargeter: ImportedAnimationRetargeter,
    file_name: string,
    metadata_override: Partial<AnimationClipMetadata>
  ): TransformedAnimationClipPair[] {
    // Mixamo names every clip "mixamo.com", so a single clip is better off named after its file
    const file_base_name: string = file_name.replace(/\.[^.]+$/, '')
    const retargeted_clips: AnimationClip[] = motions.map((clip) =>
      retargeter.retarget(clip, motions.length === 1 && file_base_name !== '' ? file_base_name : clip.name))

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
    success_note: string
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
                  this.skeleton_scale,
                  undefined,
                  pair.imported_motion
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
