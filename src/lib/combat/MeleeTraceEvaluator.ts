import { Matrix4, Quaternion, type Skeleton, Vector3 } from 'three'
import {
  type ActionDefinition,
  type HurtboxDefinition,
  type TraceDefinition,
  type TraceRepeatPolicy
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { type WorldQueryProvider } from '../world/WorldCollisionBackend.ts'
import { type CombatActorState } from './ActionStateMachine.ts'
import { type EquipmentManager } from './EquipmentManager.ts'

export interface TraceSegmentSample {
  startPos: Vector3
  endPos: Vector3
  orientation: Quaternion
}

export interface TraceActorView {
  actorId: string
  team: 'player' | 'enemy'
  position: Vector3
  forward: Vector3
  skeleton: Skeleton
  registry: RigIdentityRegistry
  equipment: EquipmentManager
  hurtboxes: HurtboxDefinition[]
  traces: TraceDefinition[]
  actions: ActionDefinition[]
  combatState: CombatActorState
  rootMatrix: Matrix4
}

export interface TraceCandidateContact {
  toi: number
  attackerActorId: string
  victimActorId: string
  actionId: string
  strikeGroupId: string
  traceId: string
  hurtboxId: string
  sampleIndex?: number
  substepIndex?: number
  hitPoint: Vector3
  hitNormal: Vector3
  damage: number
  hitstunDuration: number
  knockbackImpulse: Vector3
  reactionClipId: string | null
  interruptionPriority: number
  repeatPolicy: TraceRepeatPolicy
  rearmIntervalSeconds: number
  damageMultiplier: number
  defenseRouting: HurtboxDefinition['defenseRouting']
}

export interface TraceVisualSample {
  center: Vector3
  radius: number
  hit: boolean
}

function closest_point_on_segment (p: Vector3, a: Vector3, b: Vector3): Vector3 {
  const ab = new Vector3().subVectors(b, a)
  const lenSq = ab.lengthSq()
  if (lenSq < 1e-10) return a.clone()
  const t = Math.max(0, Math.min(1, new Vector3().subVectors(p, a).dot(ab) / lenSq))
  return a.clone().addScaledVector(ab, t)
}

function segment_segment_distance (
  a0: Vector3,
  a1: Vector3,
  b0: Vector3,
  b1: Vector3
): { distance: number, pointA: Vector3, pointB: Vector3 } {
  const u = new Vector3().subVectors(a1, a0)
  const v = new Vector3().subVectors(b1, b0)
  const w = new Vector3().subVectors(a0, b0)
  const a = u.dot(u)
  const b = u.dot(v)
  const c = v.dot(v)
  const d = u.dot(w)
  const e = v.dot(w)
  const D = a * c - b * b

  let sc: number
  let tc: number
  if (D < 1e-8) {
    sc = 0
    tc = b > c ? d / b : e / c
    if (!Number.isFinite(tc)) tc = 0
  } else {
    sc = (b * e - c * d) / D
    tc = (a * e - b * d) / D
  }
  sc = Math.max(0, Math.min(1, sc))
  tc = Math.max(0, Math.min(1, tc))

  const pointA = a0.clone().addScaledVector(u, sc)
  const pointB = b0.clone().addScaledVector(v, tc)
  return { distance: pointA.distanceTo(pointB), pointA, pointB }
}

/**
 * Evaluates swept melee traces across active strike intervals using immutable pose
 * history snapshots and adaptive temporal arc subdivision (guarding Rapier's straight-line
 * sweep limitation and catching sub-frame activations without re-running stateful solvers).
 */
export class MeleeTraceEvaluator {
  private readonly prevSegments = new Map<string, TraceSegmentSample>()
  private readonly prevHurtboxes = new Map<string, { start: Vector3, end: Vector3 }>()
  public readonly lastVisualSamples: TraceVisualSample[] = []

  public reset_history (actorId?: string): void {
    if (actorId === undefined) {
      this.prevSegments.clear()
      this.prevHurtboxes.clear()
      this.lastVisualSamples.length = 0
      return
    }
    for (const key of Array.from(this.prevSegments.keys())) {
      if (key.startsWith(`${actorId}::`)) this.prevSegments.delete(key)
    }
    for (const key of Array.from(this.prevHurtboxes.keys())) {
      if (key.startsWith(`${actorId}::`)) this.prevHurtboxes.delete(key)
    }
  }

  public evaluate_traces (
    actors: TraceActorView[],
    world: WorldQueryProvider
  ): TraceCandidateContact[] {
    this.lastVisualSamples.length = 0
    const candidates: TraceCandidateContact[] = []

    // Snapshot current hurtbox world shapes once before sweeping
    const currentHurtboxes = new Map<string, {
      actor: TraceActorView
      def: HurtboxDefinition
      currStart: Vector3
      currEnd: Vector3
      prevStart: Vector3
      prevEnd: Vector3
    }>()

    for (const actor of actors) {
      for (const hb of actor.hurtboxes) {
        const key = `${actor.actorId}::${hb.hurtboxId}`
        const curr = this.resolve_hurtbox_world(actor, hb)
        const prev = this.prevHurtboxes.get(key) ?? curr
        currentHurtboxes.set(key, {
          actor,
          def: hb,
          currStart: curr.start,
          currEnd: curr.end,
          prevStart: prev.start.clone(),
          prevEnd: prev.end.clone()
        })
        this.prevHurtboxes.set(key, { start: curr.start.clone(), end: curr.end.clone() })
      }
    }

    for (const attacker of actors) {
      const state = attacker.combatState
      if (state.currentActionId === null || state.activeStrikeWindows.length === 0) {
        // Clear previous segments for inactive traces so next activation starts cleanly
        for (const tr of attacker.traces) {
          this.prevSegments.delete(`${attacker.actorId}::${tr.traceId}`)
        }
        continue
      }

      const actionDef = attacker.actions.find((a) => a.actionId === state.currentActionId)
      if (actionDef === undefined) continue

      for (const win of state.activeStrikeWindows) {
        const traceDef = attacker.traces.find((t) => t.traceId === win.traceId)
        if (traceDef === undefined) continue

        const segKey = `${attacker.actorId}::${traceDef.traceId}`
        const currSeg = this.resolve_trace_segment(attacker, traceDef)
        if (currSeg === null) continue

        const prevSeg = this.prevSegments.get(segKey) ?? currSeg
        this.prevSegments.set(segKey, {
          startPos: currSeg.startPos.clone(),
          endPos: currSeg.endPos.clone(),
          orientation: currSeg.orientation.clone()
        })

        // Compute adaptive temporal substeps from tip sweep distance and angular swing
        const tipDist = prevSeg.endPos.distanceTo(currSeg.endPos)
        const prevDir = new Vector3().subVectors(prevSeg.endPos, prevSeg.startPos).normalize()
        const currDir = new Vector3().subVectors(currSeg.endPos, currSeg.startPos).normalize()
        const swingAngle = prevDir.lengthSq() > 0 && currDir.lengthSq() > 0
          ? Math.acos(Math.max(-1, Math.min(1, prevDir.dot(currDir))))
          : 0

        const angularSteps = Math.ceil(swingAngle / Math.max(0.05, traceDef.maxArcAngleRadians))
        const linearSteps = Math.ceil(tipDist / Math.max(0.05, traceDef.radiusMeters * 1.25))
        const substeps = Math.max(1, Math.min(traceDef.maxTemporalSubsteps, Math.max(angularSteps, linearSteps)))
        const spatialCount = Math.max(1, traceDef.spatialSamples)

        for (let stepIdx = 0; stepIdx < substeps; stepIdx++) {
          const u0 = stepIdx / substeps
          const u1 = (stepIdx + 1) / substeps

          const a0 = new Vector3().lerpVectors(prevSeg.startPos, currSeg.startPos, u0)
          const b0 = new Vector3().lerpVectors(prevSeg.endPos, currSeg.endPos, u0)
          const a1 = new Vector3().lerpVectors(prevSeg.startPos, currSeg.startPos, u1)
          const b1 = new Vector3().lerpVectors(prevSeg.endPos, currSeg.endPos, u1)

          for (let s = 0; s < spatialCount; s++) {
            const alpha = spatialCount === 1 ? 0.5 : s / (spatialCount - 1)
            const sampleStart = new Vector3().lerpVectors(a0, b0, alpha)
            const sampleEnd = new Vector3().lerpVectors(a1, b1, alpha)
            const sampleMid = new Vector3().lerpVectors(sampleStart, sampleEnd, 0.5)

            let sampleHit = false

            for (const hbEntry of currentHurtboxes.values()) {
              const victim = hbEntry.actor
              if (victim.actorId === attacker.actorId) continue
              if (victim.team === attacker.team) continue
              if (victim.combatState.health <= 0) continue
              if (victim.combatState.invulnerableRemaining > 0) continue

              // Interpolate moving target hurtbox over same temporal sub-interval [u0, u1]
              const hbStart = new Vector3().lerpVectors(hbEntry.prevStart, hbEntry.currStart, (u0 + u1) * 0.5)
              const hbEnd = new Vector3().lerpVectors(hbEntry.prevEnd, hbEntry.currEnd, (u0 + u1) * 0.5)

              const { distance, pointA, pointB } = segment_segment_distance(
                sampleStart,
                sampleEnd,
                hbStart,
                hbEnd
              )

              const combinedRadius = traceDef.radiusMeters + hbEntry.def.radiusMeters
              if (distance <= combinedRadius) {
                // Optional environment occlusion check between blade sample and hurtbox
                if (traceDef.respectEnvironmentOcclusion) {
                  const toTarget = new Vector3().subVectors(pointB, pointA)
                  const dist = toTarget.length()
                  if (dist > 1e-4) {
                    const occl = world.raycast(pointA, toTarget, dist)
                    if (occl.hit && occl.distance < dist - 0.02) {
                      continue
                    }
                  }
                }

                sampleHit = true
                const hitNormal = new Vector3().subVectors(pointA, pointB)
                if (hitNormal.lengthSq() > 1e-8) hitNormal.normalize()
                else hitNormal.set(0, 1, 0)

                const kb = new Vector3(...actionDef.knockbackImpulse)
                  .applyAxisAngle(new Vector3(0, 1, 0), Math.atan2(attacker.forward.x, attacker.forward.z))

                candidates.push({
                  toi: (u0 + u1) * 0.5,
                  attackerActorId: attacker.actorId,
                  victimActorId: victim.actorId,
                  actionId: actionDef.actionId,
                  strikeGroupId: win.strikeGroupId,
                  traceId: traceDef.traceId,
                  hurtboxId: hbEntry.def.hurtboxId,
                  sampleIndex: s,
                  substepIndex: stepIdx,
                  hitPoint: closest_point_on_segment(pointB, sampleStart, sampleEnd),
                  hitNormal,
                  damage: actionDef.damage,
                  hitstunDuration: actionDef.hitstunDuration,
                  knockbackImpulse: kb,
                  reactionClipId: actionDef.reactionClipId ?? null,
                  interruptionPriority: actionDef.interruptionPriority,
                  repeatPolicy: traceDef.repeatPolicy,
                  rearmIntervalSeconds: traceDef.rearmIntervalSeconds,
                  damageMultiplier: hbEntry.def.damageMultiplier,
                  defenseRouting: hbEntry.def.defenseRouting
                })
              }
            }

            this.lastVisualSamples.push({
              center: sampleMid,
              radius: traceDef.radiusMeters,
              hit: sampleHit
            })
          }
        }
      }
    }

    return candidates
  }

  private resolve_trace_segment (actor: TraceActorView, trace: TraceDefinition): TraceSegmentSample | null {
    const start = actor.equipment.resolve_anchor_world(
      trace.startAnchorId,
      actor.skeleton,
      actor.registry,
      actor.rootMatrix
    )
    const end = actor.equipment.resolve_anchor_world(
      trace.endAnchorId,
      actor.skeleton,
      actor.registry,
      actor.rootMatrix
    )
    if (start === null || end === null) return null
    return {
      startPos: start.position,
      endPos: end.position,
      orientation: start.quaternion
    }
  }

  private resolve_hurtbox_world (actor: TraceActorView, hb: HurtboxDefinition): { start: Vector3, end: Vector3 } {
    const bone = actor.registry.get_bone_by_id(hb.boneId)
    const mat = bone !== undefined
      ? (bone.parent === null ? new Matrix4().multiplyMatrices(actor.rootMatrix, bone.matrix) : bone.matrixWorld)
      : actor.rootMatrix

    const start = new Vector3(...hb.localOffset).applyMatrix4(mat)
    const end = hb.localEndOffset !== undefined
      ? new Vector3(...hb.localEndOffset).applyMatrix4(mat)
      : start.clone()

    return { start, end }
  }
}
