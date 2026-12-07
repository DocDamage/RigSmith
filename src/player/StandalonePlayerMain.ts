import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { clone as cloneSkinnedObject } from 'three/examples/jsm/utils/SkeletonUtils.js'
import { EquipmentManager } from '../lib/combat/EquipmentManager.ts'
import { MotionRuntime, type RuntimeActorConfig } from '../lib/motion-runtime/MotionRuntime.ts'
import { PoseAdapter } from '../lib/motion-runtime/PoseBuffer.ts'
import { DiagnosticOverlayPool } from '../lib/playtest/DiagnosticOverlayPool.ts'
import { PlaytestRunner, create_default_test_obstacles } from '../lib/playtest/PlaytestRunner.ts'
import {
  type CombatProfile,
  type ContactTrack,
  type MotionProject,
  type ReplayInputFrame,
  type RigCapabilityProfile,
  type RigIdentityData,
  type SecondaryMotionProfile,
  type TestScenario,
  type TestScenarioActor
} from '../lib/project/ProjectSchema.ts'
import { RigCapabilityMapper } from '../lib/rigging/RigCapabilityMapper.ts'
import { attachment_rig_id, clip_rig_id, matching_animation_assets, resolve_character_asset, resolve_rig_owner, secondary_rig_id } from '../lib/project/ProjectRigReferences.ts'
import { collect_skin_bones, RigIdentityRegistry } from '../lib/rigging/RigIdentityRegistry.ts'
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

interface LoadedGltfAsset {
  scene: THREE.Object3D
  animations: THREE.AnimationClip[]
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

function build_actor_clip_map (
  project: MotionProject,
  actorDef: TestScenarioActor,
  charAsset: MotionProject['assets'][number] | undefined,
  actorAnimations: THREE.AnimationClip[],
  extraAnimAssets: Map<string, LoadedGltfAsset>,
  registry: RigIdentityRegistry
): Map<string, THREE.AnimationClip> {
  const clips = new Map<string, THREE.AnimationClip>()
  const sources = [
    ...(charAsset === undefined ? [] : [{ asset: charAsset, animations: actorAnimations }]),
    ...matching_animation_assets(project, actorDef.rigId, charAsset).map((asset) =>
      ({ asset, animations: extraAnimAssets.get(asset.path)?.animations ?? [] }))
  ]
  const activeBones = new Set(registry.get_registered_bones().map((bone) => bone.name))
  const binds = (clip: THREE.AnimationClip): boolean => clip.tracks.some((track) => {
    const binding = THREE.PropertyBinding.parseTrackName(track.name)
    return activeBones.has(binding.objectName === 'bones' ? binding.objectIndex : binding.nodeName)
  })
  for (const { asset, animations } of sources) {
    if (asset.clipIds === undefined) {
      for (const clip of animations) {
        if (binds(clip) && !clips.has(clip.name)) clips.set(clip.name, clip)
      }
    }
  }
  for (const meta of project.clips) {
    const owner = clip_rig_id(project, meta)
    if (owner !== undefined && owner !== actorDef.rigId) continue
    const matches = sources.filter(({ asset }) =>
      (meta.assetId === undefined || asset.assetId === meta.assetId) &&
      (meta.assetPath === undefined || asset.path === meta.assetPath) &&
      (asset.clipIds === undefined || asset.clipIds.includes(meta.clipId)))
      .flatMap(({ animations }) => animations.filter((clip) => clip.name === meta.name && binds(clip)))
    if (matches.length === 1) clips.set(meta.clipId, matches[0])
  }
  return clips
}

function map_contact_tracks_for_profile (
  tracks: ContactTrack[],
  sourceProfile: RigCapabilityProfile | undefined,
  targetProfile: RigCapabilityProfile,
  clipIdsInActorLib: Set<string>
): Map<string, ContactTrack> {
  const out = new Map<string, ContactTrack>()
  const preferredTracks = tracks.filter((t) => clipIdsInActorLib.has(t.clipId))
  const candidates = preferredTracks

  for (const track of candidates) {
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

function build_actor_rig_profile (
  project: MotionProject,
  actorDef: TestScenarioActor,
  skeleton: THREE.Skeleton,
  registry: RigIdentityRegistry
): RigCapabilityProfile {
  const authored = project.rigProfiles.find((p) => p.rigId === actorDef.rigId)
  const autoProfile = RigCapabilityMapper.build_profile(skeleton, registry)
  if (authored === undefined) {
    return autoProfile
  }

  // Rebind authored limb bone IDs to this actor's registry (matching by boneId or bone name)
  const resolveBoneId = (id: string): string => {
    if (registry.get_bone_by_id(id) !== undefined) return id
    const authoredRig = project.rigs.find((r) => r.rigId === authored.rigId)
    const authoredBoneName = authoredRig?.bones.find((b) => b.boneId === id)?.name
    if (authoredBoneName !== undefined) {
      const found = registry.find_bone_by_name_or_id(authoredBoneName)
      if (found !== undefined) {
        return registry.get_bone_id(found) ?? id
      }
    }
    return id
  }

  const reboundLimbs = authored.supportLimbs
    .map((limb) => ({
      ...limb,
      orderedBoneIds: limb.orderedBoneIds.map(resolveBoneId)
    }))
    .filter((limb) => limb.orderedBoneIds.every((id) => registry.get_bone_by_id(id) !== undefined))

  if (reboundLimbs.length === 0) {
    return autoProfile
  }

  return {
    ...authored,
    rigId: registry.get_rig_id(),
    rootBoneId: resolveBoneId(authored.rootBoneId),
    pelvisBoneId: resolveBoneId(authored.pelvisBoneId),
    supportLimbs: reboundLimbs
  }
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

  const defaultRigs = project.rigs.map((rig) => rig.rigId)
  if (defaultRigs.length === 0) defaultRigs.push('rig_player')
  if (defaultRigs.length === 1) defaultRigs.push(defaultRigs[0])
  const scenario: TestScenario =
    project.scenarios.find((s) => s.scenarioId === config.entryScenarioId) ??
    project.scenarios[0] ??
    {
      scenarioId: 'scn_auto',
      label: 'Standalone Combat Arena',
      seed: 1,
      fixedTickHz: 60,
      obstacles: create_default_test_obstacles(),
      actors: defaultRigs.map((rigId, index) => ({
        actorId: index === 0 ? 'actor_player' : index === 1 ? 'actor_target' : `actor_target_${index}`,
        label: index === 0 ? 'Player' : `Target ${index}`,
        team: index === 0 ? 'player' : 'enemy',
        rigId,
        combatProfileId: project.combatProfiles.find((profile) => profile.rigId === rigId)?.profileId ?? 'combat_default',
        position: [0, 0, index * 1.1],
        yawRadians: index === 0 ? 0 : Math.PI,
        behavior: index === 0 ? 'player-controlled' : 'stationary',
        moveSpeedMps: index === 0 ? 2.8 : 2
      }))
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

  // Load distinct GLTF assets per path (cached) for characters and standalone animation bundles
  const loader = new GLTFLoader()
  const gltfCache = new Map<string, LoadedGltfAsset>()
  const extraAnimAssets = new Map<string, LoadedGltfAsset>()

  const loadGltfCached = async (relPath: string): Promise<LoadedGltfAsset | null> => {
    const existing = gltfCache.get(relPath)
    if (existing !== undefined) return existing
    try {
      const urlPath = relPath.split('/').map(encodeURIComponent).join('/')
      const gltf = await loader.loadAsync(`./assets/${urlPath}`)
      const entry: LoadedGltfAsset = { scene: gltf.scene, animations: gltf.animations }
      gltfCache.set(relPath, entry)
      return entry
    } catch (err) {
      console.warn(`Could not load bundled GLB "./assets/${relPath}":`, err)
      return null
    }
  }

  for (const animAsset of project.assets.filter((a) => a.kind === 'animation')) {
    const loaded = await loadGltfCached(animAsset.path)
    if (loaded !== null) extraAnimAssets.set(animAsset.path, loaded)
  }

  const world = new WorldCollisionBackend(scenario.obstacles)
  const runtime = new MotionRuntime(world)
  const playtest = new PlaytestRunner(runtime)

  const actorVisualRoots = new Map<string, { root: THREE.Object3D, skeleton: THREE.Skeleton, registry: RigIdentityRegistry, assetPath: string | null }>()
  const actorConfigs: RuntimeActorConfig[] = []
  let totalClipsLoaded = 0

  for (const actorDef of scenario.actors) {
    const charAsset = resolve_character_asset(project, actorDef)
    const loadedChar = charAsset !== undefined ? await loadGltfCached(charAsset.path) : null
    if ((charAsset !== undefined && loadedChar === null) || (actorDef.characterAssetId !== undefined && charAsset === undefined)) {
      throw new Error(`Could not load character asset for actor "${actorDef.actorId}".`)
    }

    let visualRoot: THREE.Object3D
    let skeleton: THREE.Skeleton
    const skinnedMeshes: THREE.SkinnedMesh[] = []

    if (loadedChar !== null) {
      visualRoot = cloneSkinnedObject(loadedChar.scene)
      visualRoot.traverse((obj) => {
        if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
          skinnedMeshes.push(obj as THREE.SkinnedMesh)
        }
      })
      if (skinnedMeshes.length === 0) throw new Error(`Actor "${actorDef.actorId}" has no skinned mesh.`)
      skeleton = new THREE.Skeleton(Array.from(collect_skin_bones(skinnedMeshes)))
    } else {
      const rigIdentity = project.rigs.find((r) => r.rigId === actorDef.rigId)
      if (rigIdentity !== undefined && rigIdentity.bones.length > 0) {
        skeleton = build_skeleton_from_identity(rigIdentity)
        const group = new THREE.Group()
        for (const root of skeleton.bones.filter((bone) => bone.parent === null)) group.add(root)
        visualRoot = group
      } else {
        const proc = create_fallback_procedural_rig(actorDef.actorId)
        skeleton = proc.skeleton
        visualRoot = proc.rootGroup
      }
      const helper = new THREE.SkeletonHelper(visualRoot)
      scene.add(helper)
    }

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

    const rigMeta = project.rigs.find((r) => r.rigId === actorDef.rigId)
    const registry = new RigIdentityRegistry(actorDef.rigId, rigMeta?.skeletonType ?? 'human')
    registry.register_skeleton(skeleton, skinnedMeshes, rigMeta)
    if (registry.get_pending_reviews().length > 0) {
      throw new Error(`Actor "${actorDef.actorId}" has unresolved bone identities.`)
    }

    const rigProfile = build_actor_rig_profile(project, actorDef, skeleton, registry)
    const sourceRigProfile = project.rigProfiles.find((p) => p.rigId === actorDef.rigId)

    // Filter attachment anchors to those resolvable on this actor's skeleton
    const equipment = new EquipmentManager()
    const validAnchors = project.attachments.filter((anc) =>
      attachment_rig_id(project, anc) === actorDef.rigId &&
      (registry.get_bone_by_id(anc.parentBoneId) !== undefined ||
        skeleton.bones.some((b) => b.name === anc.exportBoneName))
    )
    equipment.set_anchors(validAnchors)

    const actorCombat =
      project.combatProfiles.find((c) => c.profileId === actorDef.combatProfileId && c.rigId === actorDef.rigId)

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
          startAnchorId: validAnchors[0]?.anchorId ?? 'anc_start',
          endAnchorId: validAnchors[1]?.anchorId ?? 'anc_end',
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

    // Resolve actor-specific secondary motion profile
    const matchingSecondary: SecondaryMotionProfile =
      project.secondaryMotionProfiles.find((sp) =>
        secondary_rig_id(project, sp) === actorDef.rigId
      ) ?? {
        profileId: `sec_${actorDef.actorId}`,
        solverVersion: 'kawaii-ts/1.0.0',
        units: 'meters',
        space: 'world',
        chains: []
      }

    // Resolve actor-specific animation library
    const clipMap = build_actor_clip_map(
      project,
      actorDef,
      charAsset,
      loadedChar?.animations ?? [],
      extraAnimAssets,
      registry
    )
    for (const action of actorCombat?.actions ?? []) {
      if (!clipMap.has(action.clipId)) throw new Error(`Actor "${actorDef.actorId}" cannot bind action clip "${action.clipId}".`)
    }
    totalClipsLoaded += clipMap.size

    const clipIdSet = new Set(clipMap.keys())
    const contactTracks = map_contact_tracks_for_profile(
      project.contactTracks.filter((track) => resolve_rig_owner(project, track.rigId,
        project.clips.filter((clip) => clip.clipId === track.clipId).flatMap((clip) => clip_rig_id(project, clip) ?? [])) === actorDef.rigId),
      sourceRigProfile,
      rigProfile,
      clipIdSet
    )
    const defaultClipId = Array.from(clipMap.keys())[0] ?? 'idle'

    actorVisualRoots.set(actorDef.actorId, {
      root: visualRoot,
      skeleton,
      registry,
      assetPath: charAsset?.path ?? null
    })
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
      secondaryProfile: matchingSecondary,
      equipment,
      clips: clipMap,
      contactTracks,
      defaultClipId
    })
  }

  playtest.setup_scenario(scenario, actorConfigs)
  statusEl.textContent = `Running ${config.projectName} (Runtime ${config.runtimeVersion}, ${actorConfigs.length} actor(s), ${totalClipsLoaded} clip binding(s))`

  const overlayPool = new DiagnosticOverlayPool('StandalonePlayerDiagnostics')
  scene.add(overlayPool.group)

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
    const diag = playtest.get_diagnostics()

    for (const actor of runtime.list_actors()) {
      const vis = actorVisualRoots.get(actor.actorId)
      if (vis !== undefined) {
        vis.root.position.copy(actor.position)
        vis.root.rotation.set(0, actor.yawRadians, 0)
        PoseAdapter.apply_pose_to_skeleton(actor.displayPose, vis.skeleton, vis.registry)
      }
    }

    overlayPool.update(diag.traceSamples, diag.plantedAnchors)

    telemetryEl.textContent = JSON.stringify({
      tick: runtime.clock.tick,
      simulationTime: Number(runtime.clock.simulationTime.toFixed(3)),
      mode: runtime.clock.mode,
      actors: diag.actorSummaries.map((s) => ({
        ...s,
        assetPath: actorVisualRoots.get(s.actorId)?.assetPath ?? null,
        clipCount: runtime.get_actor(s.actorId)?.config.clips.size ?? 0,
        contactTrackCount: runtime.get_actor(s.actorId)?.config.contactTracks.size ?? 0
      })),
      plantedAnchors: diag.plantedAnchors,
      recentCombatEvents: playtest.recentCombatEvents
        .filter((e) => e.outcome !== 'deduplicated')
        .slice(-10)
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
      syncVisualsAndTelemetry()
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
  window.addEventListener('beforeunload', () => {
    overlayPool.dispose()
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
