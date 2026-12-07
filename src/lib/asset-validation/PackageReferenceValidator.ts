import { type MotionProject, type ReplayInputFrame } from '../project/ProjectSchema.ts'
import {
  attachment_rig_id, clip_rig_id, matching_animation_assets, resolve_character_asset, resolve_rig_owner, secondary_rig_id
} from '../project/ProjectRigReferences.ts'
import { type FinalPackageIssue } from './UniversalExportCenter.ts'

interface GlbNode {
  name?: string
  children?: number[]
  skin?: number
  mesh?: number
  extras?: { m2mBoneId?: string, m2mRigId?: string }
}

interface GlbDocument {
  scene?: number
  scenes?: Array<{ nodes?: number[] }>
  nodes?: GlbNode[]
  skins?: Array<{ joints: number[] }>
  buffers?: Array<{ uri?: string }>
  images?: Array<{ uri?: string }>
  accessors?: Array<{ max?: number[] }>
  animations?: Array<{
    name?: string
    channels: Array<{ target: { node?: number, path: string } }>
    samplers: Array<{ input: number }>
  }>
}

function read_glb_document (bytes: Uint8Array): GlbDocument {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const length = view.getUint32(12, true)
  if (view.getUint32(16, true) !== 0x4E4F534A || length > bytes.length - 20) throw new Error('Invalid GLB JSON chunk.')
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length))) as GlbDocument
}

export function verify_package_references (options: {
  project: MotionProject
  glbs: Map<string, Uint8Array>
  standalone: boolean
  entryScenarioId?: string | null
  recordedInputs: ReplayInputFrame[]
}): FinalPackageIssue[] {
  const { project, glbs, standalone, entryScenarioId, recordedInputs } = options
  const issues: FinalPackageIssue[] = []
  const error = (code: string, target: string, message: string): void => {
    issues.push({ severity: 'error', code, target, message: `${target}: ${message}` })
  }
  const index = <T>(entries: T[], idFor: (entry: T) => string, target: string): Map<string, T> => {
    const table = new Map<string, T>()
    for (const entry of entries) {
      const id = idFor(entry)
      if (id === '' || table.has(id)) error('INVALID_OR_DUPLICATE_ID', target, `Missing or duplicate ID "${id}".`)
      table.set(id, entry)
    }
    return table
  }
  const rigs = index(project.rigs, (rig) => rig.rigId, 'rigs')
  const assets = index(project.assets, (asset) => asset.assetId, 'assets')
  const combat = index(project.combatProfiles, (profile) => profile.profileId, 'combat profiles')
  const scenarios = index(project.scenarios, (scenario) => scenario.scenarioId, 'scenarios')
  index(project.rigProfiles, (profile) => profile.rigId, 'rig capability profiles')
  const bones = new Map(project.rigs.map((rig) => [rig.rigId, index(rig.bones, (bone) => bone.boneId, rig.rigId)]))
  const checkRig = (rigId: string | undefined, target: string): void => {
    if (rigId === undefined || !rigs.has(rigId)) error('UNRESOLVED_RIG_REF', target, `Cannot resolve rig "${rigId ?? '(unspecified)'}".`)
  }
  const checkBone = (rigId: string | undefined, boneId: string, target: string, code = 'UNRESOLVED_BONE_REF'): void => {
    if (rigId === undefined || bones.get(rigId)?.has(boneId) !== true) {
      error(code, target, `Bone "${boneId}" is missing from rig "${rigId ?? '(unspecified)'}".`)
    }
  }
  const clipOwners = new Map(project.clips.map((clip) => [clip, clip_rig_id(project, clip)]))
  const clipsFor = (rigId: string | undefined): MotionProject['clips'] =>
    rigId === undefined ? [] : project.clips.filter((clip) => clipOwners.get(clip) === rigId)
  const clipOwner = (clipId: string, rigId?: string): string | undefined => resolve_rig_owner(project, rigId,
    project.clips.filter((clip) => clip.clipId === clipId).flatMap((clip) => clipOwners.get(clip) ?? []))
  const checkClip = (rigId: string | undefined, id: string, target: string): MotionProject['clips'][number] | undefined => {
    const clip = clipsFor(rigId).find((clip) => clip.clipId === id)
    if (clip === undefined) error('UNRESOLVED_CLIP_REF', target, `Clip "${id}" is missing from rig "${rigId ?? '(unspecified)'}".`)
    return clip
  }
  const owners = <T>(entries: T[], rigFor: (entry: T) => string | undefined): Map<string, T[]> => {
    const groups = new Map<string, T[]>()
    for (const entry of entries) {
      const id = rigFor(entry) ?? ''
      const group = groups.get(id) ?? []
      group.push(entry)
      groups.set(id, group)
    }
    return groups
  }
  const anchors = owners(project.attachments, (anchor) => attachment_rig_id(project, anchor))
  const secondary = owners(project.secondaryMotionProfiles, (profile) => secondary_rig_id(project, profile))
  const anchorsFor = (rigId: string) => anchors.get(rigId) ?? []
  const chainsFor = (rigId: string) => (secondary.get(rigId) ?? []).flatMap((profile) => profile.chains)
  const checkAnchor = (rigId: string, id: string, target: string): void => {
    if (!anchorsFor(rigId).some((anchor) => anchor.anchorId === id)) {
      error('UNRESOLVED_ANCHOR_REF', target, `Anchor "${id}" is missing from rig "${rigId}".`)
    }
  }
  for (const rig of project.rigs) {
    index(rig.skins, (skin) => skin.skinId, rig.rigId)
    index(anchorsFor(rig.rigId), (anchor) => anchor.anchorId, rig.rigId)
    index(chainsFor(rig.rigId), (chain) => chain.chainId, rig.rigId)
    index(clipsFor(rig.rigId), (clip) => clip.clipId, rig.rigId)
    for (const bone of rig.bones) {
      if (bone.parentBoneId !== null) checkBone(rig.rigId, bone.parentBoneId, bone.boneId)
      const visited = new Set([bone.boneId])
      let parentId = bone.parentBoneId
      while (parentId !== null) {
        if (visited.has(parentId)) {
          error('CYCLIC_BONE_PARENT', bone.boneId, `Bone hierarchy has a cycle in rig "${rig.rigId}".`)
          break
        }
        visited.add(parentId)
        parentId = bones.get(rig.rigId)?.get(parentId)?.parentBoneId ?? null
      }
    }
    for (const id of Object.keys(rig.exportNameMap)) checkBone(rig.rigId, id, rig.rigId)
    for (const skin of rig.skins) {
      for (const id of skin.jointBoneIds) checkBone(rig.rigId, id, skin.skinId)
      if (skin.inverseBindMatricesCount !== skin.jointBoneIds.length || new Set(skin.jointBoneIds).size !== skin.jointBoneIds.length) {
        error('INVALID_SKIN_BINDING', skin.skinId, 'Joints and inverse bind matrices must correspond one-to-one.')
      }
    }
  }
  for (const asset of project.assets) {
    if (asset.rigId !== undefined) checkRig(asset.rigId, asset.assetId)
    for (const clipId of asset.clipIds ?? []) {
      const rigId = clipOwner(clipId, asset.rigId)
      const clip = checkClip(rigId, clipId, asset.assetId)
      if (clip?.assetPath !== undefined && clip.assetPath !== asset.path && asset.kind === 'animation') {
        error('ASSET_CLIP_MISMATCH', asset.assetId, `Clip "${clipId}" declares a different source asset.`)
      }
    }
  }
  for (const clip of project.clips) {
    const rigId = clipOwners.get(clip)
    checkRig(rigId, clip.clipId)
    if (!Number.isFinite(clip.duration) || clip.duration < 0) error('INVALID_CLIP_DURATION', clip.clipId, 'Clip duration must be finite and nonnegative.')
    if (clip.assetPath !== undefined && !project.assets.some((asset) =>
      asset.path === clip.assetPath && asset.kind !== 'weapon' && (asset.rigId === undefined || asset.rigId === rigId))) {
      error('UNRESOLVED_CLIP_ASSET', clip.clipId, `Source asset "${clip.assetPath}" is missing or belongs to a different rig.`)
    }
    if (clip.assetId !== undefined) {
      const source = assets.get(clip.assetId)
      if (source === undefined || source.kind === 'weapon' || (source.rigId !== undefined && source.rigId !== rigId) ||
        (clip.assetPath !== undefined && source.path !== clip.assetPath)) {
        error('UNRESOLVED_CLIP_ASSET', clip.clipId, `Source asset "${clip.assetId}" is missing, mismatched, or belongs to a different rig.`)
      }
    }
  }
  for (const [rigId, entries] of anchors) {
    for (const entry of entries) {
      checkBone(rigId, entry.parentBoneId, entry.anchorId, 'UNRESOLVED_ATTACHMENT_BONE_REF')
      if (entry.parentAssetId !== null) {
        const parent = assets.get(entry.parentAssetId)
        if (parent === undefined || (parent.rigId !== undefined && parent.rigId !== rigId)) {
          error('UNRESOLVED_ATTACHMENT_ASSET', entry.anchorId, `Parent asset "${entry.parentAssetId}" is missing or belongs to a different rig.`)
        }
      }
      if (entry.offhandTargetAnchorId != null) checkAnchor(rigId, entry.offhandTargetAnchorId, entry.anchorId)
    }
  }
  for (const [rigId, profiles] of secondary) {
    for (const profile of profiles) {
      checkRig(rigId, profile.profileId)
      for (const chain of profile.chains) {
        for (const id of [...chain.boneIds, ...chain.colliders.map((collider) => collider.boneId)]) checkBone(rigId, id, chain.chainId)
        if (chain.terminalBoneId !== null) checkBone(rigId, chain.terminalBoneId, chain.chainId)
      }
    }
  }
  for (const wing of project.wingProfiles ?? []) {
    const rigId = resolve_rig_owner(project, wing.rigId)
    for (const id of [wing.shoulderBoneId, wing.elbowBoneId, wing.wristBoneId, ...wing.digitBoneIds.flat()]) {
      if (id !== null) checkBone(rigId, id, wing.wingId)
    }
  }
  for (const tail of project.tailConfigs ?? []) {
    const rigId = resolve_rig_owner(project, tail.rigId, project.rigProfiles.filter((profile) =>
      profile.secondaryChainIds.includes(tail.chainId)).map((profile) => profile.rigId))
    if (rigId === undefined || !chainsFor(rigId).some((chain) => chain.chainId === tail.chainId)) {
      error('UNRESOLVED_TAIL_CHAIN', tail.chainId, `Tail chain is missing from rig "${rigId ?? '(unspecified)'}".`)
    }
  }
  for (const report of project.anatomyReports ?? []) {
    const ids = [
      report.rootBoneId, report.pelvisBoneId, ...report.proposedAttachmentBoneIds,
      ...report.chains.flatMap((chain) => chain.boneIds),
      ...report.ambiguousJoints.map((joint) => joint.boneId),
      ...report.meshStats.map((stats) => stats.boneId),
      ...report.proposedProfile.supportLimbs.flatMap((limb) => limb.orderedBoneIds),
      ...report.proposedSecondaryChains.flatMap((chain) => [
        ...chain.boneIds, ...(chain.terminalBoneId === null ? [] : [chain.terminalBoneId]),
        ...chain.colliders.map((collider) => collider.boneId)
      ]),
      ...report.proposedWings.flatMap((wing) => [...wing.mainChainBoneIds, ...wing.digitChainsBoneIds.flat()])
    ]
    for (const id of new Set(ids)) checkBone(report.rigId, id, report.reportId)
  }
  for (const profile of project.rigProfiles) {
    const { rigId, profileId } = profile
    checkRig(rigId, profileId)
    for (const id of [profile.rootBoneId, profile.pelvisBoneId]) checkBone(rigId, id, profileId)
    index(profile.supportLimbs, (limb) => limb.limbId, profileId)
    for (const limb of profile.supportLimbs) {
      for (const id of [...limb.orderedBoneIds, ...limb.jointLimits.map((limit) => limit.boneId)]) {
        checkBone(rigId, id, limb.limbId, 'UNRESOLVED_LIMB_BONE_REF')
      }
    }
    for (const id of profile.attachmentAnchorIds) checkAnchor(rigId, id, profileId)
    for (const id of profile.secondaryChainIds) {
      if (!chainsFor(rigId).some((chain) => chain.chainId === id)) error('UNRESOLVED_SECONDARY_CHAIN', profileId, `Chain "${id}" is missing from rig "${rigId}".`)
    }
    const profiles = project.combatProfiles.filter((entry) => entry.rigId === rigId)
    for (const id of profile.hurtboxIds) {
      if (!profiles.some((entry) => entry.hurtboxes.some((hurtbox) => hurtbox.hurtboxId === id))) {
        error('UNRESOLVED_HURTBOX_REF', profileId, `Hurtbox "${id}" is missing from rig "${rigId}".`)
      }
    }
    for (const id of Object.values(profile.actionMappings)) checkClip(rigId, id, profileId)
  }
  for (const track of project.contactTracks) {
    const rigId = clipOwner(track.clipId, track.rigId)
    const clip = checkClip(rigId, track.clipId, track.trackId)
    const profile = project.rigProfiles.find((entry) => entry.rigId === rigId)
    if (!profile?.supportLimbs.some((limb) => limb.limbId === track.limbId)) {
      error('UNRESOLVED_CONTACT_LIMB', track.trackId, `Support limb "${track.limbId}" is missing from rig "${rigId ?? '(unspecified)'}".`)
    }
    for (const window of [...track.intervals, ...track.manualOverrides]) {
      if (!Number.isFinite(window.startTime) || !Number.isFinite(window.endTime) || window.startTime < 0 ||
        window.startTime > window.endTime || (clip !== undefined && window.endTime > clip.duration + 1e-5)) {
        error('INVALID_CONTACT_TIME', track.trackId, `Contact range ${window.startTime}–${window.endTime} is outside clip "${track.clipId}".`)
      }
      if ('limbId' in window && window.limbId !== track.limbId) {
        error('INVALID_CONTACT_OVERRIDE_LIMB', track.trackId, `Override references "${window.limbId}" instead of its track limb "${track.limbId}".`)
      }
    }
  }
  for (const stack of project.animationStacks ?? []) {
    const rigId = clipOwner(stack.targetClipId, stack.rigId)
    checkClip(rigId, stack.targetClipId, stack.stackId)
    index(stack.layers, (layer) => layer.layerId, stack.stackId)
    for (const layer of stack.layers) {
      if (layer.sourceClipId !== null) checkClip(rigId, layer.sourceClipId, layer.layerId)
      for (const boneId of [...layer.boneMask.boneIds, ...layer.keyframes.map((key) => key.boneId)]) checkBone(rigId, boneId, layer.layerId)
    }
  }
  for (const bake of project.bakes) {
    const rigId = clipOwner(bake.clipId, bake.rigId)
    checkClip(rigId, bake.clipId, bake.bakeId)
    for (const id of bake.bakedBoneIds) checkBone(rigId, id, bake.bakeId)
  }
  for (const recipe of project.recipes) {
    for (const id of recipe.selectedModelIds) {
      if (assets.get(id)?.kind !== 'character' && !rigs.has(id)) error('UNRESOLVED_RECIPE_MODEL', recipe.recipeId, `Model "${id}" is missing.`)
    }
    for (const id of recipe.selectedClipIds) {
      if (!project.clips.some((clip) => clip.clipId === id)) error('UNRESOLVED_RECIPE_CLIP', recipe.recipeId, `Clip "${id}" is missing.`)
    }
  }
  for (const profile of project.combatProfiles) {
    const { profileId, rigId } = profile
    checkRig(rigId, profileId)
    const actions = index(profile.actions, (action) => action.actionId, profileId)
    const traces = index(profile.traces, (trace) => trace.traceId, profileId)
    index(profile.hurtboxes, (hurtbox) => hurtbox.hurtboxId, profileId)
    if (actions.size > 0 && !actions.has(profile.defaultActionId)) error('UNRESOLVED_DEFAULT_ACTION', profileId, `Default action "${profile.defaultActionId}" is missing.`)
    if (profile.defaultReactionClipId !== undefined) checkClip(rigId, profile.defaultReactionClipId, profileId)
    for (const trace of profile.traces) {
      checkAnchor(rigId, trace.startAnchorId, trace.traceId)
      checkAnchor(rigId, trace.endAnchorId, trace.traceId)
    }
    for (const hurtbox of profile.hurtboxes) checkBone(rigId, hurtbox.boneId, hurtbox.hurtboxId)
    for (const action of profile.actions) {
      checkClip(rigId, action.clipId, action.actionId)
      if (action.reactionClipId !== undefined) {
        const defenders = new Set(project.scenarios.flatMap((scenario) => scenario.actors
          .filter((attacker) => attacker.combatProfileId === profileId)
          .flatMap((attacker) => scenario.actors.filter((actor) => actor.team !== attacker.team).map((actor) => actor.rigId))))
        if (defenders.size === 0) defenders.add(rigId)
        for (const defender of defenders) checkClip(defender, action.reactionClipId, action.actionId)
      }
      for (const window of action.activeTraceWindows) {
        if (!traces.has(window.traceId)) error('UNRESOLVED_ATTACK_TRACE', action.actionId, `Trace "${window.traceId}" is missing from "${profileId}".`)
      }
      for (const id of action.transitionWindows.flatMap((window) => window.targetActionIds)) {
        if (!actions.has(id)) error('UNRESOLVED_TRANSITION_ACTION', action.actionId, `Action "${id}" is missing from "${profileId}".`)
      }
    }
  }
  for (const graph of project.combatGraphs ?? []) {
    const profile = combat.get(graph.profileId)
    const nodes = index(graph.nodes, (node) => node.nodeId, graph.graphId)
    if (profile === undefined) error('UNRESOLVED_GRAPH_PROFILE', graph.graphId, `Combat profile "${graph.profileId}" is missing.`)
    if (nodes.size > 0 && !nodes.has(graph.entryNodeId)) error('UNRESOLVED_GRAPH_ENTRY', graph.graphId, `Entry node "${graph.entryNodeId}" is missing.`)
    for (const edge of graph.edges) {
      if (!nodes.has(edge.fromNodeId) || !nodes.has(edge.toNodeId)) error('UNRESOLVED_GRAPH_EDGE', edge.edgeId, 'Edge references a missing node.')
    }
    for (const node of graph.nodes) {
      if (node.kind === 'idle') continue
      checkClip(profile?.rigId, node.clipId, node.nodeId)
      if (!profile?.traces.some((trace) => trace.traceId === node.traceId)) error('UNRESOLVED_GRAPH_TRACE', node.nodeId, `Trace "${node.traceId}" is missing.`)
    }
  }
  if (entryScenarioId != null && !scenarios.has(entryScenarioId)) {
    error('UNRESOLVED_ENTRY_SCENARIO', entryScenarioId, 'Standalone entry scenario is missing.')
  }
  const documents = new Map<string, GlbDocument>()
  for (const [path, bytes] of glbs) {
    const doc = read_glb_document(bytes)
    documents.set(path, doc)
    if (standalone && [...(doc.buffers ?? []), ...(doc.images ?? [])].some((resource) =>
      resource.uri !== undefined && !resource.uri.startsWith('data:'))) {
      error('EXTERNAL_GLB_RESOURCE', path, 'Standalone GLB buffers and images must be embedded.')
    }
  }
  const verifyActorAssets = (rigId: string, target: string, character: MotionProject['assets'][number] | undefined, required: MotionProject['clips']): void => {
    const document = character === undefined ? undefined : documents.get(character.path)
    if (document === undefined) {
      if (character !== undefined || required.length > 0) error('UNLOADABLE_ACTOR_ASSET', target, 'Actor requires a loadable character GLB.')
      return
    }
    const nodes = document.nodes ?? []
    const visible = new Set<number>()
    const visit = (id: number): void => {
      if (visible.has(id)) return
      visible.add(id)
      for (const child of nodes[id]?.children ?? []) visit(child)
    }
    for (const id of document.scenes?.[document.scene ?? 0]?.nodes ?? []) visit(id)
    const skinNodes = Array.from(visible, (id) => nodes[id]).filter((node) => node.mesh !== undefined && node.skin !== undefined)
    const joints = new Set(skinNodes.flatMap((node) => document.skins?.[node.skin!]?.joints ?? []))
    if (joints.size === 0) error('UNSKINNED_ACTOR_ASSET', target, `Character "${character!.path}" has no skinned mesh in its default scene.`)
    if (skinNodes.some((node) => node.extras?.m2mRigId !== undefined && node.extras.m2mRigId !== rigId)) {
      error('FOREIGN_ACTOR_SKIN', target, `Character "${character!.path}" includes a skin assigned to a different rig.`)
    }
    const jointNodes = Array.from(joints).map((id) => nodes[id])
    const names = new Set(jointNodes.flatMap((node) => node.name ?? []))
    const embedded = jointNodes.flatMap((node) => node.extras?.m2mBoneId ?? [])
    const ids = new Set(embedded)
    if (embedded.length !== ids.size) error('DUPLICATE_ACTOR_BONE_ID', target, 'Character GLB contains duplicate embedded bone IDs.')
    for (const bone of rigs.get(rigId)?.bones ?? []) {
      if (!ids.has(bone.boneId) && !names.has(bone.name) && !names.has(rigs.get(rigId)?.exportNameMap[bone.boneId] ?? bone.exportName ?? bone.name)) {
        error('UNBOUND_ACTOR_BONE', target, `Bone "${bone.boneId}" cannot bind to "${character!.path}".`)
      }
    }
    const sources = [character!, ...matching_animation_assets(project, rigId, character)]
    for (const clip of required) {
      const bindings = sources.filter((asset) => (clip.assetPath === undefined || asset.path === clip.assetPath) &&
        (asset.clipIds === undefined || asset.clipIds.includes(clip.clipId))).flatMap((asset) => {
        const source = documents.get(asset.path)
        return (source?.animations ?? []).filter((animation) => animation.name === clip.name).map((animation) => ({ source: source!, animation }))
      })
      const binding = bindings[0]
      if (bindings.length !== 1 || !binding.animation.channels.some((channel) => {
        const nodeId = channel.target.node
        if (nodeId === undefined || channel.target.path === 'weights') return false
        const name = binding.source.nodes?.[nodeId]?.name
        return binding.source === document ? joints.has(nodeId) : name !== undefined && names.has(name)
      })) {
        error('UNBOUND_ACTOR_CLIP', target, `Clip "${clip.clipId}" cannot bind uniquely to the actor's skeleton.`)
        continue
      }
      const endTimes = binding.animation.samplers.flatMap((sampler) => binding.source.accessors?.[sampler.input]?.max?.[0] ?? [])
      if (endTimes.length > 0 && Math.abs(Math.max(...endTimes) - clip.duration) > 1e-3) {
        error('ACTOR_CLIP_DURATION_MISMATCH', target, `Clip "${clip.clipId}" duration differs from its packaged animation.`)
      }
    }
  }
  for (const scenario of project.scenarios) {
    const actors = index(scenario.actors, (actor) => actor.actorId, scenario.scenarioId)
    index(scenario.obstacles, (obstacle) => obstacle.obstacleId, scenario.scenarioId)
    for (const actor of scenario.actors) {
      const { rigId, actorId } = actor
      checkRig(rigId, actorId)
      const profile = combat.get(actor.combatProfileId)
      if (profile?.rigId !== rigId) error('UNRESOLVED_ACTOR_COMBAT_REF', actorId, `Combat profile "${actor.combatProfileId}" is missing from rig "${rigId}".`)
      for (const id of actor.scriptedActionIds ?? []) {
        if (!profile?.actions.some((action) => action.actionId === id)) error('UNRESOLVED_SCRIPTED_ACTION', actorId, `Scripted action "${id}" is missing.`)
      }
      const asset = resolve_character_asset(project, actor)
      if (asset === undefined && (actor.characterAssetId !== undefined || project.assets.some((entry) => entry.kind === 'character'))) {
        error('UNRESOLVED_ACTOR_ASSET', actorId, `Cannot select character asset "${actor.characterAssetId ?? '(unspecified)'}" for rig "${rigId}".`)
      }
      if (standalone) verifyActorAssets(rigId, actorId, asset, clipsFor(rigId))
    }
    for (const pair of project.pairedInteractions ?? []) {
      const initiator = actors.get(pair.initiatorActorId)
      const responder = actors.get(pair.responderActorId)
      if (initiator === undefined || responder === undefined) continue
      if (!combat.get(initiator.combatProfileId)?.actions.some((action) => action.actionId === pair.initiatorActionId)) {
        error('UNRESOLVED_PAIRED_ACTION', pair.interactionId, `Initiator action "${pair.initiatorActionId}" is missing.`)
      }
      checkClip(responder.rigId, pair.responderReactionClipId, pair.interactionId)
    }
  }
  for (const pair of project.pairedInteractions ?? []) {
    if (!project.scenarios.some((scenario) => [pair.initiatorActorId, pair.responderActorId].every((id) =>
      scenario.actors.some((actor) => actor.actorId === id)))) {
      error('UNRESOLVED_PAIRED_ACTORS', pair.interactionId, 'Paired actors must share a scenario.')
    }
  }
  const entry = entryScenarioId == null ? project.scenarios[0] : scenarios.get(entryScenarioId)
  for (const frame of recordedInputs) {
    const actor = entry?.actors.find((actor) => actor.actorId === frame.actorId)
    if (actor === undefined || (frame.actionTriggerId !== null && !combat.get(actor.combatProfileId)?.actions.some((action) =>
      action.actionId === frame.actionTriggerId))) {
      error('UNRESOLVED_REPLAY_INPUT', frame.actorId, 'Replay input references an actor or action outside the entry scenario.')
    }
  }
  if (standalone && project.scenarios.length === 0) {
    for (const asset of project.assets.filter((asset) => asset.kind === 'character')) {
      const rigId = resolve_rig_owner(project, asset.rigId)
      if (rigId !== undefined) verifyActorAssets(rigId, asset.assetId, asset, clipsFor(rigId))
    }
  }
  return issues
}
