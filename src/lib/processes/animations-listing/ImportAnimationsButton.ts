import { type CustomAnimationImporter } from './CustomAnimationImporter.ts'

interface FolderImportControls {
  button: HTMLButtonElement | null
  input: HTMLInputElement | null
  status: HTMLElement | null
}

/**
 * Connects an "Import animations" button and its hidden file input to a CustomAnimationImporter.
 * Only the page (or step) that is currently showing the button should create one, and it
 * should dispose() it when it is done so listeners never stack up on the shared elements.
 */
export class ImportAnimationsButton {
  private readonly importer: CustomAnimationImporter
  private readonly button: HTMLButtonElement | null
  private readonly input: HTMLInputElement | null
  private readonly folder?: FolderImportControls
  private readonly listeners_abort_controller: AbortController = new AbortController()
  private enabled: boolean = true
  private is_importing: boolean = false

  constructor (
    importer: CustomAnimationImporter,
    button: HTMLButtonElement | null,
    input: HTMLInputElement | null,
    folder?: FolderImportControls
  ) {
    this.importer = importer
    this.button = button
    this.input = input
    this.folder = folder
    this.add_event_listeners()
    this.update_button_state()
  }

  /**
   * Turns the button off, for example until there is a model to validate imports against
   */
  public set_enabled (enabled: boolean): void {
    this.enabled = enabled
    this.update_button_state()
  }

  /**
   * Removes the listeners from the button and input
   */
  public dispose (): void {
    this.listeners_abort_controller.abort()
  }

  private can_import (): boolean {
    return this.enabled && !this.is_importing
  }

  private update_button_state (): void {
    if (this.button !== null) {
      this.button.disabled = !this.can_import()
    }
    if (this.folder?.button != null) {
      this.folder.button.disabled = !this.can_import()
    }
  }

  private add_event_listeners (): void {
    const signal: AbortSignal = this.listeners_abort_controller.signal
    const connect = (button: HTMLButtonElement | null, input: HTMLInputElement | null, is_folder: boolean): void => {
      if (button === null || input === null) return
      button.addEventListener('click', () => {
        if (this.can_import()) input.click()
      }, { signal })
      input.addEventListener('change', () => {
        void this.import_selected_files(input, is_folder)
      }, { signal })
    }
    connect(this.button, this.input, false)
    if (this.folder !== undefined) connect(this.folder.button, this.folder.input, true)
  }

  private async import_selected_files (input: HTMLInputElement, is_folder: boolean): Promise<void> {
    if (!this.can_import()) {
      return
    }

    const files: File[] = Array.from(input.files ?? [])
    if (files.length === 0) {
      return
    }

    // off while importing to prevent double-clicks during processing
    this.is_importing = true
    this.update_button_state()

    try {
      if (is_folder) {
        await this.importer.import_folder(files, message => { this.show_folder_status(message) }, this.listeners_abort_controller.signal)
      } else {
        await this.importer.import_files(files)
      }
    } catch (error) {
      if (!is_folder) throw error
      this.show_folder_status(error instanceof Error ? error.message : String(error))
    } finally {
      input.value = '' // lets the same file be picked again
      this.is_importing = false
      if (!this.listeners_abort_controller.signal.aborted) this.update_button_state()
    }
  }

  private show_folder_status (message: string): void {
    if (this.folder?.status != null && !this.listeners_abort_controller.signal.aborted) {
      this.folder.status.textContent = message
    }
  }
}
