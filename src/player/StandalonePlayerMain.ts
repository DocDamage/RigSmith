import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { clone as cloneSkinnedObject } from 'three/examples/jsm/utils/SkeletonUtils.js'
import { EquipmentManager } from '../lib/combat/EquipmentManager.ts'
import { MotionRuntime, type RuntimeActorConfig } from '../lib/motion-runtime/MotionRuntime.ts'
import { PoseAdapter } from '../lib/motion-runtime/PoseBuffer.ts'
import { PlaytestRunner, create_default_test_obstacles } from '../lib/playtest/PlaytestRunner.ts'
import {
  type CombatProfile,
  type ContactTrack,
  type MotionProject,
  type ReplayInputFrame,
  type RigCapabilityProfile,
  type RigIdentityData,
  type SecondaryMotionProfile,
  type TestScenario
} from '../lib/project/ProjectSchema.ts'
import { RigCapabilityMapper } from '../lib/rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../lib/rigging/RigIdentityRegistry.ts'
import { WorldCollisionBackend } from '../lib/world/WorldCollisionBackend.ts'

interface PortableConfig {
  schemaVersion: number
  runtimeVersion: string
  projectId: string
  projectName: string
  entryScenarioId: string | null
  fixedTickHz: 60
  requiresStaticServer: true
}

function build_skeleton_from_identity (rigData: RigIdentityData): THREE.Skeleton {
  const boneMap = new Map<string, THREE.Bone>()
  const bones: THREE.Bone[] = []

  for (const rec of rigData.bones) {
    const bone = new THREE.Bone()
    bone.name = rec.name
    bone.userData.m2mBoneId = rec.boneId
    bone.position.set(...rec.restLocalTransform.position)
    bone.quaternion.set(...rec.restLocalTransform.rotation)
    bone.scale.set(...rec.restLocalTransform.scale)
    boneMap.set(rec.boneId, bone)
    bones.push(bone)
  }

  for (const rec of rigData.bones) {
    if (rec.parentBoneId !== null) {
      const parent = boneMap.get(rec.parentBoneId)
      const child = boneMap.get(rec.boneId)
      if (parent !== undefined && child !== undefined) {
        parent.add(child)
      }
    }
  }

  bones.forEach((b) => { b.updateMatrixWorld(true) })
  return new THREE.Skeleton(bones)
}

function create_fallback_procedural_rig (rigId: string): { skeleton: THREE.Skeleton, rootGroup: THREE.Group } {
  const root = new THREE.Bone(); root.name = 'root'
  const pelvis = new THREE.Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.0, 0); root.add(pelvis)
  const handR = new THREE.Bone(); handR.name = 'hand_r'; handR.position.set(-0.25, 0.25, 0.2); pelvis.add(handR)
  const thighL = new THREE.Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, 0, 0); pelvis.add(thighL)
  const shinL = new THREE.Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45, 0); thighL.add(shinL)
  const footL = new THREE.Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45, 0); shinL.add(footL)
  const thighR = new THREE.Bone(); thighR.name = 'thigh_r'; thighR.position.set(-0.15, 0, 0); pelvis.add(thighR)
  const shinR = new THREE.Bone(); shinR.name = 'shin_r'; shinR.position.set(0, -0.45, 0); thighR.add(shinR)
  const footR = new THREE.Bone(); footR.name = 'foot_r'; footR.position.set(0, -0.45, 0); shinR.add(footR)
  root.updateMatrixWorld(true)
  const skeleton = new THREE.Skeleton([root, pelvis, handR, thighL, shinL, footL, thighR, shinR, footR])
  const rootGroup = new THREE.Group()
  rootGroup.name = `ProceduralActor_${rigId}`
  rootGroup.add(root)
  return { skeleton, rootGroup }
}

function map_contact_tracks_for_profile (
  tracks: ContactTrack[],
  sourceProfile: RigCapabilityProfile | undefined,
  targetProfile: RigCapabilityProfile
): Map<string, ContactTrack> {
  const out = new Map<string, ContactTrack>()
  for (const track of tracks) {
    const directMatch = targetProfile.supportLimbs.find((l) => l.limbId === track.limbId)
    if (directMatch !== undefined) {
      out.set(directMatch.limbId, { ...track })
      continue
    }
    const sourceLimb = sourceProfile?.supportLimbs.find((l) => l.limbId === track.limbId)
    if (sourceLimb?.exportAlias !== undefined) {
      const aliasMatch = targetProfile.supportLimbs.find((l) => l.exportAlias === sourceLimb.exportAlias)
      if (aliasMatch !== undefined) {
        out.set(aliasMatch.limbId, { ...track, limbId: aliasMatch.limbId })
      }
    }
  }
  return out
}

async function boot_standalone_player (): Promise<void> {
  const statusEl = document.getElementById('status')
  const telemetryEl = document.getElementById('telemetry')
  const stageEl = document.getElementById('stage')

  if (statusEl === null || telemetryEl === null || stageEl === null) {
    return
  }

  if (window.location.protocol === 'file:') {
    statusEl.textContent = 'Serve this folder over HTTP (e.g. "npx serve ." or "python -m http.server 8080") so assets load cleanly.'
    return
  }

  const [config, project, recordedInputs] = await Promise.all([
    fetch('./runtime-config.json').then((r) => r.json()) as Promise<PortableConfig>,
    fetch('./project.m2m.json').then((r) => r.json()) as Promise<MotionProject>,
    fetch('./replay-inputs.json').then((r) => r.json()).catch(() => []) as Promise<ReplayInputFrame[]>
  ])

  const scenario: TestScenario =
    project.scenarios.find((s) => s.scenarioId === config.entryScenarioId) ??
    project.scenarios[0] ??
    {
      scenarioId: 'scn_auto',
      label: 'Standalone Combat Arena',
      seed: 1,
      fixedTickHz: 60,
      obstacles: create_default_test_obstacles(),
      actors: [
        {
          actorId: 'actor_player',
          label: 'Player',
          team: 'player',
          rigId: project.rigs[0]?.rigId ?? 'rig_player',
          combatProfileId: project.combatProfiles[0]?.profileId ?? 'combat_default',
          position: [0, 0, 0],
          yawRadians: 0,
          behavior: 'player-controlled',
          moveSpeedMps: 2.8
        },
        {
          actorId: 'actor_target',
          label: 'Target',
          team: 'enemy',
          rigId: project.rigs[0]?.rigId ?? 'rig_player',
          combatProfileId: project.combatProfiles[0]?.profileId ?? 'combat_default',
          position: [0, 0, 1.1],
          yawRadians: Math.PI,
          behavior: 'stationary',
          moveSpeedMps: 2.0
        }
      ]
    }

  // Set up Three.js renderer, scene, camera, lights, and obstacle geometry
  const renderer = new THREE.WebGLRenderer({ antialias: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.setSize(stageEl.clientWidth || 760, stageEl.clientHeight || 520)
  stageEl.innerHTML = ''
  stageEl.appendChild(renderer.domElement)

  const scene = new THREE.Scene()
  scene.background = new THREE.Color(0x111520)

  const camera = new THREE.PerspectiveCamera(45, (stageEl.clientWidth || 760) / (stageEl.clientHeight || 520), 0.05, 100)
  camera.position.set(3.2, 2.2, 3.6)

  const controls = new OrbitControls(camera, renderer.domElement)
  controls.target.set(0, 0.9, 0.5)
  controls.update()

  scene.add(new THREE.AmbientLight(0xffffff, 0.75))
  const sun = new THREE.DirectionalLight(0xffffff, 1.35)
  sun.position.set(4, 8, 5)
  scene.add(sun)
  scene.add(new THREE.GridHelper(20, 20, 0x334155, 0x1e293b))

  for (const obs of scenario.obstacles) {
    if (obs.kind === 'ground-plane') continue
    const obsMesh = new THREE.Mesh(
      new THREE.BoxGeometry(obs.size[0], obs.size[1], obs.size[2]),
      new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.85 })
    )
    obsMesh.position.set(...obs.position)
    obsMesh.rotation.set(...obs.rotationEulerRad)
    scene.add(obsMesh)
  }

  // Load character GLB asset if bundled in ./assets/
  let loadedGltfRoot: THREE.Object3D | null = null
  let loadedClips: THREE.AnimationClip[] = []
  const charAsset = project.assets.find((a) => a.kind === 'character')
  if (charAsset !== undefined) {
    try {
      const loader = new GLTFLoader()
      const gltf = await loader.loadAsync(`./assets/${charAsset.path}`)
      loadedGltfRoot = gltf.scene
      loadedClips = gltf.animations
    } catch (err) {
      console.warn('Could not load bundled character GLB, falling back to rig identity:', err)
    }
  }

  const clipMap = new Map<string, THREE.AnimationClip>()
  for (const clip of loadedClips) {
    clipMap.set(clip.name, clip)
  }
  for (const clipMeta of project.clips) {
    const match = loadedClips.find((c) => c.name === clipMeta.name)
    if (match !== undefined) {
      clipMap.set(clipMeta.clipId, match)
    }
  }

  const world = new WorldCollisionBackend(scenario.obstacles)
  const runtime = new MotionRuntime(world)
  const playtest = new PlaytestRunner(runtime)

  const actorVisualRoots = new Map<string, { root: THREE.Object3D, skeleton: THREE.Skeleton, registry: RigIdentityRegistry }>()
  const actorConfigs: RuntimeActorConfig[] = []

  const sourceRigProfile = project.rigProfiles[0]
  const baseCombatProfile = project.combatProfiles[0]
  const baseSecondaryProfile: SecondaryMotionProfile = project.secondaryMotionProfiles[0] ?? {
    profileId: 'sec_standalone',
    solverVersion: 'kawaii-ts/1.0.0',
    units: 'meters',
    space: 'world',
    chains: []
  }

  for (const actorDef of scenario.actors) {
    let visualRoot: THREE.Object3D
    let skeleton: THREE.Skeleton
    const skinnedMeshes: THREE.SkinnedMesh[] = []

    if (loadedGltfRoot !== null) {
      visualRoot = cloneSkinnedObject(loadedGltfRoot)
      visualRoot.traverse((obj) => {
        if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
          skinnedMeshes.push(obj as THREE.SkinnedMesh)
        }
      })
      skeleton = skinnedMeshes[0]?.skeleton ?? create_fallback_procedural_rig(actorDef.actorId).skeleton
    } else {
      const rigIdentity = project.rigs.find((r) => r.rigId === actorDef.rigId) ?? project.rigs[0]
      if (rigIdentity !== undefined && rigIdentity.bones.length > 0) {
        skeleton = build_skeleton_from_identity(rigIdentity)
        const group = new THREE.Group()
        const rootBone = skeleton.bones.find((b) => b.parent === null) ?? skeleton.bones[0]
        if (rootBone !== undefined) group.add(rootBone)
        visualRoot = group
      } else {
        const proc = create_fallback_procedural_rig(actorDef.actorId)
        skeleton = proc.skeleton
        visualRoot = proc.rootGroup
      }
      const helper = new THREE.SkeletonHelper(visualRoot)
      scene.add(helper)
    }

    // Add a visible capsule proxy when no skinned mesh geometry is present
    if (skinnedMeshes.length === 0) {
      const proxy = new THREE.Mesh(
        new THREE.CapsuleGeometry(0.28, 1.1, 6, 12),
        new THREE.MeshStandardMaterial({
          color: actorDef.team === 'player' ? 0x3b82f6 : 0xef4444,
          transparent: true,
          opacity: 0.72
        })
      )
      proxy.position.set(0, 0.9, 0)
      visualRoot.add(proxy)
    }

    scene.add(visualRoot)

    const registry = new RigIdentityRegistry(actorDef.rigId, project.rigs[0]?.skeletonType ?? 'human')
    registry.register_skeleton(skeleton, skinnedMeshes)

    const rigProfile = RigCapabilityMapper.build_profile(skeleton, registry)
    const equipment = new EquipmentManager()
    equipment.set_anchors(project.attachments)

    const actorCombat = project.combatProfiles.find((c) => c.profileId === actorDef.combatProfileId) ?? baseCombatProfile
    const fallbackPelvisId = rigProfile.pelvisBoneId || (registry.get_bone_id(skeleton.bones[0]) ?? 'root')
    const safeCombatProfile: CombatProfile = actorCombat ?? {
      profileId: `cp_${actorDef.actorId}`,
      rigId: actorDef.rigId,
      defaultActionId: 'act_slash_1',
      actions: [
        {
          actionId: 'act_slash_1',
          label: 'Strike',
          clipId: 'default_strike',
          playbackRate: 1,
          startupDuration: 0.08,
          totalDuration: 0.5,
          movementPolicy: 'locked',
          interruptionPriority: 2,
          staminaCost: 10,
          damage: 25,
          hitstunDuration: 0.3,
          knockbackImpulse: [0, 0, 2],
          activeTraceWindows: [
            { windowId: 'w_default', startTime: 0.08, endTime: 0.32, traceId: 'tr_default', strikeGroupId: 'sg_default' }
          ],
          transitionWindows: [],
          invulnerabilityWindows: []
        }
      ],
      traces: [
        {
          traceId: 'tr_default',
          label: 'Default Strike',
          startAnchorId: project.attachments[0]?.anchorId ?? 'anc_start',
          endAnchorId: project.attachments[1]?.anchorId ?? 'anc_end',
          shapeType: 'swept-sphere',
          radiusMeters: 0.2,
          spatialSamples: 5,
          maxTemporalSubsteps: 6,
          maxArcAngleRadians: 0.25,
          repeatPolicy: 'once-per-strike',
          rearmIntervalSeconds: 0.25,
          respectEnvironmentOcclusion: false
        }
      ],
      hurtboxes: [
        {
          hurtboxId: `hb_${actorDef.actorId}`,
          label: 'Body Hurtbox',
          ownerId: actorDef.rigId,
          boneId: fallbackPelvisId,
          shape: 'capsule',
          localOffset: [0, -0.3, 0],
          localEndOffset: [0, 0.5, 0],
          radiusMeters: 0.35,
          hitGroup: 'body',
          damageMultiplier: 1.0,
          defenseRouting: 'standard'
        }
      ],
      maxHealth: 100,
      maxStamina: 100,
      staminaRegenPerSecond: 15,
      simultaneousTradePolicy: 'allow-trade'
    }

    const contactTracks = map_contact_tracks_for_profile(project.contactTracks, sourceRigProfile, rigProfile)
    const defaultClipId = Array.from(clipMap.keys())[0] ?? 'idle'

    actorVisualRoots.set(actorDef.actorId, { root: visualRoot, skeleton, registry })
    actorConfigs.push({
      actorId: actorDef.actorId,
      team: actorDef.team,
      position: new THREE.Vector3(...actorDef.position),
      yawRadians: actorDef.yawRadians,
      moveSpeedMps: actorDef.moveSpeedMps,
      skeleton,
      registry,
      restPose: PoseAdapter.capture_rest_pose(skeleton, registry),
      rigProfile,
      combatProfile: safeCombatProfile,
      secondaryProfile: baseSecondaryProfile,
      equipment,
      clips: clipMap,
      contactTracks,
      defaultClipId
    })
  }

  playtest.setup_scenario(scenario, actorConfigs)
  statusEl.textContent = `Running ${config.projectName} (Runtime ${config.runtimeVersion}, ${actorConfigs.length} actor(s), ${loadedClips.length} clip(s))`

  const diagGroup = new THREE.Group()
  scene.add(diagGroup)

  const keysPressed = new Set<string>()
  let queuedAttack = false
  let queuedParry = false
  let paused = false

  window.addEventListener('keydown', (e) => {
    keysPressed.add(e.code)
    if (e.code === 'KeyJ' || e.code === 'Space') queuedAttack = true
    if (e.code === 'KeyK') queuedParry = true
    if (e.code === 'KeyR') playtest.reset_scenario()
  })
  window.addEventListener('keyup', (e) => {
    keysPressed.delete(e.code)
  })

  const playerActor = scenario.actors.find((a) => a.team === 'player') ?? scenario.actors[0]
  const playerCombat = actorConfigs.find((a) => a.actorId === playerActor?.actorId)?.combatProfile

  const submitLivePlayerInput = (): void => {
    if (playerActor === undefined) return
    const mx = (keysPressed.has('KeyD') || keysPressed.has('ArrowRight') ? 1 : 0) -
      (keysPressed.has('KeyA') || keysPressed.has('ArrowLeft') ? 1 : 0)
    const mz = (keysPressed.has('KeyS') || keysPressed.has('ArrowDown') ? 1 : 0) -
      (keysPressed.has('KeyW') || keysPressed.has('ArrowUp') ? 1 : 0)

    const runningActor = runtime.get_actor(playerActor.actorId)
    let actionTriggerId: string | null = null
    if (queuedAttack && playerCombat !== undefined) {
      const currentId = runningActor?.combatState.currentActionId
      const currentDef = playerCombat.actions.find((a) => a.actionId === currentId)
      const comboTarget = currentDef?.transitionWindows[0]?.targetActionIds[0]
      actionTriggerId = comboTarget ?? playerCombat.defaultActionId
    }

    playtest.submit_player_input({
      actorId: playerActor.actorId,
      moveInput: [mx, mz],
      turnInput: 0,
      actionTriggerId,
      blocking: keysPressed.has('KeyK') || queuedParry,
      parryPressed: queuedParry
    })
    queuedAttack = false
    queuedParry = false
  }

  const syncVisualsAndTelemetry = (): void => {
    diagGroup.clear()
    const diag = playtest.get_diagnostics()

    for (const actor of runtime.list_actors()) {
      const vis = actorVisualRoots.get(actor.actorId)
      if (vis !== undefined) {
        vis.root.position.copy(actor.position)
        vis.root.rotation.set(0, actor.yawRadians, 0)
        PoseAdapter.apply_pose_to_skeleton(actor.displayPose, vis.skeleton, vis.registry)
      }
    }

    for (const sample of diag.traceSamples) {
      const sph = new THREE.Mesh(
        new THREE.SphereGeometry(sample.radius, 8, 8),
        new THREE.MeshBasicMaterial({ color: sample.hit ? 0xef4444 : 0x3b82f6, wireframe: true })
      )
      sph.position.set(...sample.center)
      diagGroup.add(sph)
    }

    for (const anchor of diag.plantedAnchors) {
      const marker = new THREE.Mesh(
        new THREE.SphereGeometry(0.05, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0x22c55e })
      )
      marker.position.set(...anchor.position)
      diagGroup.add(marker)
    }

    telemetryEl.textContent = JSON.stringify({
      tick: runtime.clock.tick,
      simulationTime: Number(runtime.clock.simulationTime.toFixed(3)),
      mode: runtime.clock.mode,
      actors: diag.actorSummaries,
      recentCombatEvents: playtest.recentCombatEvents.slice(-5)
    }, null, 2)
  }

  document.getElementById('btn-step')?.addEventListener('click', () => {
    submitLivePlayerInput()
    playtest.step_once()
    syncVisualsAndTelemetry()
  })
  document.getElementById('btn-play')?.addEventListener('click', () => {
    paused = !paused
    runtime.clock.paused = paused
  })
  document.getElementById('btn-attack')?.addEventListener('click', () => {
    queuedAttack = true
    submitLivePlayerInput()
    if (paused) {
      playtest.step_once()
      syncVisualsAndTelemetry()
    }
  })
  document.getElementById('btn-parry')?.addEventListener('click', () => {
    queuedParry = true
    submitLivePlayerInput()
    if (paused) {
      playtest.step_once()
      syncVisualsAndTelemetry()
    }
  })
  document.getElementById('btn-replay')?.addEventListener('click', () => {
    if (recordedInputs.length > 0) {
      playtest.start_replay(recordedInputs)
      paused = false
      runtime.clock.paused = false
    }
  })
  document.getElementById('btn-reset')?.addEventListener('click', () => {
    playtest.reset_scenario()
    syncVisualsAndTelemetry()
  })

  window.addEventListener('resize', () => {
    const w = stageEl.clientWidth || 760
    const h = stageEl.clientHeight || 520
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    renderer.setSize(w, h)
  })

  const clock = new THREE.Clock()
  syncVisualsAndTelemetry()

  function animate (): void {
    requestAnimationFrame(animate)
    const dt = clock.getDelta()
    if (!paused) {
      submitLivePlayerInput()
      playtest.advance_live(dt)
      syncVisualsAndTelemetry()
    }
    controls.update()
    renderer.render(scene, camera)
  }

  animate()
}

boot_standalone_player().catch((err: unknown) => {
  const statusEl = document.getElementById('status')
  if (statusEl !== null) {
    statusEl.textContent = `Boot error: ${err instanceof Error ? err.message : String(err)}`
  }
})
