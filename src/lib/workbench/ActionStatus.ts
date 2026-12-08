export type WorkbenchStatusType = 'ready' | 'working' | 'completed' | 'warning' | 'error'

export interface ActionStatus {
  type: WorkbenchStatusType
  message: string
  at: number
  character?: string
  clip?: string
  action?: string
}

export class NotificationCenter {
  public readonly activity: ActionStatus[] = []

  public add (status: Omit<ActionStatus, 'at'>): void {
    this.activity.unshift({ ...status, at: Date.now() })
    if (this.activity.length > 12) this.activity.pop()
  }
}
