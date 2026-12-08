import {
  BoneNamingStructure,
  type DownloadSettings,
  ExportContents,
  ExportFormat,
  ExportFps,
  FbxExportPreset,
  KeyframeReduction
} from './processes/export-to-file/DownloadSettings.ts'
import { ProModeManager } from './ProModeManager.ts'

const DB_NAME = 'mesh2motion-mixamo-shell'
const STORE_NAME = 'pending-uploads'
const PENDING_KEY = 'character-file'

interface PendingUploadRecord {
  name: string
  type: string
  buffer: ArrayBuffer
}

function open_upload_db (): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME)
      }
    }
    request.onsuccess = () => { resolve(request.result) }
    request.onerror = () => { reject(request.error ?? new Error('Failed to open IndexedDB')) }
  })
}

export async function save_pending_character_upload (file: File): Promise<void> {
  const buffer = await file.arrayBuffer()
  const db = await open_upload_db()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const record: PendingUploadRecord = {
      name: file.name,
      type: file.type,
      buffer
    }
    store.put(record, PENDING_KEY)
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error ?? new Error('Failed to store pending upload'))
    }
  })
}

export async function consume_pending_character_upload (): Promise<File | null> {
  if (typeof indexedDB === 'undefined') {
    return null
  }
  const db = await open_upload_db()
  return await new Promise<File | null>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const req = store.get(PENDING_KEY)
    req.onsuccess = () => {
      const record = req.result as PendingUploadRecord | undefined
      if (record === undefined) {
        db.close()
        resolve(null)
        return
      }
      store.delete(PENDING_KEY)
      tx.oncomplete = () => {
        db.close()
        resolve(new File([record.buffer], record.name, { type: record.type || 'application/octet-stream' }))
      }
    }
    req.onerror = () => {
      db.close()
      reject(req.error ?? new Error('Failed to read pending upload'))
    }
  })
}

function mount_shell_dialog (overlay: HTMLElement, initial_focus: string): () => void {
  const opener = document.activeElement
  const close = (): void => {
    overlay.remove()
    if (opener instanceof HTMLElement) opener.focus()
  }
  overlay.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }
    if (event.key !== 'Tab') return
    const fields = Array.from(overlay.querySelectorAll<HTMLElement>('button:enabled, a[href], input:enabled, select:enabled, [tabindex="0"]'))
      .filter((element) => element.getClientRects().length > 0)
    const first = fields[0]
    const last = fields[fields.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last?.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first?.focus()
    }
  })
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) close()
  })
  overlay.querySelector('.mx-modal-close')?.addEventListener('click', close)
  document.body.appendChild(overlay)
  overlay.querySelector<HTMLElement>(initial_focus)?.focus()
  return close
}

export function open_upload_character_modal (on_file_ready?: (file: File) => void): void {
  const existing = document.getElementById('mx-upload-modal-overlay')
  if (existing !== null) {
    existing.remove()
  }

  const overlay = document.createElement('div')
  overlay.id = 'mx-upload-modal-overlay'
  overlay.className = 'mx-modal-overlay'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.setAttribute('aria-labelledby', 'mx-upload-modal-title')

  overlay.innerHTML = `
    <div class="mx-modal-card">
      <div class="mx-modal-header">
        <h2 id="mx-upload-modal-title">Upload A Character</h2>
        <button type="button" class="mx-modal-close" aria-label="Close modal">&times;</button>
      </div>
      <div class="mx-modal-body">
        <label id="mx-modal-dropzone" class="mx-upload-dropzone" for="mx-modal-file-input" tabindex="0" role="button">
          <div class="mx-upload-icon">
            <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
          </div>
          <div class="mx-upload-headline">Drop a character file here</div>
          <div class="mx-upload-sub">or click to browse your computer</div>
          <div class="mx-upload-formats">Upload a <strong>GLB</strong> or <strong>FBX</strong>, or a <strong>ZIP</strong> with an OBJ, FBX, glTF, or Collada model and its textures.</div>
        </label>
        <input id="mx-modal-file-input" type="file" accept=".glb,.fbx,.zip" style="display: none;" />
        <div class="mx-upload-tips">
          <div class="mx-upload-tip-title">Auto-Rigger Guidelines</div>
          <ul>
            <li>Use a clean humanoid or creature mesh in T-Pose or A-Pose facing forward.</li>
            <li>All rigging, skinning, and animation retargeting runs 100% locally in your browser.</li>
            <li>Already rigged? Use <a href="/retarget/index.html" class="mx-inline-link">Retarget</a> to keep your existing skeleton.</li>
          </ul>
        </div>
        <div id="mx-upload-status" class="mx-upload-status" hidden></div>
      </div>
      <div class="mx-modal-footer">
        <a href="/create.html" class="mx-btn mx-btn-ghost">Open Full Auto-Rigger</a>
        <button type="button" class="mx-btn mx-btn-secondary" id="mx-modal-cancel-btn">Cancel</button>
      </div>
    </div>
  `

  const close = mount_shell_dialog(overlay, '#mx-modal-dropzone')
  overlay.querySelector('#mx-modal-cancel-btn')?.addEventListener('click', close)

  const dropzone = overlay.querySelector<HTMLElement>('#mx-modal-dropzone')
  const file_input = overlay.querySelector<HTMLInputElement>('#mx-modal-file-input')
  const status_el = overlay.querySelector<HTMLElement>('#mx-upload-status')
  dropzone?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    file_input?.click()
  })

  const handle_file = async (file: File): Promise<void> => {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
    if (!['glb', 'fbx', 'zip'].includes(ext)) {
      if (status_el !== null) {
        status_el.hidden = false
        status_el.textContent = 'Unsupported file type. Please choose a .GLB, .FBX, or .ZIP file.'
      }
      return
    }

    if (on_file_ready !== undefined) {
      close()
      on_file_ready(file)
      return
    }

    if (status_el !== null) {
      status_el.hidden = false
      status_el.textContent = `Opening Auto-Rigger with "${file.name}"…`
    }

    try {
      await save_pending_character_upload(file)
      window.location.href = '/create.html'
    } catch (error) {
      console.error('Failed to hand off character file:', error)
      if (status_el !== null) {
        status_el.textContent = 'Could not stage file. Opening Auto-Rigger…'
      }
      window.location.href = '/create.html'
    }
  }

  file_input?.addEventListener('change', () => {
    const file = file_input.files?.[0]
    if (file !== undefined) {
      void handle_file(file)
    }
  })

  dropzone?.addEventListener('dragover', (event) => {
    event.preventDefault()
    dropzone.classList.add('drag-over')
  })
  dropzone?.addEventListener('dragleave', () => {
    dropzone.classList.remove('drag-over')
  })
  dropzone?.addEventListener('drop', (event) => {
    event.preventDefault()
    dropzone.classList.remove('drag-over')
    const file = event.dataTransfer?.files[0]
    if (file !== undefined) {
      void handle_file(file)
    }
  })
}

export function open_mixamo_download_modal (
  download_settings: DownloadSettings,
  animation_label: string,
  on_confirm_download: () => void
): void {
  const existing = document.getElementById('mx-download-modal-overlay')
  if (existing !== null) {
    existing.remove()
  }

  const current_format_option = download_settings.export_format() === ExportFormat.GLB
    ? 'glb'
    : (download_settings.fbx_export_preset() === FbxExportPreset.Unity ? 'fbx-unity' : 'fbx-unreal')

  const overlay = document.createElement('div')
  overlay.id = 'mx-download-modal-overlay'
  overlay.className = 'mx-modal-overlay'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.setAttribute('aria-labelledby', 'mx-download-modal-title')

  overlay.innerHTML = `
    <div class="mx-modal-card mx-download-modal-card">
      <div class="mx-modal-header">
        <div>
          <h2 id="mx-download-modal-title">Download Settings</h2>
          <p class="mx-download-modal-sub"></p>
        </div>
        <button type="button" class="mx-modal-close" aria-label="Close modal">&times;</button>
      </div>
      <div class="mx-modal-body mx-download-modal-body">
        <div class="mx-dl-field">
          <label for="mx-dl-format">Format</label>
          <select id="mx-dl-format">
            <option value="fbx-unreal" ${current_format_option === 'fbx-unreal' ? 'selected' : ''}>FBX Binary (.fbx)</option>
            <option value="fbx-unity" ${current_format_option === 'fbx-unity' ? 'selected' : ''}>FBX for Unity (.fbx)</option>
            <option value="glb" ${current_format_option === 'glb' ? 'selected' : ''}>GLB / glTF Binary (.glb)</option>
          </select>
        </div>

        <div class="mx-dl-field">
          <label for="mx-dl-skin">Skin</label>
          <select id="mx-dl-skin">
            <option value="${ExportContents.Full}" ${download_settings.export_contents() === ExportContents.Full ? 'selected' : ''}>With Skin</option>
            <option value="${ExportContents.Skeleton}" ${download_settings.export_contents() === ExportContents.Skeleton ? 'selected' : ''}>Without Skin</option>
          </select>
        </div>

        <div class="mx-dl-field">
          <label for="mx-dl-fps">Frames Per Second</label>
          <select id="mx-dl-fps">
            <option value="${ExportFps.Fps24}" ${download_settings.export_fps_option() === ExportFps.Fps24 ? 'selected' : ''}>24</option>
            <option value="${ExportFps.Fps30}" ${download_settings.export_fps_option() === ExportFps.Fps30 ? 'selected' : ''}>30</option>
            <option value="${ExportFps.Fps60}" ${download_settings.export_fps_option() === ExportFps.Fps60 ? 'selected' : ''}>60</option>
          </select>
        </div>

        <div class="mx-dl-field">
          <label for="mx-dl-reduction">Keyframe Reduction</label>
          <select id="mx-dl-reduction">
            <option value="${KeyframeReduction.None}" ${download_settings.keyframe_reduction() === KeyframeReduction.None ? 'selected' : ''}>none</option>
            <option value="${KeyframeReduction.Uniform}" ${download_settings.keyframe_reduction() === KeyframeReduction.Uniform ? 'selected' : ''}>uniform</option>
            <option value="${KeyframeReduction.Keyframes}" ${download_settings.keyframe_reduction() === KeyframeReduction.Keyframes ? 'selected' : ''}>keyframes</option>
          </select>
        </div>

        <div class="mx-dl-pro-divider">
          ${ProModeManager.render_step_pro_toggle_markup('Pro Export Options', 'Reveal bone naming and RigSmith batch export controls')}
        </div>

        <div class="mx-dl-field mx-pro-only">
          <label for="mx-dl-bone-naming">Bone Naming Pattern</label>
          <select id="mx-dl-bone-naming">
            <option value="${BoneNamingStructure.Mixamo}" ${download_settings.bone_naming_structure() === BoneNamingStructure.Mixamo ? 'selected' : ''}>Mixamo (mixamorigHips...)</option>
            <option value="${BoneNamingStructure.Default}" ${download_settings.bone_naming_structure() === BoneNamingStructure.Default ? 'selected' : ''}>RigSmith Default</option>
          </select>
        </div>
        ${download_settings.bone_naming_structure() === BoneNamingStructure.Default
          ? '<p class="mx-standard-only">RigSmith bone names are active. Switch to Pro to change them.</p>'
          : ''}
      </div>
      <div class="mx-modal-footer">
        <button type="button" class="mx-btn mx-btn-secondary" id="mx-dl-cancel-btn">Cancel</button>
        <button type="button" class="mx-btn mx-btn-primary" id="mx-dl-confirm-btn">Download</button>
      </div>
    </div>
  `

  overlay.querySelector('.mx-download-modal-sub')!.textContent = animation_label
  const close = mount_shell_dialog(overlay, '#mx-dl-format')
  ProModeManager.getInstance().bind_toggle_controls(overlay)
  overlay.querySelector('#mx-dl-cancel-btn')?.addEventListener('click', close)

  overlay.querySelector('#mx-dl-confirm-btn')?.addEventListener('click', () => {
    const format_val = overlay.querySelector<HTMLSelectElement>('#mx-dl-format')?.value ?? 'fbx-unreal'
    if (format_val === 'glb') {
      download_settings.set_export_format(ExportFormat.GLB)
    } else if (format_val === 'fbx-unity') {
      download_settings.set_export_format(ExportFormat.FBX)
      download_settings.set_fbx_export_preset(FbxExportPreset.Unity)
    } else {
      download_settings.set_export_format(ExportFormat.FBX)
      download_settings.set_fbx_export_preset(FbxExportPreset.Unreal)
    }

    const skin_val = overlay.querySelector<HTMLSelectElement>('#mx-dl-skin')?.value as ExportContents | undefined
    if (skin_val !== undefined) {
      download_settings.set_export_contents(skin_val)
    }

    const fps_val = overlay.querySelector<HTMLSelectElement>('#mx-dl-fps')?.value as ExportFps | undefined
    if (fps_val !== undefined) {
      download_settings.set_export_fps(fps_val)
    }

    const reduction_val = overlay.querySelector<HTMLSelectElement>('#mx-dl-reduction')?.value as KeyframeReduction | undefined
    if (reduction_val !== undefined) {
      download_settings.set_keyframe_reduction(reduction_val)
    }

    const bone_val = overlay.querySelector<HTMLSelectElement>('#mx-dl-bone-naming')?.value as BoneNamingStructure | undefined
    if (bone_val !== undefined) download_settings.set_bone_naming_structure(bone_val)

    close()
    on_confirm_download()
  })
}
