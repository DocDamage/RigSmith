import { describe, expect, it, vi } from 'vitest'
import { CommandHistory, GestureRecorder } from './CommandHistory.ts'
import { history_shortcut, HistoryManager, type HistoryContext, is_text_editing_target } from './HistoryManager.ts'

function counter_history (): { history: CommandHistory, state: { value: number }, set: (v: number) => void } {
  const history = new CommandHistory(3)
  const state = { value: 0 }
  const set = (next: number): void => {
    const previous = state.value
    state.value = next
    history.push({ label: `set ${next}`, undo: () => { state.value = previous }, redo: () => { state.value = next } })
  }
  return { history, state, set }
}

function key (init: KeyboardEventInit & { key: string }, target?: EventTarget): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  if (target !== undefined) Object.defineProperty(event, 'target', { value: target })
  return event
}

describe('CommandHistory', () => {
  it('undoes and redoes in order, and a new edit drops the redo branch', () => {
    const { history, state, set } = counter_history()
    set(1); set(2)
    expect(history.undo()).toBe(true)
    expect(state.value).toBe(1)
    expect(history.redo()).toBe(true)
    expect(state.value).toBe(2)
    history.undo()
    set(5)
    expect(history.can_redo()).toBe(false)
    expect(history.next_undo_label()).toBe('set 5')
  })

  it('keeps at most `limit` steps and reports changes', () => {
    const { history, state, set } = counter_history()
    const changes = vi.fn()
    history.addEventListener('change', changes)
    set(1); set(2); set(3); set(4)
    while (history.undo()) { /* undo everything still kept */ }
    expect(state.value).toBe(1) // the oldest step (0 -> 1) fell off
    expect(history.undo()).toBe(false)
    expect(changes).toHaveBeenCalled()
  })
})

describe('GestureRecorder', () => {
  it('records one step per gesture, and none when nothing changed', () => {
    const history = new CommandHistory()
    const model = { x: 0 }
    const gesture = new GestureRecorder(history, 'move', () => ({ ...model }), (s) => { model.x = s.x })

    gesture.begin()
    model.x = 1; model.x = 2; model.x = 3 // a drag passes through many states
    gesture.end()
    gesture.record(() => { /* a click that changed nothing */ })
    expect(history.can_undo()).toBe(true)

    history.undo()
    expect(model.x).toBe(0)
    expect(history.can_undo()).toBe(false)
    history.redo()
    expect(model.x).toBe(3)
  })

  it('ignores end() without begin(), and cancel() forgets a gesture', () => {
    const history = new CommandHistory()
    const model = { x: 0 }
    const gesture = new GestureRecorder(history, 'move', () => ({ ...model }), (s) => { model.x = s.x })
    gesture.end()
    gesture.begin()
    model.x = 4
    gesture.cancel()
    gesture.end()
    expect(history.can_undo()).toBe(false)
  })
})

describe('HistoryManager', () => {
  function context (id: string, active: { value: boolean }, history: CommandHistory): HistoryContext {
    return {
      id,
      is_active: () => active.value,
      can_undo: () => history.can_undo(),
      can_redo: () => history.can_redo(),
      undo: () => history.undo(),
      redo: () => history.redo()
    }
  }

  it('routes to the highest-priority active context', () => {
    const manager = new HistoryManager()
    const low = counter_history()
    const high = counter_history()
    const high_active = { value: true }
    manager.register(context('low', { value: true }, low.history), 1)
    manager.register(context('high', high_active, high.history), 5)
    low.set(1)
    high.set(1)

    expect(manager.active()?.id).toBe('high')
    manager.undo()
    expect(high.state.value).toBe(0)
    expect(low.state.value).toBe(1)

    high_active.value = false
    manager.undo()
    expect(low.state.value).toBe(0)
  })

  it('maps shortcuts, including Shift+Z reported as upper-case', () => {
    expect(history_shortcut(key({ key: 'z', ctrlKey: true }))).toBe('undo')
    expect(history_shortcut(key({ key: 'Z', ctrlKey: true, shiftKey: true }))).toBe('redo')
    expect(history_shortcut(key({ key: 'y', metaKey: true }))).toBe('redo')
    expect(history_shortcut(key({ key: 'z' }))).toBeNull()
    expect(history_shortcut(key({ key: 'z', ctrlKey: true, altKey: true }))).toBeNull()
  })

  it('handles shortcuts only when a context is active and focus is not in a text field', () => {
    const manager = new HistoryManager()
    const { history, state, set } = counter_history()
    const active = { value: false }
    manager.register(context('editor', active, history))
    set(1)

    const idle = key({ key: 'z', ctrlKey: true })
    expect(manager.handle_keydown(idle)).toBe(false)
    expect(idle.defaultPrevented).toBe(false) // nothing in front: leave the browser's default alone

    active.value = true
    const text_field = document.createElement('input')
    text_field.type = 'text'
    expect(manager.handle_keydown(key({ key: 'z', ctrlKey: true }, text_field))).toBe(false)
    expect(state.value).toBe(1)

    const slider = document.createElement('input')
    slider.type = 'range'
    const event = key({ key: 'z', ctrlKey: true }, slider)
    expect(manager.handle_keydown(event)).toBe(true)
    expect(event.defaultPrevented).toBe(true)
    expect(state.value).toBe(0)

    manager.handle_keydown(key({ key: 'Z', ctrlKey: true, shiftKey: true }))
    expect(state.value).toBe(1)
  })

  it('attach_keyboard listens until detached', () => {
    const manager = new HistoryManager()
    const { history, state, set } = counter_history()
    manager.register(context('editor', { value: true }, history))
    set(1); set(2)
    const target = document.createElement('div')
    const detach = manager.attach_keyboard(target)
    target.dispatchEvent(key({ key: 'z', ctrlKey: true }))
    expect(state.value).toBe(1)
    detach()
    target.dispatchEvent(key({ key: 'z', ctrlKey: true }))
    expect(state.value).toBe(1)
  })

  it('recognizes text-editing targets', () => {
    const area = document.createElement('textarea')
    const editable = document.createElement('div')
    editable.contentEditable = 'true'
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    expect(is_text_editing_target(area)).toBe(true)
    expect(is_text_editing_target(checkbox)).toBe(false)
    expect(is_text_editing_target(document.body)).toBe(false)
    expect(is_text_editing_target(null)).toBe(false)
    // jsdom has no layout engine, so isContentEditable is only reliable in browsers
    if (editable.isContentEditable) expect(is_text_editing_target(editable)).toBe(true)
  })
})
