/** "just now", "5 minutes ago", "2 hours ago", "3 days ago" */
export function describe_elapsed (elapsed_ms: number): string {
  const minutes = Math.floor(Math.max(0, elapsed_ms) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.floor(hours / 24)
  return `${days} day${days === 1 ? '' : 's'} ago`
}

export interface RestoreSessionBannerOptions {
  display_name: string
  saved_at: number
  /** false when only the model was saved (no bones placed yet) */
  has_rig: boolean
  on_resume: () => Promise<void>
  on_discard: () => void
  now?: number
}

/**
 * Offers to bring back an autosaved Auto-Rigger session. Shown in the Load Model step;
 * resuming reloads the model and puts the skeleton back exactly as it was left.
 */
export class RestoreSessionBanner {
  public readonly element: HTMLElement
  private readonly message: HTMLElement
  private readonly resume_button: HTMLButtonElement
  private readonly discard_button: HTMLButtonElement

  constructor (private readonly options: RestoreSessionBannerOptions) {
    this.element = document.createElement('section')
    this.element.className = 'm2m-restore-banner'
    this.element.setAttribute('aria-label', 'Unfinished rig')

    const title = document.createElement('strong')
    title.className = 'm2m-restore-banner-title'
    title.textContent = options.has_rig ? 'Resume your unfinished rig?' : 'Resume where you left off?'

    this.message = document.createElement('p')
    this.message.className = 'm2m-restore-banner-message'
    this.message.setAttribute('role', 'status')
    this.message.textContent = this.default_message()

    const actions = document.createElement('div')
    actions.className = 'm2m-restore-banner-actions'
    this.resume_button = document.createElement('button')
    this.resume_button.type = 'button'
    this.resume_button.className = 'm2m-restore-banner-resume'
    this.resume_button.textContent = 'Resume'
    this.discard_button = document.createElement('button')
    this.discard_button.type = 'button'
    this.discard_button.className = 'm2m-restore-banner-discard'
    this.discard_button.textContent = 'Discard'
    actions.append(this.resume_button, this.discard_button)

    this.element.append(title, this.message, actions)

    this.resume_button.addEventListener('click', () => { void this.resume() })
    this.discard_button.addEventListener('click', () => {
      this.remove()
      this.options.on_discard()
    })
  }

  public mount (parent: Element, before: Element | null = null): void {
    parent.insertBefore(this.element, before)
  }

  public remove (): void {
    this.element.remove()
  }

  private default_message (): string {
    const age = describe_elapsed((this.options.now ?? Date.now()) - this.options.saved_at)
    const what = this.options.has_rig ? 'with its skeleton' : 'model only'
    return `${this.options.display_name} (${what}), saved ${age}.`
  }

  private async resume (): Promise<void> {
    this.resume_button.disabled = true
    this.discard_button.disabled = true
    this.message.textContent = 'Restoring…'
    try {
      await this.options.on_resume()
      this.remove()
    } catch (error) {
      console.error('Could not restore the saved rig session:', error)
      this.message.textContent = 'Could not restore this session. You can discard it and start over.'
      this.discard_button.disabled = false
    }
  }
}
