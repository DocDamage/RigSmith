import { Vector3 } from 'three'
import { PoseAdapter } from '../../motion-runtime/PoseBuffer.ts'
import { create_default_test_obstacles } from '../../playtest/PlaytestRunner.ts'
import {
  type ContactTrack,
  type ReplayInputFrame,
  type RigCapabilityProfile,
  type TargetBehaviorType,
  type TestScenario
} from '../../project/ProjectSchema.ts'
import { RigIdentityRegistry } from '../../rigging/RigIdentityRegistry.ts'
import { split_rig_project } from '../WorkbenchRigProject.ts'
import { type WorkbenchSession } from '../WorkbenchSession.ts'
import { escape_html, render_shared_timeline, type WorkspaceController } from './WorkspaceController.ts'

/** Studio & Test tab: playtest scenarios, multi-character studio and diagnostics. */
export class StudioTestWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null

  constructor (session: WorkbenchSession) {
    this.session = session
  }

  public render (body: HTMLElement): void {
    this.body = body
    const timelineHtml = render_shared_timeline(this.session)
    const diag = this.session.playtest.get_diagnostics()
    const playerActor = this.session.runtime.get_actor('actor_player')
    const studioChars = this.session.studio.list_characters()
    const actorLines = diag.actorSummaries.map(
      (a) => `${a.actorId}: HP=${a.health} Stamina=${Math.round(a.stamina)} Action=${a.currentActionId ?? 'idle'} ${a.blocking ? '[BLOCK]' : ''}`
    ).join('\n')
    const mmInfo = this.session.editor.locomotionMode === 'motion-matching'
      ? ` | MM Clip: <code>${escape_html(playerActor?.lastMotionMatchClipId ?? 'none')}</code>`
      : ''
    body.innerHTML = `
      ${timelineHtml}
      <div class="m2m-wb-card">
        <strong>Standalone Test Mode (60 Hz)</strong>
        <div>Contacts: <strong>${this.session.project.contactTracks.length}</strong> | Actors: <strong>${studioChars.length}</strong>${mmInfo}</div>
        <div class="m2m-wb-row">
          <label>Locomotion
            <select id="wb-locomotion-mode" class="m2m-wb-btn">
              <option value="clip" ${this.session.editor.locomotionMode === 'clip' ? 'selected' : ''}>Standard Clip</option>
              <option value="motion-matching" ${this.session.editor.locomotionMode === 'motion-matching' ? 'selected' : ''}>Motion Matching</option>
            </select>
          </label>
          <button type="button" class="m2m-wb-btn" id="wb-test-move-turn">Move + Turn Step</button>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-start-test">${this.session.testModeActive ? 'Restart Test' : 'Launch Test Arena'}</button>
          <button type="button" class="m2m-wb-btn" id="wb-step-test">Step 1 Tick</button>
          <button type="button" class="m2m-wb-btn" id="wb-pause-test">${this.session.runtime.clock.paused ? 'Resume' : 'Pause'}</button>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-trigger-attack">Attack / Combo</button>
          <button type="button" class="m2m-wb-btn" id="wb-trigger-parry">Parry</button>
          <select id="wb-target-behavior" class="m2m-wb-btn">
            <option value="stationary">Target: Stationary</option>
            <option value="crossing">Target: Crossing</option>
            <option value="blocking">Target: Blocking</option>
            <option value="scripted-attack">Target: Scripted Attack</option>
          </select>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-record-toggle">Record Inputs</button>
          <button type="button" class="m2m-wb-btn" id="wb-replay-run">Replay</button>
          <label><input type="checkbox" id="wb-show-3d-diag" ${this.session.showDiagnostics3D ? 'checked' : ''} /> 3D Overlays</label>
        </div>
      </div>
      <div class="m2m-wb-card">
        <strong>Multi-Character Scene Studio (#8)</strong>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-studio-paired">Trigger Paired Grab</button>
          <button type="button" class="m2m-wb-btn" id="wb-studio-proportions">Evaluate Proportions</button>
        </div>
      </div>
      <div class="m2m-wb-log">${escape_html(actorLines ? `${this.session.lastLog}\n${actorLines}` : this.session.lastLog)}</div>
    `
    this.bind_test_actions()
  }

  private bind_test_actions (): void {
    this.body?.querySelector<HTMLSelectElement>('#wb-locomotion-mode')?.addEventListener('change', (e) => {
      this.session.editor.locomotionMode = (e.target as HTMLSelectElement).value as 'clip' | 'motion-matching'
      if (this.session.editor.locomotionMode === 'motion-matching') {
        const meshes = this.session.editor.meshes
        const profile = this.session.project.rigProfiles[0]
        if (meshes.length > 0 && profile !== undefined && this.session.editor.motionMatching.get_database().frames.length === 0) {
          this.session.editor.motionMatching.build_database({
            clips: this.session.get_editor_clips(),
            skeleton: this.session.editor.skeleton,
            registry: this.session.editor.registry,
            restPose: PoseAdapter.capture_rest_pose(this.session.editor.skeleton, this.session.editor.registry),
            profile,
            sampleRateHz: 15
          })
        }
        this.session.runtime.set_actor_locomotion_mode('actor_player', 'motion-matching', this.session.editor.motionMatching)
      } else {
        this.session.runtime.set_actor_locomotion_mode('actor_player', 'clip')
      }
      this.session.log(`Locomotion mode set to "${this.session.editor.locomotionMode}".`)
    })
    this.body?.querySelector('#wb-test-move-turn')?.addEventListener('click', () => {
      if (!this.session.testModeActive) this.launch_test_scenario()
      this.session.playtest.submit_player_input({
        actorId: 'actor_player',
        moveInput: [0.8, 0.6],
        turnInput: 0.9,
        actionTriggerId: null,
        blocking: false,
        parryPressed: false
      })
      const summary = this.session.playtest.step_once()
      this.session.update_3d_diagnostics()
      const p = this.session.runtime.get_actor('actor_player')
      this.session.log(`Moved tick ${summary.tick} (${this.session.editor.locomotionMode}${p?.lastMotionMatchClipId ? ` -> ${p.lastMotionMatchClipId}` : ''}).`)
    })
    this.body?.querySelector('#wb-start-test')?.addEventListener('click', () => {
      this.launch_test_scenario()
    })
    this.body?.querySelector('#wb-step-test')?.addEventListener('click', () => {
      const summary = this.session.playtest.step_once()
      if (summary.combatEvents.length > 0) {
        this.session.hitboxDebugger.record_events(summary.tick, summary.simulationTime, summary.combatEvents)
      }
      this.session.update_3d_diagnostics()
      this.session.log(`Stepped tick ${summary.tick} (${summary.combatEvents.length} combat event(s)).`)
    })
    this.body?.querySelector('#wb-pause-test')?.addEventListener('click', () => {
      this.session.runtime.clock.paused = !this.session.runtime.clock.paused
      this.session.render()
    })
    this.body?.querySelector('#wb-trigger-attack')?.addEventListener('click', () => {
      const actionId = this.session.project.combatProfiles[0]?.defaultActionId ?? 'act_slash_1'
      this.session.playtest.submit_player_input({
        actorId: 'actor_player',
        moveInput: [0, 0],
        turnInput: 0,
        actionTriggerId: actionId,
        blocking: false,
        parryPressed: false
      })
      this.session.render()
    })
    this.body?.querySelector('#wb-trigger-parry')?.addEventListener('click', () => {
      this.session.playtest.submit_player_input({
        actorId: 'actor_player',
        moveInput: [0, 0],
        turnInput: 0,
        actionTriggerId: null,
        blocking: true,
        parryPressed: true
      })
      this.session.render()
    })
    this.body?.querySelector<HTMLSelectElement>('#wb-target-behavior')?.addEventListener('change', (e) => {
      const behavior = (e.target as HTMLSelectElement).value as TargetBehaviorType
      this.session.playtest.set_target_behavior('actor_target', behavior, [this.session.project.combatProfiles[0]?.defaultActionId ?? 'act_slash_1'])
    })
    this.body?.querySelector('#wb-record-toggle')?.addEventListener('click', () => {
      this.session.playtest.start_recording()
      this.session.log('Recording playtest inputs...')
    })
    this.body?.querySelector('#wb-replay-run')?.addEventListener('click', () => {
      try {
        const frames: ReplayInputFrame[] = this.session.playtest.stop_recording()
        this.session.playtest.start_replay(frames)
        this.session.log(`Replaying ${frames.length} input frame(s) deterministically.`)
      } catch (err) {
        this.session.log(err instanceof Error ? err.message : String(err))
      }
    })
    this.body?.querySelector<HTMLInputElement>('#wb-show-3d-diag')?.addEventListener('change', (e) => {
      this.session.showDiagnostics3D = (e.target as HTMLInputElement).checked
      this.session.overlayPool.group.visible = this.session.showDiagnostics3D
    })
    this.body?.querySelector('#wb-studio-paired')?.addEventListener('click', () => {
      if (!this.session.testModeActive) this.launch_test_scenario()
      const ok = this.session.studio.trigger_paired_interaction('pair_default_clash', this.session.playtest)
      this.session.update_3d_diagnostics()
      this.session.log(ok ? 'Triggered synchronized paired interaction between Player and Target.' : 'Launch Test Arena first to trigger paired interaction.')
    })
    this.body?.querySelector('#wb-studio-proportions')?.addEventListener('click', () => {
      if (this.session.studio.list_characters().length < 2) this.launch_test_scenario()
      const rep = this.session.studio.evaluate_proportion_interaction('actor_player', 'actor_target')
      this.session.log(rep !== null ? rep.notes : 'Need 2 studio characters to evaluate proportions.')
    })
  }

  private launch_test_scenario (): void {
    const meshes = this.session.editor.meshes
    if (meshes.length === 0) {
      this.session.log('Load a character first before launching Test Mode.')
      return
    }
    this.session.sync_from_host()
    if (this.session.editor.registry.get_pending_reviews().length > 0 || this.session.project.combatProfiles[0] === undefined) {
      this.session.log('Review this character’s bone identities before launching Test Mode.')
      return
    }
    const skel = this.session.editor.skeleton
    const profile = this.session.project.rigProfiles[0]
    const combat = this.session.project.combatProfiles[0]
    const sec = this.session.project.secondaryMotionProfiles[0]
    const clips = this.session.get_editor_clips()
    const defaultClipId = this.session.get_editor_clip_id() ?? Array.from(clips.keys())[0] ?? 'idle'

    const targetEditor = Array.from(this.session.editors.values()).find((editor) =>
      editor !== this.session.editor && editor.initialized && editor.registry.get_pending_reviews().length === 0)
    const full = this.session.get_project()
    const targetProject = targetEditor === undefined ? this.session.project : split_rig_project(full, targetEditor.registry.get_rig_id(), true)
    const targetSkel = targetEditor?.skeleton ?? skel.clone()
    const targetReg = targetEditor?.registry ?? new RigIdentityRegistry(profile.rigId, this.session.host.get_skeleton_type())
    if (targetEditor === undefined) targetReg.register_skeleton(targetSkel)
    const targetProfile = targetProject.rigProfiles[0]
    const targetCombat = targetProject.combatProfiles[0]
    const targetSecondary = targetProject.secondaryMotionProfiles[0]
    const targetEquipment = targetEditor?.equipment ?? this.session.editor.equipment
    const targetClips = targetEditor === undefined ? clips : this.session.get_editor_clips(targetEditor)
    const targetClipId = targetEditor === undefined ? defaultClipId : targetClips.keys().next().value ?? 'idle'

    const scenario: TestScenario = {
      scenarioId: 'scn_default',
      label: 'Workbench Arena',
      seed: 1,
      fixedTickHz: 60,
      obstacles: create_default_test_obstacles(),
      actors: [
        {
          actorId: 'actor_player',
          label: 'Player',
          team: 'player',
          rigId: profile.rigId,
          combatProfileId: combat.profileId,
          position: [0, 0, 0],
          yawRadians: 0,
          behavior: 'player-controlled',
          moveSpeedMps: 2.8
        },
        {
          actorId: 'actor_target',
          label: targetEditor?.label ?? 'Test Target',
          team: 'enemy',
          rigId: targetProfile.rigId,
          combatProfileId: targetCombat.profileId,
          position: [0, 0, 1.1],
          yawRadians: Math.PI,
          behavior: 'stationary',
          moveSpeedMps: 2.0
        }
      ]
    }
    this.session.project.scenarios = [scenario, ...this.session.project.scenarios.filter((saved) => saved.scenarioId !== scenario.scenarioId)]

    const playerContacts = this.map_contact_tracks_for_actor(profile, profile, defaultClipId)
    const targetContacts = this.map_contact_tracks_for_actor(targetProfile, targetProfile, targetClipId, targetProject.contactTracks)

    this.session.studio.add_or_update_character({
      actorId: 'actor_player',
      label: 'Player',
      team: 'player',
      behavior: 'player-controlled',
      skeleton: skel,
      skinnedMeshes: meshes,
      registry: this.session.editor.registry,
      rigProfile: profile,
      combatProfile: combat,
      secondaryProfile: sec,
      equipment: this.session.editor.equipment,
      clips,
      contactTracks: playerContacts,
      defaultClipId,
      spawnPosition: [0, 0, 0],
      spawnYawRadians: 0,
      moveSpeedMps: 2.8
    })
    this.session.studio.add_or_update_character({
      actorId: 'actor_target',
      label: targetEditor?.label ?? 'Test Target',
      team: 'enemy',
      behavior: 'stationary',
      skeleton: targetSkel,
      skinnedMeshes: targetEditor?.meshes,
      registry: targetReg,
      rigProfile: targetProfile,
      combatProfile: targetCombat,
      secondaryProfile: targetSecondary,
      equipment: targetEquipment,
      clips: targetClips,
      contactTracks: targetContacts,
      defaultClipId: targetClipId,
      spawnPosition: [0, 0, 1.1],
      spawnYawRadians: Math.PI,
      moveSpeedMps: 2.0
    })
    this.session.studio.remove_paired_interaction('pair_default_clash')
    if (targetClips.has(targetClipId) && combat.defaultActionId !== '') this.session.studio.add_paired_interaction({
      interactionId: 'pair_default_clash',
      label: 'Synchronized Clash',
      kind: 'parry-clash',
      initiatorActorId: 'actor_player',
      responderActorId: 'actor_target',
      initiatorActionId: combat.defaultActionId,
      responderReactionClipId: targetClipId,
      relativeOffsetMeters: [0, 0, 1.0],
      syncFacing: true,
      durationSeconds: 0.5
    })
    this.session.project.pairedInteractions = this.session.studio.list_paired_interactions()

    if (this.session.editor.locomotionMode === 'motion-matching' && this.session.editor.motionMatching.get_database().frames.length === 0 && clips.size > 0) {
      this.session.editor.motionMatching.build_database({
        clips,
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        profile,
        sampleRateHz: 15
      })
    }

    this.session.playtest.setup_scenario(scenario, [
      {
        actorId: 'actor_player',
        team: 'player',
        position: new Vector3(0, 0, 0),
        yawRadians: 0,
        moveSpeedMps: 2.8,
        skeleton: skel,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        rigProfile: profile,
        combatProfile: combat,
        secondaryProfile: sec,
        equipment: this.session.editor.equipment,
        clips,
        contactTracks: playerContacts,
        defaultClipId,
        locomotionMode: this.session.editor.locomotionMode,
        motionMatching: this.session.editor.motionMatching
      },
      {
        actorId: 'actor_target',
        team: 'enemy',
        position: new Vector3(0, 0, 1.1),
        yawRadians: Math.PI,
        moveSpeedMps: 2.0,
        skeleton: targetSkel,
        registry: targetReg,
        restPose: PoseAdapter.capture_rest_pose(targetSkel, targetReg),
        rigProfile: targetProfile,
        combatProfile: targetCombat,
        secondaryProfile: targetSecondary,
        equipment: targetEquipment,
        clips: targetClips,
        contactTracks: targetContacts,
        defaultClipId: targetClipId
      }
    ])

    const scene = this.session.host.get_scene()
    if (!scene.children.includes(this.session.overlayPool.group)) {
      scene.add(this.session.overlayPool.group)
    }
    this.session.testModeActive = true
    this.session.log(`Test Mode launched (2 actors, playerContacts=${playerContacts.size}, targetContacts=${targetContacts.size}).`)
  }

  private map_contact_tracks_for_actor (
    sourceProfile: RigCapabilityProfile,
    targetProfile: RigCapabilityProfile,
    clipId: string,
    tracks = this.session.project.contactTracks
  ): Map<string, ContactTrack> {
    const out = new Map<string, ContactTrack>()
    const tracksToUse = tracks.filter((track) => track.clipId === clipId)

    for (const track of tracksToUse) {
      const direct = targetProfile.supportLimbs.find((l) => l.limbId === track.limbId)
      if (direct !== undefined) {
        out.set(direct.limbId, { ...track })
        continue
      }
      const sourceLimb = sourceProfile.supportLimbs.find((l) => l.limbId === track.limbId)
      if (sourceLimb?.exportAlias !== undefined) {
        const aliasMatch = targetProfile.supportLimbs.find((l) => l.exportAlias === sourceLimb.exportAlias)
        if (aliasMatch !== undefined) {
          out.set(aliasMatch.limbId, { ...track, limbId: aliasMatch.limbId })
        }
      }
    }
    return out
  }
}
