import { is_workbench_tab, type WorkbenchTab } from './ActionRegistry.ts'

const storage_key = 'rigsmith-workbench-preferences'

interface Layout {
  dock: 'default' | 'left' | 'right'
  width: number
  tab: WorkbenchTab
}

export class WorkbenchPreferences {
  public layout: Layout = { dock: 'default', width: 450, tab: 'rig' }
  private favorites = new Set<string>()
  private recent: string[] = []

  constructor () {
    try {
      const value = JSON.parse(localStorage.getItem(storage_key) ?? '{}') as {
        layout?: Layout, favorites?: string[], recent?: string[]
      }
      const saved = value.layout
      if (saved !== undefined && ['default', 'left', 'right'].includes(saved.dock) &&
        Number.isFinite(saved.width) && saved.width >= 340 && saved.width <= 720 &&
        is_workbench_tab(saved.tab)) this.layout = saved
      if (Array.isArray(value.favorites)) this.favorites = new Set(value.favorites.filter((id) => typeof id === 'string'))
      if (Array.isArray(value.recent)) this.recent = value.recent.filter((id) => typeof id === 'string').slice(0, 30)
    } catch {
      // Default layout and library are available without browser storage.
    }
  }

  public is_favorite (key: string): boolean { return this.favorites.has(key) }
  public is_recent (key: string): boolean { return this.recent.includes(key) }

  public toggle_favorite (key: string): void {
    if (!this.favorites.delete(key)) this.favorites.add(key)
    this.save()
  }

  public mark_recent (key: string): void {
    this.recent = [key, ...this.recent.filter((id) => id !== key)].slice(0, 30)
    this.save()
  }

  public save (): void {
    try {
      localStorage.setItem(storage_key, JSON.stringify({ layout: this.layout, favorites: Array.from(this.favorites), recent: this.recent }))
    } catch {
      // In-memory preferences remain active.
    }
  }
}
