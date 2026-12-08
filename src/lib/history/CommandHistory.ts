/** Anything that can step back and forward through its own edits. */
export interface UndoTarget {
  can_undo: () => boolean
  can_redo: () => boolean
  /** returns false when there was nothing to undo */
  undo: () => boolean
  redo: () => boolean
}

/** One undoable edit. `redo` is only ever called after `undo`. */
export interface HistoryCommand {
  label: string
  undo: () => void
  redo: () => void
}

/**
 * Undo/redo stack of {@link HistoryCommand}s. Commands are pushed after their edit has
 * already happened. Dispatches 'change' whenever what can be undone or redone changes.
 */
export class CommandHistory extends EventTarget implements UndoTarget {
  private readonly undo_stack: HistoryCommand[] = []
  private readonly redo_stack: HistoryCommand[] = []

  constructor (private readonly limit: number = 50) {
    super()
  }

  public push (command: HistoryCommand): void {
    this.undo_stack.push(command)
    if (this.undo_stack.length > this.limit) this.undo_stack.shift()
    this.redo_stack.length = 0
    this.emit_change()
  }

  public undo (): boolean {
    const command = this.undo_stack.pop()
    if (command === undefined) return false
    command.undo()
    this.redo_stack.push(command)
    this.emit_change()
    return true
  }

  public redo (): boolean {
    const command = this.redo_stack.pop()
    if (command === undefined) return false
    command.redo()
    this.undo_stack.push(command)
    this.emit_change()
    return true
  }

  public can_undo (): boolean {
    return this.undo_stack.length > 0
  }

  public can_redo (): boolean {
    return this.redo_stack.length > 0
  }

  /** Label of the edit that undo would revert, for tooltips. */
  public next_undo_label (): string | null {
    return this.undo_stack[this.undo_stack.length - 1]?.label ?? null
  }

  public next_redo_label (): string | null {
    return this.redo_stack[this.redo_stack.length - 1]?.label ?? null
  }

  public clear (): void {
    if (this.undo_stack.length === 0 && this.redo_stack.length === 0) return
    this.undo_stack.length = 0
    this.redo_stack.length = 0
    this.emit_change()
  }

  private emit_change (): void {
    this.dispatchEvent(new Event('change'))
  }
}

/** A command that swaps between two captured states. */
export function snapshot_command<T> (label: string, before: T, after: T, restore: (state: T) => void): HistoryCommand {
  return {
    label,
    undo: () => { restore(before) },
    redo: () => { restore(after) }
  }
}

function json_equal (a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Turns a gesture (a drag, a button press) into at most one undo step: the state is
 * captured when the gesture begins and again when it ends, and a step is recorded only
 * if the two differ. States must be plain data (they are compared as JSON by default).
 */
export class GestureRecorder<T> {
  private before: T | null = null

  constructor (
    private readonly history: CommandHistory,
    private readonly label: string,
    private readonly capture: () => T,
    private readonly restore: (state: T) => void,
    private readonly equals: (a: T, b: T) => boolean = json_equal
  ) {}

  public begin (): void {
    this.before = this.capture()
  }

  public end (): void {
    if (this.before === null) return
    const before = this.before
    this.before = null
    const after = this.capture()
    if (this.equals(before, after)) return
    this.history.push(snapshot_command(this.label, before, after, this.restore))
  }

  public cancel (): void {
    this.before = null
  }

  /** begin(), run a one-shot edit, end() */
  public record (edit: () => void): void {
    this.begin()
    try {
      edit()
    } finally {
      this.end()
    }
  }
}
