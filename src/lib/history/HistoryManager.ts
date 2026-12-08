import { type UndoTarget } from './CommandHistory.ts'

/** An undo stack that only applies while some part of the app is in use. */
export interface HistoryContext extends UndoTarget {
  id: string
  is_active: () => boolean
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'
])

/** True when the keyboard is typing into something with its own (text) undo. */
export function is_text_editing_target (target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  if (target instanceof HTMLTextAreaElement) return true
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(target.type)
  return false
}

export type HistoryShortcut = 'undo' | 'redo' | null

/** Ctrl/Cmd+Z undoes; Ctrl/Cmd+Shift+Z and Ctrl/Cmd+Y redo. */
export function history_shortcut (event: KeyboardEvent): HistoryShortcut {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null
  // with Shift held, `key` is usually the upper-case letter
  const key = event.key.toLowerCase()
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo'
  if (key === 'y' && !event.shiftKey) return 'redo'
  return null
}

/**
 * One undo/redo entry point for the whole app. Each editor registers a context; the
 * highest-priority context that is active right now receives undo and redo, whether
 * they come from the keyboard or from a button.
 *
 * Dispatches 'change' when contexts report changes (see {@link notify}), so buttons
 * that act on "whatever is active" can refresh their enabled state.
 */
export class HistoryManager extends EventTarget {
  private contexts: Array<{ context: HistoryContext, priority: number, order: number }> = []
  private next_order = 0

  /** Higher priority wins when several contexts are active. Returns an unregister function. */
  public register (context: HistoryContext, priority: number = 0): () => void {
    const entry = { context, priority, order: this.next_order++ }
    this.contexts.push(entry)
    this.contexts.sort((a, b) => b.priority - a.priority || a.order - b.order)
    this.notify()
    return () => {
      this.contexts = this.contexts.filter((candidate) => candidate !== entry)
      this.notify()
    }
  }

  public active (): HistoryContext | null {
    return this.contexts.find(({ context }) => context.is_active())?.context ?? null
  }

  public can_undo (): boolean {
    return this.active()?.can_undo() ?? false
  }

  public can_redo (): boolean {
    return this.active()?.can_redo() ?? false
  }

  public undo (): boolean {
    const context = this.active()
    if (context === null || !context.can_undo()) return false
    const done = context.undo()
    this.notify()
    return done
  }

  public redo (): boolean {
    const context = this.active()
    if (context === null || !context.can_redo()) return false
    const done = context.redo()
    this.notify()
    return done
  }

  /** Tell listeners that what can be undone may have changed. */
  public notify (): void {
    this.dispatchEvent(new Event('change'))
  }

  /**
   * Handles an undo/redo shortcut. Returns true when it was handled (and its default
   * prevented). Shortcuts typed into text fields keep the browser's own text undo, and
   * so do shortcuts while no context is active.
   */
  public handle_keydown (event: KeyboardEvent): boolean {
    const shortcut = history_shortcut(event)
    if (shortcut === null || is_text_editing_target(event.target)) return false
    if (this.active() === null) return false
    event.preventDefault()
    if (shortcut === 'undo') this.undo()
    else this.redo()
    return true
  }

  public attach_keyboard (target: Document | HTMLElement = document): () => void {
    const listener = (event: Event): void => { this.handle_keydown(event as KeyboardEvent) }
    target.addEventListener('keydown', listener)
    return () => { target.removeEventListener('keydown', listener) }
  }
}
