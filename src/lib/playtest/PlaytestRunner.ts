import { Vector3 } from 'three'
import { type ResolvedCombatEvent } from '../combat/CombatResolver.ts'
import { MotionRuntime, type RuntimeActorConfig, type RuntimeTickSummary } from '../motion-runtime/MotionRuntime.ts'
import {
  type ReplayInputFrame,
  type ReplaySnapshot,
  type TargetBehaviorType,
  type TestScenario,
  type TestScenarioObstacle
} from '../project/ProjectSchema.ts'

export interface DiagnosticOverlayData {
  plantedAnchors: Array<{ actorId: string, limbId: string, position: [number, number, number] }>
  traceSamples: Array<{ center: [number, number, number], radius: number, hit: boolean }>
  actorSummaries: Array<{
    actorId: string
    health: number
    stamina: number
    currentActionId: string | null
    blocking: boolean
    parrying: boolean
    hitstunRemaining: number
    position: [number, number, number]
  }>
}

export function create_default_test_obstacles (): TestScenarioObstacle[] {
  return [
    {
      obstacleId: 'obs_floor',
      label: 'Test Floor',
      kind: 'ground-plane',
      position: [0, -0.05, 0],
      size: [30, 0.1, 30],
      rotationEulerRad: [0, 0, 0]
    },
    {
      obstacleId: 'obs_ramp',
      label: 'Diagnostic Ramp',
      kind: 'ramp',
      position: [3.2, 0.25, 0],
      size: [3.0, 0.2, 2.4],
      rotationEulerRad: [0, 0, 0.22]
    },
    {
      obstacleId: 'obs_step',
      label: 'Diagnostic Step',
      kind: 'step',
      position: [-2.8, 0.12, 0],
      size: [1.6, 0.24, 2.2],
      rotationEulerRad: [0, 0, 0]
    }
  ]
}

/**
 * Coordinates interactive Playtest and deterministic Replay over a shared MotionRuntime.
 */
export class PlaytestRunner {
  public readonly runtime: MotionRuntime
  private initialSnapshot: ReplaySnapshot | null = null
  private recordedFrames: ReplayInputFrame[] = []
  private isRecording: boolean = false
  private isReplaying: boolean = false
  private replayCursor: number = 0
  private readonly targetBehaviors = new Map<string, { behavior: TargetBehaviorType, scriptedActionIds: string[] }>()
  public readonly recentCombatEvents: ResolvedCombatEvent[] = []

  constructor (runtime: MotionRuntime) {
    this.runtime = runtime
  }

  public setup_scenario (scenario: TestScenario, actorConfigs: RuntimeActorConfig[]): void {
    this.runtime.clear_actors()
    this.targetBehaviors.clear()
    this.recentCombatEvents.length = 0

    for (const cfg of actorConfigs) {
      this.runtime.add_actor(cfg)
      const scenarioActor = scenario.actors.find((a) => a.actorId === cfg.actorId)
      if (scenarioActor !== undefined && scenarioActor.behavior !== 'player-controlled') {
        this.targetBehaviors.set(cfg.actorId, {
          behavior: scenarioActor.behavior,
          scriptedActionIds: scenarioActor.scriptedActionIds ?? []
        })
      }
    }

    this.runtime.clock.reset()
    this.runtime.clock.mode = 'playtest'
    this.initialSnapshot = this.runtime.capture_snapshot()
    this.recordedFrames = []
    this.isRecording = false
    this.isReplaying = false
    this.replayCursor = 0
  }

  public start_recording (): void {
    this.initialSnapshot = this.runtime.capture_snapshot()
    this.recordedFrames = []
    this.isRecording = true
    this.isReplaying = false
    this.runtime.clock.mode = 'playtest'
  }

  public stop_recording (): ReplayInputFrame[] {
    this.isRecording = false
    return [...this.recordedFrames]
  }

  public get_recorded_frames (): ReplayInputFrame[] {
    return [...this.recordedFrames]
  }

  public get_initial_snapshot (): ReplaySnapshot | null {
    return this.initialSnapshot
  }

  public start_replay (frames?: ReplayInputFrame[], snapshot?: ReplaySnapshot): void {
    const snap = snapshot ?? this.initialSnapshot
    if (snap === null) {
      throw new Error('Cannot start replay without an initial snapshot.')
    }
    if (frames !== undefined) {
      this.recordedFrames = [...frames]
    }
    this.runtime.restore_snapshot(snap)
    this.runtime.clock.mode = 'replay'
    this.isRecording = false
    this.isReplaying = true
    this.replayCursor = 0
  }

  public reset_scenario (): void {
    if (this.initialSnapshot !== null) {
      this.runtime.restore_snapshot(this.initialSnapshot)
    } else {
      this.runtime.clock.reset()
    }
    this.recentCombatEvents.length = 0
    this.isReplaying = false
    this.replayCursor = 0
    this.runtime.clock.mode = 'playtest'
  }

  public submit_player_input (input: Omit<ReplayInputFrame, 'tick'>): void {
    const frame: ReplayInputFrame = {
      ...input,
      tick: this.runtime.clock.tick + 1
    }
    if (!this.isReplaying) {
      this.runtime.submit_input(frame)
      if (this.isRecording) {
        this.recordedFrames.push(frame)
      }
    }
  }

  public step_once (): RuntimeTickSummary {
    this.prepare_next_tick_inputs()
    const summary = this.runtime.step_fixed_tick()
    this.record_tick_events(summary)
    return summary
  }

  public advance_live (realDeltaSeconds: number): RuntimeTickSummary[] {
    if (this.runtime.clock.paused || this.runtime.clock.mode === 'inspect') {
      return []
    }
    this.prepare_next_tick_inputs()
    const summaries = this.runtime.advance_live(realDeltaSeconds)
    for (const s of summaries) {
      this.record_tick_events(s)
    }
    return summaries
  }

  public set_target_behavior (actorId: string, behavior: TargetBehaviorType, scriptedActionIds: string[] = []): void {
    this.targetBehaviors.set(actorId, { behavior, scriptedActionIds })
  }

  public get_diagnostics (): DiagnosticOverlayData {
    const plantedAnchors: DiagnosticOverlayData['plantedAnchors'] = []
    const actorSummaries: DiagnosticOverlayData['actorSummaries'] = []

    for (const actor of this.runtime.list_actors()) {
      for (const [limbId, anchor] of actor.groundingSolver.get_anchors().entries()) {
        plantedAnchors.push({
          actorId: actor.actorId,
          limbId,
          position: [anchor.worldPosition.x, anchor.worldPosition.y, anchor.worldPosition.z]
        })
      }
      actorSummaries.push({
        actorId: actor.actorId,
        health: actor.combatState.health,
        stamina: actor.combatState.stamina,
        currentActionId: actor.combatState.currentActionId,
        blocking: actor.combatState.blocking,
        parrying: actor.combatState.parryingRemaining > 0,
        hitstunRemaining: actor.combatState.hitstunRemaining,
        position: [actor.position.x, actor.position.y, actor.position.z]
      })
    }

    const traceSamples = this.runtime.traceEvaluator.lastVisualSamples.map((s) => ({
      center: [s.center.x, s.center.y, s.center.z] as [number, number, number],
      radius: s.radius,
      hit: s.hit
    }))

    return { plantedAnchors, traceSamples, actorSummaries }
  }

  private prepare_next_tick_inputs (): void {
    const nextTick = this.runtime.clock.tick + 1

    if (this.isReplaying) {
      while (this.replayCursor < this.recordedFrames.length && this.recordedFrames[this.replayCursor].tick <= nextTick) {
        const frame = this.recordedFrames[this.replayCursor]
        if (frame.tick === nextTick) {
          this.runtime.submit_input(frame)
        }
        this.replayCursor++
      }
      return
    }

    // Generate deterministic scripted target behaviors when no manual override is queued
    for (const [actorId, cfg] of this.targetBehaviors.entries()) {
      if (this.runtime.has_pending_input(actorId)) continue
      const actor = this.runtime.get_actor(actorId)
      if (actor === undefined) continue

      const frame: ReplayInputFrame = {
        tick: nextTick,
        actorId,
        moveInput: [0, 0],
        turnInput: 0,
        actionTriggerId: null,
        blocking: false,
        parryPressed: false
      }

      if (cfg.behavior === 'crossing') {
        const phase = Math.sin(this.runtime.clock.simulationTime * 1.8)
        frame.moveInput = [phase >= 0 ? 1 : -1, 0]
      } else if (cfg.behavior === 'blocking') {
        frame.blocking = true
      } else if (cfg.behavior === 'scripted-attack') {
        const player = this.runtime.list_actors().find((a) => a.config.team === 'player')
        if (player !== undefined) {
          const toPlayer = new Vector3().subVectors(player.position, actor.position)
          actor.yawRadians = Math.atan2(toPlayer.x, toPlayer.z)
        }
        if (nextTick % 75 === 10 && cfg.scriptedActionIds.length > 0) {
          frame.actionTriggerId = cfg.scriptedActionIds[0]
        }
      }

      this.runtime.submit_input(frame)
      if (this.isRecording) {
        this.recordedFrames.push(frame)
      }
    }
  }

  private record_tick_events (summary: RuntimeTickSummary): void {
    for (const ev of summary.combatEvents) {
      if (ev.outcome === 'deduplicated') continue
      this.recentCombatEvents.push(ev)
      if (this.recentCombatEvents.length > 40) {
        this.recentCombatEvents.shift()
      }
    }
  }
}
