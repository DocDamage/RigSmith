export type TimelineMode = 'inspect' | 'playtest' | 'replay' | 'bake'

export const FIXED_SIMULATION_HZ = 60
export const FIXED_SIMULATION_DT = 1 / FIXED_SIMULATION_HZ
export const MAX_LIVE_CATCHUP_STEPS = 4

export interface ClockTickResult {
  stepsExecuted: number
  overloaded: boolean
  droppedTimeSeconds: number
  simulationTime: number
  actionTime: number
  sourceClipTime: number
}

/**
 * Evaluates whether an interval `[prevTime, nextTime]` intersects `[winStart, winEnd]`.
 * Handles sub-frame windows and optional looping wrap-around without dropping short events.
 */
export function interval_intersects_window (
  prevTime: number,
  nextTime: number,
  winStart: number,
  winEnd: number,
  loopDuration?: number
): boolean {
  if (winEnd < winStart) {
    return false
  }
  const t0 = Math.min(prevTime, nextTime)
  const t1 = Math.max(prevTime, nextTime)

  if (loopDuration === undefined || loopDuration <= 0) {
    return t1 >= winStart && t0 <= winEnd
  }

  // Normalize wrapped intervals across loop seams
  const span = t1 - t0
  if (span >= loopDuration) {
    return winEnd >= 0 && winStart <= loopDuration
  }
  const w0 = ((t0 % loopDuration) + loopDuration) % loopDuration
  const w1 = w0 + span
  if (w1 <= loopDuration) {
    return w1 >= winStart && w0 <= winEnd
  }
  // Crosses seam: [w0, loopDuration] U [0, w1 - loopDuration]
  return (loopDuration >= winStart && w0 <= winEnd) || ((w1 - loopDuration) >= winStart && 0 <= winEnd)
}

/**
 * Maintains three explicit clocks:
 * - simulationTime (world progression at fixed 60 Hz)
 * - actionTime (current action playback including action rate / hitstop)
 * - sourceClipTime (clip evaluation time)
 */
export class MotionClock {
  public mode: TimelineMode = 'inspect'
  public simulationTime: number = 0
  public actionTime: number = 0
  public sourceClipTime: number = 0
  public tick: number = 0
  public timeScale: number = 1.0
  public actionRate: number = 1.0
  public hitstopRemaining: number = 0
  public paused: boolean = false
  private accumulator: number = 0

  public reset (): void {
    this.simulationTime = 0
    this.actionTime = 0
    this.sourceClipTime = 0
    this.tick = 0
    this.hitstopRemaining = 0
    this.accumulator = 0
  }

  public seek_inspect (sourceClipTime: number): void {
    this.mode = 'inspect'
    this.sourceClipTime = Math.max(0, sourceClipTime)
    this.actionTime = this.sourceClipTime
    this.accumulator = 0
  }

  public advance_live (
    realDeltaSeconds: number,
    onFixedStep: (dt: number, prevActionTime: number, nextActionTime: number) => void
  ): ClockTickResult {
    if (this.paused || realDeltaSeconds <= 0) {
      return {
        stepsExecuted: 0,
        overloaded: false,
        droppedTimeSeconds: 0,
        simulationTime: this.simulationTime,
        actionTime: this.actionTime,
        sourceClipTime: this.sourceClipTime
      }
    }

    const scaledDelta = realDeltaSeconds * this.timeScale
    this.accumulator += scaledDelta

    let stepsExecuted = 0
    while (this.accumulator >= FIXED_SIMULATION_DT && stepsExecuted < MAX_LIVE_CATCHUP_STEPS) {
      this.step_once(onFixedStep)
      this.accumulator -= FIXED_SIMULATION_DT
      stepsExecuted++
    }

    let overloaded = false
    let droppedTimeSeconds = 0
    if (this.accumulator >= FIXED_SIMULATION_DT) {
      overloaded = true
      droppedTimeSeconds = this.accumulator - FIXED_SIMULATION_DT * 0.5
      // Bound backlog instead of silently running unbounded catch-up
      this.accumulator = 0
    }

    return {
      stepsExecuted,
      overloaded,
      droppedTimeSeconds,
      simulationTime: this.simulationTime,
      actionTime: this.actionTime,
      sourceClipTime: this.sourceClipTime
    }
  }

  public step_once (
    onFixedStep: (dt: number, prevActionTime: number, nextActionTime: number) => void
  ): void {
    const dt = FIXED_SIMULATION_DT
    this.tick++
    this.simulationTime += dt

    const prevAction = this.actionTime
    if (this.hitstopRemaining > 0) {
      this.hitstopRemaining = Math.max(0, this.hitstopRemaining - dt)
    } else {
      const actionStep = dt * this.actionRate
      this.actionTime += actionStep
      this.sourceClipTime += actionStep
    }

    onFixedStep(dt, prevAction, this.actionTime)
  }
}
