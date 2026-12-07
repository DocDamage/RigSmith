import { Vector3 } from 'three'
import { type CombatProfile } from '../project/ProjectSchema.ts'
import { ActionStateMachine, type CombatActorState } from './ActionStateMachine.ts'
import { type TraceCandidateContact } from './MeleeTraceEvaluator.ts'

export interface ResolvedCombatEvent {
  outcome: 'hit' | 'blocked' | 'parried' | 'suppressed-by-cancel' | 'deduplicated'
  toi: number
  attackerActorId: string
  victimActorId: string
  actionId: string
  strikeGroupId: string
  hurtboxId: string
  traceId?: string
  sampleIndex?: number
  substepIndex?: number
  reason?: string
  damageApplied: number
  hitPoint: [number, number, number]
}

export interface CombatActorHandle {
  actorId: string
  position: Vector3
  forward: Vector3
  profile: CombatProfile
  state: CombatActorState
  velocity: Vector3
}

/**
 * Single authoritative hit resolver:
 * 1. Captures all candidate contacts before mutating actors.
 * 2. Sorts deterministically by time-of-impact + stable identifiers.
 * 3. Revalidates each candidate against authoritative live state (parry, death, interruption)
 *    so canceled actions suppress later candidates in the same tick.
 * 4. Deduplicates hits by strike group + repeat policy.
 */
export class CombatResolver {
  public static resolve_tick (
    candidates: TraceCandidateContact[],
    actorsById: Map<string, CombatActorHandle>,
    simulationTime: number
  ): ResolvedCombatEvent[] {
    if (candidates.length === 0) {
      return []
    }

    // Deterministic ordering: TOI ascending, then higher interruptionPriority, then stable IDs
    const ordered = [...candidates].sort((a, b) => {
      if (Math.abs(a.toi - b.toi) > 1e-6) return a.toi - b.toi
      if (a.interruptionPriority !== b.interruptionPriority) {
        return b.interruptionPriority - a.interruptionPriority
      }
      if (a.attackerActorId !== b.attackerActorId) {
        return a.attackerActorId < b.attackerActorId ? -1 : 1
      }
      if (a.victimActorId !== b.victimActorId) {
        return a.victimActorId < b.victimActorId ? -1 : 1
      }
      return a.hurtboxId < b.hurtboxId ? -1 : 1
    })

    const results: ResolvedCombatEvent[] = []

    for (const c of ordered) {
      const attacker = actorsById.get(c.attackerActorId)
      const victim = actorsById.get(c.victimActorId)
      if (attacker === undefined || victim === undefined) continue

      // Revalidate attacker: if parried/interrupted/killed earlier in this tick, suppress!
      if (
        attacker.state.health <= 0 ||
        attacker.state.interruptedThisTick ||
        attacker.state.parriedThisTick ||
        attacker.state.currentActionId !== c.actionId
      ) {
        results.push({
          outcome: 'suppressed-by-cancel',
          toi: c.toi,
          attackerActorId: c.attackerActorId,
          victimActorId: c.victimActorId,
          actionId: c.actionId,
          strikeGroupId: c.strikeGroupId,
          hurtboxId: c.hurtboxId,
          traceId: c.traceId,
          sampleIndex: c.sampleIndex,
          substepIndex: c.substepIndex,
          reason: 'Suppressed: attacker action was interrupted, parried, or canceled earlier in the same tick.',
          damageApplied: 0,
          hitPoint: [c.hitPoint.x, c.hitPoint.y, c.hitPoint.z]
        })
        continue
      }

      if (victim.state.health <= 0 || victim.state.invulnerableRemaining > 0) {
        continue
      }

      // Deduplicate according to repeat policy
      const ledgerKey = c.repeatPolicy === 'per-window'
        ? `${c.strikeGroupId}::${c.traceId}::${c.victimActorId}`
        : `${c.strikeGroupId}::${c.victimActorId}`

      const lastHitTime = attacker.state.hitLedger.get(ledgerKey)
      if (lastHitTime !== undefined) {
        if (c.repeatPolicy !== 'rearm-interval' || (simulationTime - lastHitTime) < c.rearmIntervalSeconds) {
          results.push({
            outcome: 'deduplicated',
            toi: c.toi,
            attackerActorId: c.attackerActorId,
            victimActorId: c.victimActorId,
            actionId: c.actionId,
            strikeGroupId: c.strikeGroupId,
            hurtboxId: c.hurtboxId,
            traceId: c.traceId,
            sampleIndex: c.sampleIndex,
            substepIndex: c.substepIndex,
            reason: `Ignored: victim already hit in strike group "${c.strikeGroupId}" (policy=${c.repeatPolicy}).`,
            damageApplied: 0,
            hitPoint: [c.hitPoint.x, c.hitPoint.y, c.hitPoint.z]
          })
          continue
        }
      }

      // Check directional block / timed parry facing attacker
      const toAttacker = new Vector3().subVectors(attacker.position, victim.position)
      toAttacker.y = 0
      const facingAttacker = toAttacker.lengthSq() < 1e-6 ||
        victim.forward.clone().setY(0).normalize().dot(toAttacker.normalize()) > 0.25

      if (facingAttacker && victim.state.parryingRemaining > 0) {
        attacker.state.hitLedger.set(ledgerKey, simulationTime)
        attacker.state.parriedThisTick = true
        ActionStateMachine.interrupt_actor(attacker.state, 0.45, attacker.profile.defaultReactionClipId ?? null)
        results.push({
          outcome: 'parried',
          toi: c.toi,
          attackerActorId: c.attackerActorId,
          victimActorId: c.victimActorId,
          actionId: c.actionId,
          strikeGroupId: c.strikeGroupId,
          hurtboxId: c.hurtboxId,
          traceId: c.traceId,
          sampleIndex: c.sampleIndex,
          substepIndex: c.substepIndex,
          reason: `Parried by ${victim.actorId} (timed parry active); attacker interrupted.`,
          damageApplied: 0,
          hitPoint: [c.hitPoint.x, c.hitPoint.y, c.hitPoint.z]
        })
        continue
      }

      if (facingAttacker && victim.state.blocking) {
        attacker.state.hitLedger.set(ledgerKey, simulationTime)
        const chipDamage = Number((c.damage * 0.2 * c.damageMultiplier).toFixed(2))
        victim.state.health = Math.max(0, victim.state.health - chipDamage)
        victim.velocity.addScaledVector(c.knockbackImpulse, 0.35)
        results.push({
          outcome: 'blocked',
          toi: c.toi,
          attackerActorId: c.attackerActorId,
          victimActorId: c.victimActorId,
          actionId: c.actionId,
          strikeGroupId: c.strikeGroupId,
          hurtboxId: c.hurtboxId,
          traceId: c.traceId,
          sampleIndex: c.sampleIndex,
          substepIndex: c.substepIndex,
          reason: `Blocked by ${victim.actorId} directional guard (20% chip damage=${chipDamage}).`,
          damageApplied: chipDamage,
          hitPoint: [c.hitPoint.x, c.hitPoint.y, c.hitPoint.z]
        })
        continue
      }

      // Simultaneous trade policy: if victim is mid-higher-priority swing and policy forbids trades,
      // check priority unless victim already swung earlier
      if (
        victim.profile.simultaneousTradePolicy === 'higher-priority-wins' &&
        victim.state.currentActionId !== null
      ) {
        const victimAction = victim.profile.actions.find((a) => a.actionId === victim.state.currentActionId)
        if (victimAction !== undefined && victimAction.interruptionPriority > c.interruptionPriority) {
          results.push({
            outcome: 'suppressed-by-cancel',
            toi: c.toi,
            attackerActorId: c.attackerActorId,
            victimActorId: c.victimActorId,
            actionId: c.actionId,
            strikeGroupId: c.strikeGroupId,
            hurtboxId: c.hurtboxId,
            traceId: c.traceId,
            sampleIndex: c.sampleIndex,
            substepIndex: c.substepIndex,
            reason: `Suppressed by simultaneousTradePolicy (victim priority ${victimAction.interruptionPriority} > ${c.interruptionPriority}).`,
            damageApplied: 0,
            hitPoint: [c.hitPoint.x, c.hitPoint.y, c.hitPoint.z]
          })
          continue
        }
      }

      // Apply full hit
      attacker.state.hitLedger.set(ledgerKey, simulationTime)
      const appliedDamage = Number((c.damage * c.damageMultiplier).toFixed(2))
      victim.state.health = Math.max(0, victim.state.health - appliedDamage)
      victim.velocity.add(c.knockbackImpulse)
      ActionStateMachine.interrupt_actor(
        victim.state,
        c.hitstunDuration,
        c.reactionClipId ?? victim.profile.defaultReactionClipId ?? null
      )

      results.push({
        outcome: 'hit',
        toi: c.toi,
        attackerActorId: c.attackerActorId,
        victimActorId: c.victimActorId,
        actionId: c.actionId,
        strikeGroupId: c.strikeGroupId,
        hurtboxId: c.hurtboxId,
        traceId: c.traceId,
        sampleIndex: c.sampleIndex,
        substepIndex: c.substepIndex,
        reason: `Hit ${c.hurtboxId} via trace "${c.traceId}" sample #${c.sampleIndex ?? 0} substep #${c.substepIndex ?? 0} for ${appliedDamage} dmg.`,
        damageApplied: appliedDamage,
        hitPoint: [c.hitPoint.x, c.hitPoint.y, c.hitPoint.z]
      })
    }

    return results
  }
}
