import { type AnimationClip, Vector3 } from 'three'
import {
  type ActionDefinition,
  type AttachmentAnchor,
  type CombatProfile
} from '../project/ProjectSchema.ts'
import { type ResolvedCombatEvent } from './CombatResolver.ts'

export type CombatTransitionCondition = 'input-buffered' | 'on-hit' | 'on-block' | 'always'

export interface CombatGraphNode {
  nodeId: string
  actionId: string
  label: string
  kind: 'idle' | 'attack' | 'combo' | 'finisher' | 'defense'
  x: number
  y: number
  clipId: string
  playbackRate: number
  startupDuration: number
  activeStart: number
  activeEnd: number
  totalDuration: number
  damage: number
  staminaCost: number
  interruptionPriority: number
  traceId: string
}

export interface CombatGraphEdge {
  edgeId: string
  fromNodeId: string
  toNodeId: string
  windowStart: number
  windowEnd: number
  condition: CombatTransitionCondition
  consumeBufferedInput: boolean
  cancelPriority: number
}

export interface CombatGraphDocument {
  graphId: string
  profileId: string
  entryNodeId: string
  nodes: CombatGraphNode[]
  edges: CombatGraphEdge[]
}

export interface HitboxDebugEntry {
  tick: number
  simulationTime: number
  attackerActorId: string
  victimActorId: string
  actionId: string
  traceId: string
  hurtboxId: string
  sampleIndex: number
  substepIndex: number
  outcome: ResolvedCombatEvent['outcome']
  damageApplied: number
  hitPoint: [number, number, number]
  reason: string
}

export interface CombatActionAnalysis {
  actionId: string
  label: string
  startupFrames60: number
  activeFrames60: number
  recoveryFrames60: number
  totalFrames60: number
  effectiveReachMeters: number
  sweptCoverageScore: number
  dpsPotential: number
  staminaEfficiency: number
  timingConsistent: boolean
  issues: string[]
}

export interface WeaponClassComparisonRow {
  weaponClass: 'sword' | 'hammer' | 'polearm' | 'dagger'
  reachMeters: number
  sweepRadiusMeters: number
  estimatedStartupFrames: number
  estimatedActiveFrames: number
  estimatedRecoveryFrames: number
  coverageVolumeM3: number
  dpsEstimate: number
}

export interface CombatAnalysisReport {
  profileId: string
  maxReachMeters: number
  minReachMeters: number
  averageStartupFrames: number
  averageActiveFrames: number
  comboReachableCount: number
  actionAnalyses: CombatActionAnalysis[]
  weaponComparison: WeaponClassComparisonRow[]
}

function clone_graph (doc: CombatGraphDocument): CombatGraphDocument {
  return JSON.parse(JSON.stringify(doc)) as CombatGraphDocument
}

/**
 * Priority 4: Visual Combat Authoring Graph, Hitbox Debugger, and Combat Analyzer.
 */
export class CombatAuthoringGraph {
  private doc: CombatGraphDocument
  private readonly undoStack: CombatGraphDocument[] = []
  private readonly redoStack: CombatGraphDocument[] = []

  constructor (initialDoc?: CombatGraphDocument) {
    this.doc = initialDoc !== undefined
      ? clone_graph(initialDoc)
      : {
          graphId: 'cg_default',
          profileId: 'combat_default',
          entryNodeId: 'node_idle',
          nodes: [
            {
              nodeId: 'node_idle',
              actionId: 'idle',
              label: 'Idle',
              kind: 'idle',
              x: 40,
              y: 120,
              clipId: 'idle',
              playbackRate: 1,
              startupDuration: 0,
              activeStart: 0,
              activeEnd: 0,
              totalDuration: 0.5,
              damage: 0,
              staminaCost: 0,
              interruptionPriority: 0,
              traceId: ''
            }
          ],
          edges: []
        }
  }

  public static from_combat_profile (profile: CombatProfile): CombatAuthoringGraph {
    const idleNode: CombatGraphNode = {
      nodeId: 'node_idle',
      actionId: 'idle',
      label: 'Idle',
      kind: 'idle',
      x: 36,
      y: 110,
      clipId: 'idle',
      playbackRate: 1,
      startupDuration: 0,
      activeStart: 0,
      activeEnd: 0,
      totalDuration: 0.5,
      damage: 0,
      staminaCost: 0,
      interruptionPriority: 0,
      traceId: ''
    }

    const actionNodes: CombatGraphNode[] = profile.actions.map((act, idx) => {
      const win = act.activeTraceWindows[0]
      const kind: CombatGraphNode['kind'] = idx === 0
        ? 'attack'
        : idx === profile.actions.length - 1 && profile.actions.length >= 3
          ? 'finisher'
          : 'combo'
      return {
        nodeId: `node_${act.actionId}`,
        actionId: act.actionId,
        label: act.label,
        kind,
        x: 210 + idx * 175,
        y: 110 + (idx % 2 === 0 ? 0 : 40),
        clipId: act.clipId,
        playbackRate: act.playbackRate,
        startupDuration: act.startupDuration,
        activeStart: win?.startTime ?? act.startupDuration,
        activeEnd: win?.endTime ?? Math.min(act.totalDuration, act.startupDuration + 0.2),
        totalDuration: act.totalDuration,
        damage: act.damage,
        staminaCost: act.staminaCost,
        interruptionPriority: act.interruptionPriority,
        traceId: win?.traceId ?? profile.traces[0]?.traceId ?? 'tr_main_weapon'
      }
    })

    const edges: CombatGraphEdge[] = []
    if (actionNodes.length > 0) {
      edges.push({
        edgeId: `edge_idle_${actionNodes[0].nodeId}`,
        fromNodeId: idleNode.nodeId,
        toNodeId: actionNodes[0].nodeId,
        windowStart: 0,
        windowEnd: 0.5,
        condition: 'input-buffered',
        consumeBufferedInput: true,
        cancelPriority: 1
      })
    }

    for (const act of profile.actions) {
      const fromNodeId = `node_${act.actionId}`
      for (const tw of act.transitionWindows) {
        for (const targetId of tw.targetActionIds) {
          edges.push({
            edgeId: `edge_${tw.windowId}_${targetId}`,
            fromNodeId,
            toNodeId: `node_${targetId}`,
            windowStart: tw.startTime,
            windowEnd: tw.endTime,
            condition: 'input-buffered',
            consumeBufferedInput: tw.consumeBufferedInput,
            cancelPriority: tw.cancelPriority
          })
        }
      }
    }

    return new CombatAuthoringGraph({
      graphId: `cg_${profile.profileId}`,
      profileId: profile.profileId,
      entryNodeId: idleNode.nodeId,
      nodes: [idleNode, ...actionNodes],
      edges
    })
  }

  public get_document (): CombatGraphDocument {
    return clone_graph(this.doc)
  }

  public can_undo (): boolean {
    return this.undoStack.length > 0
  }

  public can_redo (): boolean {
    return this.redoStack.length > 0
  }

  public undo (): boolean {
    const prev = this.undoStack.pop()
    if (prev === undefined) return false
    this.redoStack.push(clone_graph(this.doc))
    this.doc = prev
    return true
  }

  public redo (): boolean {
    const next = this.redoStack.pop()
    if (next === undefined) return false
    this.undoStack.push(clone_graph(this.doc))
    this.doc = next
    return true
  }

  public add_action_node (node: Partial<CombatGraphNode> & { label: string, clipId: string }, connect_from?: string): CombatGraphNode {
    const previous = this.doc.nodes.find((candidate) => candidate.nodeId === connect_from)
    this.push_undo()
    const actionId = node.actionId ?? `act_${Math.random().toString(36).slice(2, 8)}`
    const created: CombatGraphNode = {
      nodeId: node.nodeId ?? `node_${actionId}`,
      actionId,
      label: node.label,
      kind: node.kind ?? 'combo',
      x: node.x ?? 220 + this.doc.nodes.length * 140,
      y: node.y ?? 110,
      clipId: node.clipId,
      playbackRate: node.playbackRate ?? 1,
      startupDuration: node.startupDuration ?? 0.12,
      activeStart: node.activeStart ?? 0.12,
      activeEnd: node.activeEnd ?? 0.36,
      totalDuration: node.totalDuration ?? 0.65,
      damage: node.damage ?? 25,
      staminaCost: node.staminaCost ?? 15,
      interruptionPriority: node.interruptionPriority ?? 2,
      traceId: node.traceId ?? 'tr_main_weapon'
    }
    this.doc.nodes.push(created)
    if (previous !== undefined) this.add_edge(previous, created)
    return created
  }

  public move_node (nodeId: string, x: number, y: number): boolean {
    const node = this.doc.nodes.find((n) => n.nodeId === nodeId)
    if (node === undefined) return false
    this.push_undo()
    node.x = x
    node.y = y
    return true
  }

  public assign_clip_to_node (nodeId: string, clipId: string, duration?: number): boolean {
    const node = this.doc.nodes.find((n) => n.nodeId === nodeId)
    if (node === undefined) return false
    this.push_undo()
    node.clipId = clipId
    if (duration !== undefined && duration > 0.05) {
      node.totalDuration = duration
      node.activeEnd = Math.min(duration, Math.max(node.activeStart + 0.05, node.activeEnd))
    }
    return true
  }

  public update_active_window (nodeId: string, activeStart: number, activeEnd: number): boolean {
    const node = this.doc.nodes.find((n) => n.nodeId === nodeId)
    if (node === undefined) return false
    this.push_undo()
    const clampedStart = Math.max(0, Math.min(node.totalDuration - 0.02, activeStart))
    const clampedEnd = Math.max(clampedStart + 0.02, Math.min(node.totalDuration, activeEnd))
    node.startupDuration = clampedStart
    node.activeStart = clampedStart
    node.activeEnd = clampedEnd
    return true
  }

  public configure_attack_window (nodeId: string, clipId: string, duration: number, start: number, end: number): boolean {
    const node = this.doc.nodes.find((entry) => entry.nodeId === nodeId)
    if (node === undefined || ![duration, start, end].every(Number.isFinite) || start < 0 || end <= start || end > duration) return false
    this.push_undo()
    node.clipId = clipId
    node.totalDuration = duration
    node.startupDuration = start
    node.activeStart = start
    node.activeEnd = end
    return true
  }

  public connect_nodes (
    fromNodeId: string,
    toNodeId: string,
    options?: Partial<Omit<CombatGraphEdge, 'edgeId' | 'fromNodeId' | 'toNodeId'>>
  ): CombatGraphEdge {
    const fromNode = this.doc.nodes.find((n) => n.nodeId === fromNodeId)
    const toNode = this.doc.nodes.find((n) => n.nodeId === toNodeId)
    if (fromNode === undefined || toNode === undefined) {
      throw new Error('Both source and target nodes must exist in CombatGraphDocument.')
    }
    this.push_undo()
    return this.add_edge(fromNode, toNode, options)
  }

  private add_edge (
    fromNode: CombatGraphNode,
    toNode: CombatGraphNode,
    options?: Partial<Omit<CombatGraphEdge, 'edgeId' | 'fromNodeId' | 'toNodeId'>>
  ): CombatGraphEdge {
    const fromNodeId = fromNode.nodeId
    const toNodeId = toNode.nodeId
    const edge: CombatGraphEdge = {
      edgeId: `edge_${fromNodeId}_${toNodeId}_${Math.random().toString(36).slice(2, 6)}`,
      fromNodeId,
      toNodeId,
      windowStart: options?.windowStart ?? Math.min(fromNode.activeEnd, fromNode.totalDuration * 0.4),
      windowEnd: options?.windowEnd ?? Math.max(fromNode.activeEnd, fromNode.totalDuration * 0.92),
      condition: options?.condition ?? 'input-buffered',
      consumeBufferedInput: options?.consumeBufferedInput ?? true,
      cancelPriority: options?.cancelPriority ?? 1
    }
    this.doc.edges.push(edge)
    return edge
  }

  public remove_edge (edgeId: string): boolean {
    const idx = this.doc.edges.findIndex((e) => e.edgeId === edgeId)
    if (idx === -1) return false
    this.push_undo()
    this.doc.edges.splice(idx, 1)
    return true
  }

  /**
   * Compiles the visual combat graph back into an executable CombatProfile.
   */
  public compile_to_combat_profile (baseProfile: CombatProfile): CombatProfile {
    const actionNodes = this.doc.nodes.filter((n) => n.kind !== 'idle')
    const nodeById = new Map(this.doc.nodes.map((n) => [n.nodeId, n]))
    const existingById = new Map(baseProfile.actions.map((a) => [a.actionId, a]))

    const actions: ActionDefinition[] = actionNodes.map((n) => {
      const existing = existingById.get(n.actionId)
      const outgoing = this.doc.edges.filter((e) => e.fromNodeId === n.nodeId)
      const transitionWindows = outgoing
        .map((e) => {
          const target = nodeById.get(e.toNodeId)
          if (target === undefined || target.kind === 'idle') return null
          return {
            windowId: e.edgeId,
            startTime: e.windowStart,
            endTime: e.windowEnd,
            targetActionIds: [target.actionId],
            consumeBufferedInput: e.consumeBufferedInput,
            cancelPriority: e.cancelPriority
          }
        })
        .filter((tw): tw is NonNullable<typeof tw> => tw !== null)

      return {
        actionId: n.actionId,
        label: n.label,
        clipId: n.clipId,
        playbackRate: n.playbackRate,
        startupDuration: n.startupDuration,
        totalDuration: n.totalDuration,
        movementPolicy: existing?.movementPolicy ?? 'locked',
        interruptionPriority: n.interruptionPriority,
        staminaCost: n.staminaCost,
        damage: n.damage,
        hitstunDuration: existing?.hitstunDuration ?? 0.3,
        knockbackImpulse: existing?.knockbackImpulse ?? [0, 0, 2.5],
        reactionClipId: existing?.reactionClipId,
        activeTraceWindows: [
          {
            windowId: existing?.activeTraceWindows[0]?.windowId ?? `win_${n.actionId}`,
            startTime: n.activeStart,
            endTime: n.activeEnd,
            traceId: n.traceId || (baseProfile.traces[0]?.traceId ?? 'tr_main_weapon'),
            strikeGroupId: existing?.activeTraceWindows[0]?.strikeGroupId ?? `sg_${n.actionId}`
          },
          ...(existing?.activeTraceWindows.slice(1) ?? [])
        ],
        transitionWindows,
        blockWindow: existing?.blockWindow,
        parryWindow: existing?.parryWindow,
        invulnerabilityWindows: existing?.invulnerabilityWindows ?? []
      }
    })

    const entryEdge = this.doc.edges.find((e) => e.fromNodeId === this.doc.entryNodeId)
    const entryTarget = entryEdge !== undefined ? nodeById.get(entryEdge.toNodeId) : actionNodes[0]

    return {
      ...baseProfile,
      defaultActionId: entryTarget?.actionId ?? actions[0]?.actionId ?? baseProfile.defaultActionId,
      actions
    }
  }

  /**
   * Analyzes range, attack coverage, timing consistency, DPS, and compares weapon classes.
   */
  public static analyze_combat_profile (
    profile: CombatProfile,
    attachments: AttachmentAnchor[],
    clips: Map<string, AnimationClip>
  ): CombatAnalysisReport {
    const anchorMap = new Map(attachments.map((a) => [a.anchorId, a]))
    const actionAnalyses: CombatActionAnalysis[] = []

    let minReach = Infinity
    let maxReach = 0
    let sumStartup = 0
    let sumActive = 0

    for (const act of profile.actions) {
      const issues: string[] = []
      const clip = clips.get(act.clipId)
      const effectiveDur = act.totalDuration / Math.max(0.01, act.playbackRate)
      const firstWin = act.activeTraceWindows[0]
      const activeDur = firstWin !== undefined ? Math.max(0, firstWin.endTime - firstWin.startTime) : 0
      const startup = act.startupDuration
      const recovery = Math.max(0, act.totalDuration - (firstWin?.endTime ?? startup))

      if (clip !== undefined && act.totalDuration > clip.duration + 0.05) {
        issues.push(`Action duration (${act.totalDuration.toFixed(2)}s) exceeds clip "${clip.name}" (${clip.duration.toFixed(2)}s).`)
      }
      if (firstWin === undefined) {
        issues.push('No active trace window configured.')
      } else if (firstWin.startTime < 0 || firstWin.endTime > act.totalDuration + 1e-4) {
        issues.push(`Active window [${firstWin.startTime.toFixed(2)}, ${firstWin.endTime.toFixed(2)}] falls outside action duration.`)
      }
      if (activeDur < 0.03 && firstWin !== undefined) {
        issues.push('Active window is shorter than 2 frames at 60 Hz; consider expanding or verifying substep count.')
      }

      let reach = 0.7
      let coverage = 0.3
      const trace = firstWin !== undefined ? profile.traces.find((t) => t.traceId === firstWin.traceId) : undefined
      if (trace !== undefined) {
        const startA = anchorMap.get(trace.startAnchorId)
        const endA = anchorMap.get(trace.endAnchorId)
        const segLen = startA !== undefined && endA !== undefined
          ? new Vector3(...startA.localTransform.position).distanceTo(new Vector3(...endA.localTransform.position))
          : 0.75
        reach = Number((segLen + trace.radiusMeters + 0.45).toFixed(3))
        coverage = Number((Math.PI * trace.radiusMeters * trace.radiusMeters * Math.max(0.2, segLen) * 4.5).toFixed(3))
      }

      minReach = Math.min(minReach, reach)
      maxReach = Math.max(maxReach, reach)

      const startupFrames60 = Math.round((startup / Math.max(0.01, act.playbackRate)) * 60)
      const activeFrames60 = Math.round((activeDur / Math.max(0.01, act.playbackRate)) * 60)
      const recoveryFrames60 = Math.round((recovery / Math.max(0.01, act.playbackRate)) * 60)
      const totalFrames60 = Math.round(effectiveDur * 60)
      sumStartup += startupFrames60
      sumActive += activeFrames60

      actionAnalyses.push({
        actionId: act.actionId,
        label: act.label,
        startupFrames60,
        activeFrames60,
        recoveryFrames60,
        totalFrames60,
        effectiveReachMeters: reach,
        sweptCoverageScore: coverage,
        dpsPotential: Number((act.damage / Math.max(0.1, effectiveDur)).toFixed(2)),
        staminaEfficiency: Number((act.damage / Math.max(1, act.staminaCost)).toFixed(2)),
        timingConsistent: issues.length === 0,
        issues
      })
    }

    const comboReachableCount = profile.actions.reduce(
      (sum, a) => sum + a.transitionWindows.reduce((s2, tw) => s2 + tw.targetActionIds.length, 0),
      0
    )

    const weaponComparison: WeaponClassComparisonRow[] = [
      {
        weaponClass: 'dagger',
        reachMeters: 0.85,
        sweepRadiusMeters: 0.09,
        estimatedStartupFrames: 5,
        estimatedActiveFrames: 8,
        estimatedRecoveryFrames: 9,
        coverageVolumeM3: 0.08,
        dpsEstimate: 54
      },
      {
        weaponClass: 'sword',
        reachMeters: 1.35,
        sweepRadiusMeters: 0.13,
        estimatedStartupFrames: 8,
        estimatedActiveFrames: 14,
        estimatedRecoveryFrames: 16,
        coverageVolumeM3: 0.24,
        dpsEstimate: 46
      },
      {
        weaponClass: 'hammer',
        reachMeters: 1.45,
        sweepRadiusMeters: 0.21,
        estimatedStartupFrames: 16,
        estimatedActiveFrames: 12,
        estimatedRecoveryFrames: 26,
        coverageVolumeM3: 0.42,
        dpsEstimate: 41
      },
      {
        weaponClass: 'polearm',
        reachMeters: 2.15,
        sweepRadiusMeters: 0.14,
        estimatedStartupFrames: 12,
        estimatedActiveFrames: 14,
        estimatedRecoveryFrames: 22,
        coverageVolumeM3: 0.36,
        dpsEstimate: 44
      }
    ]

    const count = Math.max(1, actionAnalyses.length)
    return {
      profileId: profile.profileId,
      maxReachMeters: Number((Number.isFinite(maxReach) ? maxReach : 0).toFixed(3)),
      minReachMeters: Number((Number.isFinite(minReach) ? minReach : 0).toFixed(3)),
      averageStartupFrames: Number((sumStartup / count).toFixed(1)),
      averageActiveFrames: Number((sumActive / count).toFixed(1)),
      comboReachableCount,
      actionAnalyses,
      weaponComparison
    }
  }

  private push_undo (): void {
    this.undoStack.push(clone_graph(this.doc))
    this.redoStack.length = 0
  }
}

export class HitboxDebugRecorder {
  private readonly entries: HitboxDebugEntry[] = []
  private readonly maxEntries = 200

  public record_events (tick: number, simulationTime: number, events: ResolvedCombatEvent[]): void {
    for (const ev of events) {
      this.entries.push({
        tick,
        simulationTime: Number(simulationTime.toFixed(3)),
        attackerActorId: ev.attackerActorId,
        victimActorId: ev.victimActorId,
        actionId: ev.actionId,
        traceId: ev.traceId ?? 'tr_main_weapon',
        hurtboxId: ev.hurtboxId,
        sampleIndex: ev.sampleIndex ?? 0,
        substepIndex: ev.substepIndex ?? 0,
        outcome: ev.outcome,
        damageApplied: ev.damageApplied,
        hitPoint: [...ev.hitPoint],
        reason: ev.reason ?? ev.outcome
      })
    }
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
  }

  public get_entries (): HitboxDebugEntry[] {
    return [...this.entries]
  }

  public clear (): void {
    this.entries.length = 0
  }
}
