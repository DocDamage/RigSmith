import { get_action } from './ActionRegistry.ts'

const keymap_storage_key = 'rigsmith-workbench-shortcuts'
export const configurable_commands = [
  ['actions', 'Open Actions'],
  ['play-animation', 'Play Selected Animation'],
  ['foot-plants', 'Find Foot Plants'],
  ['save-project', 'Save Project ZIP'],
  ['test-attack', 'Test an Attack']
] as const
export type ShortcutCommand = typeof configurable_commands[number][0]

interface Shortcut {
  key: string
  shift: boolean
}

const default_shortcuts: Partial<Record<ShortcutCommand, Shortcut>> = { actions: { key: 'k', shift: false } }

export class WorkbenchShortcuts {
  private keys = { ...default_shortcuts }

  constructor () {
    try {
      const saved = JSON.parse(localStorage.getItem(keymap_storage_key) ?? '{}') as Partial<Record<ShortcutCommand, Shortcut | null>>
      for (const [id] of configurable_commands) {
        const value = saved[id]
        if (value === null) delete this.keys[id]
        else if (value !== undefined && /^[a-x]$/.test(value.key) &&
          (value.shift === true || (id === 'actions' && value.key === 'k'))) this.keys[id] = value
      }
    } catch {
      // Defaults also work when browser storage is unavailable.
    }
  }

  public get (id: ShortcutCommand): Shortcut | undefined { return this.keys[id] }

  public match (event: KeyboardEvent): ShortcutCommand | undefined {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.repeat) return undefined
    return configurable_commands.find(([id]) => this.keys[id]?.key === event.key.toLowerCase() &&
      this.keys[id]?.shift === event.shiftKey)?.[0]
  }

  public label (id: ShortcutCommand): string {
    const key = this.keys[id]
    return key === undefined ? '' : `Ctrl or ⌘ + ${key.shift ? 'Shift + ' : ''}${key.key.toUpperCase()}`
  }

  public aria (id: ShortcutCommand): string {
    const key = this.keys[id]
    if (key === undefined) return ''
    const suffix = `${key.shift ? 'Shift+' : ''}${key.key.toUpperCase()}`
    return `Control+${suffix} Meta+${suffix}`
  }

  public set (id: ShortcutCommand, key: string): string | undefined {
    const shortcut = key === 'default' ? default_shortcuts[id] : key === '' ? undefined : { key, shift: true }
    const conflict = configurable_commands.find(([other]) =>
      other !== id && this.keys[other]?.shift === true && this.keys[other]?.key === key)
    if (conflict !== undefined) return `${get_action(conflict[0])?.label ?? conflict[1]} already uses that shortcut.`
    this.keys[id] = shortcut
    this.persist()
    return undefined
  }

  public reset (): void {
    this.keys = { ...default_shortcuts }
    this.persist()
  }

  private persist (): void {
    try {
      localStorage.setItem(keymap_storage_key, JSON.stringify(Object.fromEntries(
        configurable_commands.map(([id]) => [id, this.keys[id] ?? null])
      )))
    } catch {
      // Shortcuts remain active for this page.
    }
  }
}
