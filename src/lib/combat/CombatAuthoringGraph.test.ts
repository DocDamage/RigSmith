import { describe, expect, it } from 'vitest'
import { AnimationClip, Vector3 } from 'three'
import { type CombatProfile } from '../project/ProjectSchema.ts'
import { EquipmentManager } from './EquipmentManager.ts'
import { CombatAuthoringGraph, HitboxDebugRecorder } from './CombatAuthoringGraph.ts'
import { CombatResolver } from './CombatResolver.ts'
import { ActionStateMachine } from './ActionStateMachine.ts'

function create_test_profile (): CombatProfile {
  return {
    profileId: 'combat_test',
    rigId: 'rig_1',
    defaultActionId: 'act_light',
    actions: [
      {
        actionId: 'act_light',
        label: 'Light Slash',
        clipId: 'clip_slash_1',
        playbackRate: 1,
        startupDuration: 0.1,
        totalDuration: 0.55,
        movementPolicy: 'locked',
        interruptionPriority: 2,
        staminaCost: 12,
        damage: 20,
        hitstunDuration: 0.25,
        knockbackImpulse: [0, 0, 2],
        activeTraceWindows: [{ windowId: 'w1', startTime: 0.1, endTime: 0.3, traceId: 'tr_sword', strikeGroupId: 'sg_1' }],
        transitionWindows: [{ windowId: 'tw1', startTime: 0.2, endTime: 0.5, targetActionIds: ['act_heavy'], consumeBufferedInput: true, cancelPriority: 1 }],
        invulnerabilityWindows: []
      },
      {
        actionId: 'act_heavy',
        label: 'Heavy Slash',
        clipId: 'clip_slash_2',
        playbackRate: 1,
        startupDuration: 0.2,
        totalDuration: 0.8,
        movementPolicy: 'locked',
        interruptionPriority: 3,
        staminaCost: 22,
        damage: 40,
        hitstunDuration: 0.4,
        knockbackImpulse: [0, 0, 4],
        activeTraceWindows: [{ windowId: 'w2', startTime: 0.2, endTime: 0.45, traceId: 'tr_sword', strikeGroupId: 'sg_2' }],
        transitionWindows: [],
        invulnerabilityWindows: []
      }
    ],
    traces: [
      {
        traceId: 'tr_sword',
        label: 'Sword Trace',
        startAnchorId: 'anc_grip',
        endAnchorId: 'anc_tip',
        shapeType: 'swept-sphere',
        radiusMeters: 0.13,
        spatialSamples: 4,
        maxTemporalSubsteps: 6,
        maxArcAngleRadians: 0.2,
        repeatPolicy: 'once-per-strike',
        rearmIntervalSeconds: 0.2,
        respectEnvironmentOcclusion: true
      }
    ],
    hurtboxes: [],
    maxHealth: 100,
    maxStamina: 100,
    staminaRegenPerSecond: 15,
    simultaneousTradePolicy: 'allow-trade'
  }
}

describe('Priority 4: Visual Combat Authoring Graph, Hitbox Debugger & Analyzer', () => {
  it('builds a visual node graph, adds finisher combo nodes/edges, edits active windows, and compiles back to CombatProfile', () => {
    const profile = create_test_profile()
    const graph = CombatAuthoringGraph.from_combat_profile(profile)
    expect(graph.get_document().nodes.length).toBe(3)

    const finisher = graph.add_action_node({
      actionId: 'act_finisher',
      label: 'Finisher Spin',
      kind: 'finisher',
      clipId: 'clip_spin',
      damage: 55,
      totalDuration: 0.9
    })
    graph.update_active_window(finisher.nodeId, 0.25, 0.55)
    graph.connect_nodes('node_act_heavy', finisher.nodeId, { condition: 'on-hit', windowStart: 0.3, windowEnd: 0.75 })

    const compiled = graph.compile_to_combat_profile(profile)
    expect(compiled.actions.length).toBe(3)
    const heavy = compiled.actions.find((a) => a.actionId === 'act_heavy')!
    expect(heavy.transitionWindows.some((tw) => tw.targetActionIds.includes('act_finisher'))).toBe(true)

    expect(graph.undo()).toBe(true)
    expect(graph.compile_to_combat_profile(profile).actions.length).toBe(3)
    expect(graph.undo()).toBe(true)
    expect(graph.undo()).toBe(true)
    expect(graph.compile_to_combat_profile(profile).actions.length).toBe(2)
  })

  it('analyzes reach, coverage, timing consistency, weapon class comparison, and records detailed hitbox debug logs', () => {
    const profile = create_test_profile()
    const grip = EquipmentManager.create_anchor({
      anchorId: 'anc_grip',
      label: 'Grip',
      parentBoneId: 'hand_r',
      exportBoneName: 'hand_r',
      semanticRole: 'main-hand',
      position: [0, 0, 0]
    })
    const tip = EquipmentManager.create_anchor({
      anchorId: 'anc_tip',
      label: 'Tip',
      parentBoneId: 'hand_r',
      exportBoneName: 'hand_r',
      semanticRole: 'weapon-tip',
      position: [0, 0.9, 0]
    })
    const clips = new Map<string, AnimationClip>([
      ['clip_slash_1', new AnimationClip('clip_slash_1', 0.6, [])],
      ['clip_slash_2', new AnimationClip('clip_slash_2', 0.85, [])]
    ])

    const analysis = CombatAuthoringGraph.analyze_combat_profile(profile, [grip, tip], clips)
    expect(analysis.maxReachMeters).toBeGreaterThan(1.3)
    expect(analysis.actionAnalyses.every((a) => a.timingConsistent)).toBe(true)
    expect(analysis.weaponComparison.length).toBe(4)

    // Hitbox debugger recording sample index & reason
    const attackerState = ActionStateMachine.create_initial_state('p1', profile)
    attackerState.currentActionId = 'act_light'
    const victimState = ActionStateMachine.create_initial_state('p2', profile)
    victimState.blocking = true

    const actors = new Map([
      ['p1', { actorId: 'p1', position: new Vector3(0, 0, 0), forward: new Vector3(0, 0, 1), profile, state: attackerState, velocity: new Vector3() }],
      ['p2', { actorId: 'p2', position: new Vector3(0, 0, 1), forward: new Vector3(0, 0, -1), profile, state: victimState, velocity: new Vector3() }]
    ])

    const events = CombatResolver.resolve_tick([
      {
        toi: 0.4,
        attackerActorId: 'p1',
        victimActorId: 'p2',
        actionId: 'act_light',
        strikeGroupId: 'sg_1',
        traceId: 'tr_sword',
        hurtboxId: 'hb_body',
        sampleIndex: 2,
        substepIndex: 1,
        hitPoint: new Vector3(0, 1, 0.9),
        hitNormal: new Vector3(0, 0, -1),
        damage: 20,
        hitstunDuration: 0.25,
        knockbackImpulse: new Vector3(0, 0, 2),
        reactionClipId: null,
        interruptionPriority: 2,
        repeatPolicy: 'once-per-strike',
        rearmIntervalSeconds: 0.2,
        damageMultiplier: 1,
        defenseRouting: 'standard'
      }
    ], actors, 0.2)

    const recorder = new HitboxDebugRecorder()
    recorder.record_events(12, 0.2, events)
    const logged = recorder.get_entries()
    expect(logged.length).toBe(1)
    expect(logged[0].outcome).toBe('blocked')
    expect(logged[0].sampleIndex).toBe(2)
    expect(logged[0].substepIndex).toBe(1)
    expect(logged[0].reason).toContain('Blocked')
  })
})
