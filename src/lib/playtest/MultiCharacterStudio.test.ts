import { describe, expect, it } from 'vitest'
import { AnimationClip, Bone, Skeleton } from 'three'
import { MotionRuntime } from '../motion-runtime/MotionRuntime.ts'
import { type CombatProfile } from '../project/ProjectSchema.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { WorldCollisionBackend } from '../world/WorldCollisionBackend.ts'
import { PlaytestRunner, create_default_test_obstacles } from './PlaytestRunner.ts'
import { MultiCharacterStudio } from './MultiCharacterStudio.ts'

function create_scaled_char (name: string, heightScale: number): {
  skeleton: Skeleton
  registry: RigIdentityRegistry
  combatProfile: CombatProfile
  clips: Map<string, AnimationClip>
} {
  const root = new Bone(); root.name = 'root'
  const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.0 * heightScale, 0); root.add(pelvis)
  const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, -0.05, 0); pelvis.add(thighL)
  const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45 * heightScale, 0); thighL.add(shinL)
  const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45 * heightScale, 0); shinL.add(footL)
  const head = new Bone(); head.name = 'head'; head.position.set(0, 0.7 * heightScale, 0); pelvis.add(head)
  root.updateMatrixWorld(true)

  const skeleton = new Skeleton([root, pelvis, thighL, shinL, footL, head])
  const registry = new RigIdentityRegistry(`rig_${name}`, 'human')
  registry.register_skeleton(skeleton)
  const prof = RigCapabilityMapper.build_profile(skeleton, registry)

  const combatProfile: CombatProfile = {
    profileId: `combat_${name}`,
    rigId: prof.rigId,
    defaultActionId: 'act_grab',
    actions: [
      {
        actionId: 'act_grab',
        label: 'Paired Grab',
        clipId: 'grab_exec',
        playbackRate: 1,
        startupDuration: 0.1,
        totalDuration: 0.8,
        movementPolicy: 'locked',
        interruptionPriority: 4,
        staminaCost: 20,
        damage: 45,
        hitstunDuration: 0.7,
        knockbackImpulse: [0, 0, 1],
        activeTraceWindows: [],
        transitionWindows: [],
        invulnerabilityWindows: []
      }
    ],
    traces: [],
    hurtboxes: [],
    maxHealth: 100,
    maxStamina: 100,
    staminaRegenPerSecond: 15,
    simultaneousTradePolicy: 'allow-trade'
  }
  const clips = new Map<string, AnimationClip>([
    ['idle', new AnimationClip('idle', 1, [])],
    ['grab_exec', new AnimationClip('grab_exec', 0.8, [])],
    ['grabbed_react', new AnimationClip('grabbed_react', 0.8, [])]
  ])
  return { skeleton, registry, combatProfile, clips }
}

describe('Priority 8: Multi-character Scene Studio', () => {
  it('loads distinct proportioned rigs, evaluates strike height alignment, and triggers paired interactions', () => {
    const studio = new MultiCharacterStudio()
    const giant = create_scaled_char('giant', 2.2)
    const imp = create_scaled_char('imp', 0.55)

    studio.add_or_update_character({
      actorId: 'actor_giant',
      label: 'Tall Giant',
      team: 'player',
      skeleton: giant.skeleton,
      registry: giant.registry,
      combatProfile: giant.combatProfile,
      clips: giant.clips,
      spawnPosition: [0, 0, 0],
      spawnYawRadians: 0,
      weaponLabel: 'Greatsword'
    })

    studio.add_or_update_character({
      actorId: 'actor_imp',
      label: 'Short Imp',
      team: 'enemy',
      skeleton: imp.skeleton,
      registry: imp.registry,
      combatProfile: imp.combatProfile,
      clips: imp.clips,
      spawnPosition: [0, 0, 2.5],
      spawnYawRadians: Math.PI
    })

    const propReport = studio.evaluate_proportion_interaction('actor_giant', 'actor_imp')!
    expect(propReport.strikeAlignmentStatus).toBe('overshoots-high')
    expect(propReport.attackerHeightMeters).toBeGreaterThan(propReport.defenderHeightMeters * 2)

    studio.add_paired_interaction({
      interactionId: 'pair_grab',
      label: 'Giant Grab & Slam',
      kind: 'grab',
      initiatorActorId: 'actor_giant',
      responderActorId: 'actor_imp',
      initiatorActionId: 'act_grab',
      responderReactionClipId: 'grabbed_react',
      relativeOffsetMeters: [0, 0, 1.0],
      syncFacing: true,
      durationSeconds: 0.8
    })

    const runtime = new MotionRuntime(new WorldCollisionBackend(create_default_test_obstacles()))
    const playtest = new PlaytestRunner(runtime)
    const { scenario, actorConfigs } = studio.build_scenario()
    playtest.setup_scenario(scenario, actorConfigs)

    const triggered = studio.trigger_paired_interaction('pair_grab', playtest)
    expect(triggered).toBe(true)
    playtest.step_once()

    const initiator = runtime.get_actor('actor_giant')!
    const responder = runtime.get_actor('actor_imp')!
    expect(initiator.combatState.currentActionId).toBe('act_grab')
    expect(responder.combatState.reactionClipId).toBe('grabbed_react')
    expect(responder.position.z).toBeCloseTo(1.0, 2)
  })
})
