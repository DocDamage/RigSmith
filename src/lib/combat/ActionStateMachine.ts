import { interval_intersects_window } from '../motion-runtime/MotionClock.ts'
import {
  type ActionDefinition,
  type ActionWindow,
  type CombatProfile
} from '../project/ProjectSchema.ts'

export interface ActionStepInput {
  triggerActionId: string | null
  blocking: boolean
  parryPressed: boolean
}

export interface CombatActorState {
  actorId: string
  health: number
  maxHealth: number
  stamina: number
  maxStamina: number
  hitstunRemaining: number
  invulnerableRemaining: number
  blocking: boolean
  parryingRemaining: number
  currentActionId: string | null
  actionTime: number
  prevActionTime: number
  bufferedActionId: string | null
  reactionClipId: string | null
  interruptedThisTick: boolean
  parriedThisTick: boolean
  activeStrikeWindows: ActionWindow[]
  hitLedger: Map<string, number>
}

export interface ActionTransitionEvent {
  type: 'started' | 'combo-transition' | 'completed' | 'interrupted' | 'parry-started'
  actorId: string
  fromActionId: string | null
  toActionId: string | null
}

/**
 * Executes actions, combo input buffers, transition windows, directional block,
 * timed parry, hitstun, and interruption cleanup.
 */
export class ActionStateMachine {
  public static create_initial_state (actorId: string, profile: CombatProfile): CombatActorState {
    return {
      actorId,
      health: profile.maxHealth,
      maxHealth: profile.maxHealth,
      stamina: profile.maxStamina,
      maxStamina: profile.maxStamina,
      hitstunRemaining: 0,
      invulnerableRemaining: 0,
      blocking: false,
      parryingRemaining: 0,
      currentActionId: null,
      actionTime: 0,
      prevActionTime: 0,
      bufferedActionId: null,
      reactionClipId: null,
      interruptedThisTick: false,
      parriedThisTick: false,
      activeStrikeWindows: [],
      hitLedger: new Map()
    }
  }

  public static step_actor (
    state: CombatActorState,
    profile: CombatProfile,
    input: ActionStepInput,
    dt: number
  ): ActionTransitionEvent[] {
    const events: ActionTransitionEvent[] = []
    state.interruptedThisTick = false
    state.parriedThisTick = false

    // Decay timers
    if (state.hitstunRemaining > 0) {
      state.hitstunRemaining = Math.max(0, state.hitstunRemaining - dt)
      if (state.hitstunRemaining === 0) {
        state.reactionClipId = null
      }
    }
    if (state.invulnerableRemaining > 0) {
      state.invulnerableRemaining = Math.max(0, state.invulnerableRemaining - dt)
    }
    if (state.parryingRemaining > 0) {
      state.parryingRemaining = Math.max(0, state.parryingRemaining - dt)
    }

    // Regenerate stamina when idle or not actively swinging
    if (state.currentActionId === null && state.hitstunRemaining <= 0) {
      state.stamina = Math.min(state.maxStamina, state.stamina + profile.staminaRegenPerSecond * dt)
    }

    // Dead or stunned actors cannot initiate or continue attacks
    if (state.health <= 0 || state.hitstunRemaining > 0) {
      if (state.currentActionId !== null) {
        const closed = state.currentActionId
        state.currentActionId = null
        state.activeStrikeWindows = []
        state.bufferedActionId = null
        events.push({ type: 'interrupted', actorId: state.actorId, fromActionId: closed, toActionId: null })
      }
      state.blocking = false
      return events
    }

    // Buffer new action triggers
    if (input.triggerActionId !== null) {
      state.bufferedActionId = input.triggerActionId
    }

    // Blocking & timed parry when idle (or via action windows)
    if (state.currentActionId === null) {
      state.blocking = input.blocking
      if (input.parryPressed && state.parryingRemaining <= 0) {
        state.parryingRemaining = 0.22
        events.push({ type: 'parry-started', actorId: state.actorId, fromActionId: null, toActionId: null })
      }
    } else {
      state.blocking = false
    }

    const actionsById = new Map<string, ActionDefinition>(
      profile.actions.map((a) => [a.actionId, a])
    )

    // Start new action from idle if buffered
    if (state.currentActionId === null && state.bufferedActionId !== null) {
      const nextDef = actionsById.get(state.bufferedActionId)
      state.bufferedActionId = null
      if (nextDef !== undefined && state.stamina >= nextDef.staminaCost) {
        state.stamina -= nextDef.staminaCost
        state.currentActionId = nextDef.actionId
        state.prevActionTime = 0
        state.actionTime = 0
        events.push({
          type: 'started',
          actorId: state.actorId,
          fromActionId: null,
          toActionId: nextDef.actionId
        })
      }
    }

    // Advance active action clock & evaluate crossed transition/strike windows
    if (state.currentActionId !== null) {
      const currDef = actionsById.get(state.currentActionId)
      if (currDef === undefined) {
        state.currentActionId = null
        state.activeStrikeWindows = []
        return events
      }

      const prevT = state.actionTime
      const nextT = prevT + dt * currDef.playbackRate
      state.prevActionTime = prevT
      state.actionTime = nextT

      // Check directional block/parry/invuln windows on the action itself
      if (currDef.blockWindow !== undefined &&
          interval_intersects_window(prevT, nextT, currDef.blockWindow.startTime, currDef.blockWindow.endTime)) {
        state.blocking = true
      }
      if (currDef.parryWindow !== undefined &&
          interval_intersects_window(prevT, nextT, currDef.parryWindow.startTime, currDef.parryWindow.endTime)) {
        state.parryingRemaining = Math.max(state.parryingRemaining, dt)
      }
      for (const inv of currDef.invulnerabilityWindows) {
        if (interval_intersects_window(prevT, nextT, inv.startTime, inv.endTime)) {
          state.invulnerableRemaining = Math.max(state.invulnerableRemaining, dt)
        }
      }

      // Check combo transition window before collecting active strikes
      if (state.bufferedActionId !== null) {
        const nextActionId = state.bufferedActionId
        const matchingTransition = currDef.transitionWindows.find((tw) =>
          tw.targetActionIds.includes(nextActionId) &&
          interval_intersects_window(prevT, nextT, tw.startTime, tw.endTime)
        )
        const nextDef = actionsById.get(nextActionId)
        if (matchingTransition !== undefined && nextDef !== undefined && state.stamina >= nextDef.staminaCost) {
          if (matchingTransition.consumeBufferedInput) {
            state.bufferedActionId = null
          }
          const prevActionId = state.currentActionId
          state.stamina -= nextDef.staminaCost
          state.currentActionId = nextDef.actionId
          state.prevActionTime = 0
          state.actionTime = 0
          state.activeStrikeWindows = []
          // Clear hit ledger entries for closed strike groups so next combo swing can hit
          for (const w of currDef.activeTraceWindows) {
            for (const key of Array.from(state.hitLedger.keys())) {
              if (key.startsWith(`${w.strikeGroupId}::`)) {
                state.hitLedger.delete(key)
              }
            }
          }
          events.push({
            type: 'combo-transition',
            actorId: state.actorId,
            fromActionId: prevActionId,
            toActionId: nextDef.actionId
          })
          return events
        }
      }

      // Active strike windows intersected in [prevT, nextT]
      state.activeStrikeWindows = currDef.activeTraceWindows.filter((w) =>
        interval_intersects_window(prevT, nextT, w.startTime, w.endTime)
      )

      // Action completion
      if (nextT >= currDef.totalDuration) {
        const finishedId = currDef.actionId
        state.currentActionId = null
        state.actionTime = 0
        state.prevActionTime = 0
        state.activeStrikeWindows = []
        for (const w of currDef.activeTraceWindows) {
          for (const key of Array.from(state.hitLedger.keys())) {
            if (key.startsWith(`${w.strikeGroupId}::`)) {
              state.hitLedger.delete(key)
            }
          }
        }
        events.push({
          type: 'completed',
          actorId: state.actorId,
          fromActionId: finishedId,
          toActionId: null
        })
      }
    } else {
      state.activeStrikeWindows = []
    }

    return events
  }

  public static interrupt_actor (
    state: CombatActorState,
    hitstunDuration: number,
    reactionClipId: string | null
  ): void {
    state.currentActionId = null
    state.actionTime = 0
    state.prevActionTime = 0
    state.activeStrikeWindows = []
    state.bufferedActionId = null
    state.blocking = false
    state.parryingRemaining = 0
    state.interruptedThisTick = true
    state.hitstunRemaining = Math.max(state.hitstunRemaining, hitstunDuration)
    state.reactionClipId = reactionClipId
  }
}
