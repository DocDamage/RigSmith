import { type Bone, type Object3D, Vector3 } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { ColliderFitter, type WeaponPreparationProposal } from '../../asset-analysis/ColliderFitter.ts'
import { AutomationWorkerClient, WorkerExecutionError } from '../../automation/AutomationWorkerClient.ts'
import { type WorkerColliderFitOutput } from '../../automation/WorkerKernels.ts'
import { CombatAuthoringGraph } from '../../combat/CombatAuthoringGraph.ts'
import { EquipmentManager } from '../../combat/EquipmentManager.ts'
import { CommandHistory, snapshot_command } from '../../history/CommandHistory.ts'
import { PoseAdapter } from '../../motion-runtime/PoseBuffer.ts'
import { type HurtboxDefinition, type SecondaryColliderShape } from '../../project/ProjectSchema.ts'
import { collider_outline } from '../ColliderOutline.ts'
import { type RigEditorContext, type WorkbenchSession } from '../WorkbenchSession.ts'
import { bind_control, escape_html, patch_workspace, render_shared_timeline, type WorkspaceController } from './WorkspaceController.ts'

interface ShapeCoordinates {
  start: [number, number, number]
  end?: [number, number, number]
  radius: number
}

/** Combat Graph tab: combo authoring, hitbox fitting and weapon preparation. */
export class CombatWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null
  private readonly histories = new WeakMap<RigEditorContext, CommandHistory>()
  private readonly colliderReviews = new WeakMap<RigEditorContext, WorkerColliderFitOutput>()
  private readonly weaponSourceClips = new WeakMap<RigEditorContext, string>()
  private readonly selectedCollider = new WeakMap<RigEditorContext, string>()

  constructor (session: WorkbenchSession) {
    this.session = session
  }

  public history (): CommandHistory {
    const editor = this.session.editor
    let history = this.histories.get(editor)
    if (history === undefined) {
      history = new CommandHistory()
      this.histories.set(editor, history)
    }
    return history
  }

  private record_graph_edit (): void {
    const graph = this.session.editor.combatGraph
    const change = (action: 'undo' | 'redo', message: string): void => {
      if (!graph[action]()) return
      this.sync_graph_to_project()
      this.session.log(message)
    }
    this.history().push({
      label: 'Edit combat graph',
      undo: () => change('undo', 'Undid combat graph edit.'),
      redo: () => change('redo', 'Redid combat graph edit.')
    })
  }

  private sync_graph_to_project (): void {
    const profile = this.session.project.combatProfiles[0]
    const graph = this.session.editor.combatGraph
    if (profile !== undefined) {
      this.session.project.combatProfiles[0] = graph.compile_to_combat_profile(profile)
    }
    this.session.project.combatGraphs = [graph.get_document()]
    this.session.editor.lastCombatAnalysis = null
  }

  public render (body: HTMLElement): void {
    this.body = body
    const timelineHtml = render_shared_timeline(this.session)
    const skeletonBones = this.session.editor.skeleton.bones ?? []
    const combat = this.session.project.combatProfiles[0]
    const attack = this.session.editor.combatGraph.get_document().nodes.find((node) => node.kind === 'attack' || node.kind === 'combo')
    const clipId = this.session.get_editor_clip_id()
    const clip = clipId === null ? undefined : this.session.available_clips().get(clipId)
    const suggested = clipId === this.weaponSourceClips.get(this.session.editor)
      ? this.session.editor.lastWeaponProposal?.suggestedAttackWindows[0] : undefined
    const colliderReview = this.colliderReviews.get(this.session.editor)
    const shapes = this.collision_shapes()
    const attachedProps = (this.session.host.get_attached_props?.() ?? []).filter((prop) => prop.parentBone !== null && this.session.editor.registry.get_bone_by_id(this.session.editor.registry.get_bone_id(prop.parentBone) ?? '') === prop.parentBone)
    const workerBusy = this.session.activeWorkerAbort !== null
    const boneOptions = skeletonBones.map((b) =>
      `<option value="${escape_html(b.name)}" ${b.name === this.session.editor.weaponConfirmState.parentBoneName ? 'selected' : ''}>${escape_html(b.name)}</option>`
    ).join('')
    const weaponSourceLabel = this.session.editor.importedWeaponObject !== null
      ? `Imported: ${this.session.editor.importedWeaponName}`
      : attachedProps.length > 0
        ? `Equipped: ${attachedProps.map((p) => p.name).join(', ')}`
        : 'None equipped (equip a prop or import a weapon GLB)'
    const weapon = this.session.editor.weaponConfirmState
    const customized = weapon.grip.some((value) => value !== 0) ||
      weapon.tip.some((value, axis) => value !== [0, 0.85, 0][axis]) || weapon.radius !== 0.12
    const graphSvg = this.render_combat_graph_svg()
    const debugEntries = this.session.hitboxDebugger.get_entries().slice(-4).map((d) =>
      `<div class="m2m-wb-list-item"><span>#${d.tick} ${escape_html(d.actionId)}: ${escape_html(d.reason)}</span><span class="m2m-wb-badge ${d.outcome === 'hit' ? 'ok' : 'warn'}">${d.outcome}</span></div>`
    ).join('')

    patch_workspace(body, `
      ${timelineHtml}
      <div class="m2m-wb-card" data-wb-section="1">
        <strong>Attack combos</strong>
        ${graphSvg}
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-cg-add-combo">+ Add Combo Node</button>
          <button type="button" class="m2m-wb-btn primary" id="wb-cg-analyze">Analyze Coverage &amp; Range</button>
          <button type="button" class="m2m-wb-btn mx-pro-only" id="wb-cg-compile">Sync Graph</button>
        </div>
        ${this.session.editor.lastCombatAnalysis !== null ? `<div><small>Reach: ${this.session.editor.lastCombatAnalysis.minReachMeters}â€“${this.session.editor.lastCombatAnalysis.maxReachMeters}m | Avg Startup: ${this.session.editor.lastCombatAnalysis.averageStartupFrames}f | Combos: ${this.session.editor.lastCombatAnalysis.comboReachableCount}</small></div>` : ''}
        ${debugEntries ? `<div class="m2m-wb-list">${debugEntries}</div>` : ''}
      </div>
      <div class="m2m-wb-card" data-wb-section="2">
        <strong>Attachments, Traces &amp; Combat</strong>
        <div>Anchors: <strong>${this.session.project.attachments.length}</strong> | Traces: <strong>${combat?.traces.length ?? 0}</strong> | Hurtboxes: <strong>${combat?.hurtboxes.length ?? 0}</strong></div>
        <div>Weapon Source: <small>${escape_html(weaponSourceLabel)}</small></div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-fit-colliders" ${workerBusy ? 'disabled' : ''}>Fit Colliders</button>
          ${this.session.editor.pendingWorkerFallback === 'colliders' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-colliders">Retry in this tab</button>' : ''}
          <button type="button" class="m2m-wb-btn" id="wb-import-weapon-btn">Import Weapon GLB</button>
          <button type="button" class="m2m-wb-btn" id="wb-example-sword">Use Bundled Sword</button>
          <input type="file" id="wb-import-weapon-input" accept=".glb,.gltf" style="display:none" />
        </div>
      </div>
      ${colliderReview === undefined ? '' : `
        <section class="m2m-wb-card" data-wb-section="collider-review" aria-label="Review fitted colliders">
          <strong>Review fitted colliders</strong>
          <p>${colliderReview.hurtboxes.length} proposed body regions · ${colliderReview.secondaryColliders.length} proposed physics colliders.</p>
          ${colliderReview.diagnostics.map((message) => `<p>${escape_html(message)}</p>`).join('')}
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-preview-colliders">Preview Colliders</button>
            <button type="button" class="m2m-wb-btn primary" id="wb-apply-colliders">Apply Fitted Colliders</button>
            <button type="button" class="m2m-wb-btn" id="wb-discard-colliders">Discard</button>
          </div>
        </section>`}
      ${shapes.length === 0 || this.session.host.viewport === undefined ? '' : `
        <details class="m2m-wb-card mx-pro-only" data-wb-section="collider-controls">
          <summary>Adjust collider shapes</summary>
          <label>Shape <select id="wb-collider-shape">${shapes.map(({ id, label }) =>
            `<option value="${escape_html(id)}" ${this.selectedCollider.get(this.session.editor) === id ? 'selected' : ''}>${escape_html(label)}</option>`).join('')}</select></label>
          <div class="m2m-wb-row">
            <button type="button" class="m2m-wb-btn" id="wb-move-collider-start">Move Collider</button>
            <button type="button" class="m2m-wb-btn" id="wb-move-collider-end">Move Capsule End</button>
            <button type="button" class="m2m-wb-btn" id="wb-move-collider-radius">Resize Collider</button>
          </div>
        </details>`}
      <div class="m2m-wb-card" data-wb-section="3">
        <strong>Prepare an attack</strong>
        ${this.session.host.viewport === undefined ? '' : `
          <div class="m2m-wb-row" data-wb-section="weapon-handles">
            <button type="button" class="m2m-wb-btn" id="wb-move-weapon-grip">Move Grip</button>
            <button type="button" class="m2m-wb-btn" id="wb-move-weapon-tip">Move Tip</button>
            <button type="button" class="m2m-wb-btn" id="wb-move-weapon-radius">Adjust Trace Radius</button>
            <label><input type="checkbox" id="wb-weapon-snap" ${this.session.host.viewport.snap ? 'checked' : ''} /> Snap 5 cm</label>
          </div>`}
        <div class="m2m-wb-row">
          <label>Bone <select id="wb-wp-bone" class="m2m-wb-btn">${boneOptions}</select></label>
          <label>Class
            <select id="wb-wp-class" class="m2m-wb-btn">
              <option value="sword" ${this.session.editor.weaponConfirmState.weaponClass === 'sword' ? 'selected' : ''}>Sword</option>
              <option value="hammer" ${this.session.editor.weaponConfirmState.weaponClass === 'hammer' ? 'selected' : ''}>Hammer</option>
              <option value="polearm" ${this.session.editor.weaponConfirmState.weaponClass === 'polearm' ? 'selected' : ''}>Polearm</option>
              <option value="dagger" ${this.session.editor.weaponConfirmState.weaponClass === 'dagger' ? 'selected' : ''}>Dagger</option>
            </select>
          </label>
        </div>
        ${customized ? '<p class="mx-standard-only">Custom weapon anchors are active. Switch to Pro to edit their coordinates.</p>' : ''}
        <div class="m2m-wb-row mx-pro-only" data-wb-section="weapon-grip">
          <label>Grip (m)
            <input id="wb-wp-gx" aria-label="Grip X (m)" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.grip[0]}" style="width:46px" />
            <input id="wb-wp-gy" aria-label="Grip Y (m)" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.grip[1]}" style="width:46px" />
            <input id="wb-wp-gz" aria-label="Grip Z (m)" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.grip[2]}" style="width:46px" />
          </label>
        </div>
        <div class="m2m-wb-row mx-pro-only" data-wb-section="weapon-tip">
          <label>Tip (m)
            <input id="wb-wp-tx" aria-label="Tip X (m)" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.tip[0]}" style="width:46px" />
            <input id="wb-wp-ty" aria-label="Tip Y (m)" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.tip[1]}" style="width:46px" />
            <input id="wb-wp-tz" aria-label="Tip Z (m)" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.tip[2]}" style="width:46px" />
          </label>
          <label>Trace radius (m) <input id="wb-wp-rad" type="number" min="0.02" max="0.6" step="0.02" value="${this.session.editor.weaponConfirmState.radius}" style="width:48px" /></label>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-prepare-weapon">Suggest Weapon Grip and Tip</button>
          <button type="button" class="m2m-wb-btn primary" id="wb-confirm-weapon">Apply Weapon Setup</button>
        </div>
      </div>
      ${attack === undefined || clip === undefined ? '' : `
        <div class="m2m-wb-card" data-wb-section="weapon-window">
          <strong>Set the attack window</strong>
          <p>Choose when the weapon can hit during “${escape_html(clip.name)}”. This updates “${escape_html(attack.label)}”.</p>
          <div class="m2m-wb-row">
            <label>Start (s) <input id="wb-attack-start" type="number" min="0" max="${clip.duration}"
              step="any" value="${suggested?.startTime ?? Math.min(attack.activeStart, clip.duration)}" /></label>
            <label>End (s) <input id="wb-attack-end" type="number" min="0" max="${clip.duration}"
              step="any" value="${suggested?.endTime ?? Math.min(attack.activeEnd, clip.duration)}" /></label>
            <button type="button" class="m2m-wb-btn primary" id="wb-apply-attack-window">Apply Attack Window</button>
          </div>
        </div>`}
    `)
    this.bind_combat_actions()
  }

  private bind_combat_actions (): void {
    this.bind_viewport_actions()
    this.bind_collider_review()
    this.bind_collider_handles()
    for (const control of this.body?.querySelectorAll('[id^="wb-wp-"]:is(input, select)') ?? []) {
      bind_control(control, 'change', () => this.read_weapon_settings())
    }
    bind_control(this.body?.querySelector('#wb-cg-add-combo'), 'click', () => {
      const clips = Array.from(this.session.available_clips().keys())
      const clipId = this.session.get_editor_clip_id() ?? clips[0] ?? 'clip_attack'
      const nodes = this.session.editor.combatGraph.get_document().nodes
      const prevNode = nodes[nodes.length - 1]
      const added = this.session.editor.combatGraph.add_action_node({
        label: `Combo ${nodes.length}`,
        kind: nodes.length >= 3 ? 'finisher' : 'combo',
        clipId,
        damage: 25 + nodes.length * 8
      }, prevNode?.nodeId)
      this.record_graph_edit()
      this.sync_graph_to_project()
      this.session.log(`Added combat node "${added.label}" and compiled combo transitions.`)
    })

    bind_control(this.body?.querySelector('#wb-cg-compile'), 'click', () => {
      if (this.session.project.combatProfiles[0] === undefined) return
      this.sync_graph_to_project()
      this.session.log(`Compiled ${this.session.project.combatProfiles[0].actions.length} action(s) from visual combat graph.`)
    })

    bind_control(this.body?.querySelector('#wb-cg-analyze'), 'click', () => {
      const combat = this.session.project.combatProfiles[0]
      if (combat === undefined) return
      this.session.editor.lastCombatAnalysis = CombatAuthoringGraph.analyze_combat_profile(
        combat,
        this.session.project.attachments,
        this.session.available_clips()
      )
      this.session.log(`Combat Analysis: reach=${this.session.editor.lastCombatAnalysis.minReachMeters}..${this.session.editor.lastCombatAnalysis.maxReachMeters}m, combos=${this.session.editor.lastCombatAnalysis.comboReachableCount}, weaponClasses=${this.session.editor.lastCombatAnalysis.weaponComparison.length}.`)
    })

    const runColliderJob = (allowMainThreadFallback: boolean): void => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) {
        this.session.log('Load a skinned mesh first.')
        return
      }
      const workerInput = ColliderFitter.build_worker_input({
        meshes,
        skeleton: this.session.editor.skeleton,
        registry: this.session.editor.registry,
        existingHurtboxes: this.session.project.combatProfiles[0]?.hurtboxes,
        existingSecondaryColliders: this.session.project.secondaryMotionProfiles[0]?.chains[0]?.colliders
      })
      const ac = this.session.begin_job('Fitting colliders')
      if (ac === null) return
      this.session.editor.pendingWorkerFallback = null

      void AutomationWorkerClient.fit_colliders(workerInput, { signal: ac.signal, allowMainThreadFallback })
        .then((out) => {
          if (!this.session.finish_job(ac)) return
          this.session.editor.pendingWorkerFallback = null
          this.colliderReviews.set(this.session.editor, out)
          this.session.log('Fitted collider suggestions. Review them before applying.')
        })
        .catch((err) => {
          if (!this.session.finish_job(ac)) return
          if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
            this.session.editor.pendingWorkerFallback = 'colliders'
            this.session.log(`Background task failed (${err.message}). Choose Retry in this tab to try again.`, 'error', 'retry-colliders')
            return
          }
          this.session.log(err instanceof Error ? err.message : String(err), 'error')
        })
    }

    bind_control(this.body?.querySelector('#wb-fit-colliders'), 'click', () => {
      runColliderJob(false)
    })
    bind_control(this.body?.querySelector('#wb-fallback-colliders'), 'click', () => {
      runColliderJob(true)
    })

    const fileInput = this.body?.querySelector<HTMLInputElement>('#wb-import-weapon-input')
    bind_control(this.body?.querySelector('#wb-import-weapon-btn'), 'click', () => {
      fileInput?.click()
    })
    bind_control(fileInput, 'change', (event) => {
      const input = event.currentTarget as HTMLInputElement
      const file = input.files?.[0]
      if (file === undefined) return
      input.value = ''
      void this.import_weapon(file.name, async () => await file.arrayBuffer())
    })
    bind_control(this.body?.querySelector('#wb-example-sword'), 'click', () => {
      void this.import_weapon('Bundled Sword.glb', async (signal) => {
        const response = await fetch('/assets/props/sword_A.glb', { signal })
        if (!response.ok) throw new Error('The bundled sword could not be loaded.')
        return await response.arrayBuffer()
      })
    })

    bind_control(this.body?.querySelector('#wb-prepare-weapon'), 'click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) {
        this.session.log('Load a rigged character first.')
        return
      }
      const weapon = this.resolve_active_weapon_object()
      if (weapon === null) {
        this.session.log('Choose a weapon before preparing an attack.', 'warning', 'import-weapon')
        return
      }

      const skel = this.session.editor.skeleton
      const selectedBoneName = this.body?.querySelector<HTMLSelectElement>('#wb-wp-bone')?.value ?? weapon.parentBone?.name
      const hand = skel.bones.find((b) => b.name === selectedBoneName) ?? weapon.parentBone ?? skel.bones[0]
      const weaponClass = (this.body?.querySelector<HTMLSelectElement>('#wb-wp-class')?.value ?? 'sword') as WeaponPreparationProposal['weaponClass']
      const clipId = this.session.get_editor_clip_id()
      const clip = clipId !== null ? this.session.available_clips().get(clipId) : undefined

      try {
        const prep = ColliderFitter.prepare_weapon({
          weaponMesh: weapon.object,
          weaponId: weapon.name,
          weaponClass,
          parentBoneId: this.session.editor.registry.get_bone_id(hand) ?? hand.name,
          parentBoneName: hand.name,
          sampleClip: clip,
          skeleton: skel,
          registry: this.session.editor.registry,
          restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry)
        })
        this.session.editor.lastWeaponProposal = prep
        if (clipId !== null) this.weaponSourceClips.set(this.session.editor, clipId)
        this.session.editor.weaponConfirmState = {
          weaponClass,
          parentBoneName: hand.name,
          grip: [...prep.gripAnchor.localTransform.position],
          tip: [...prep.tipAnchor.localTransform.position],
          radius: prep.traceDefinition.radiusMeters
        }
        this.session.log(`Inspected "${weapon.name}" (${prep.traceDefinition.spatialSamples} spheres, axis=[${prep.principalAxisLocal.join(',')}], ${prep.suggestedAttackWindows.length} suggested window(s)). Adjust grip/tip if needed and click Confirm.`)
      } catch (err) {
        this.session.log(`Could not suggest weapon anchors: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    bind_control(this.body?.querySelector('#wb-confirm-weapon'), 'click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) return
      this.read_weapon_settings()
      const skel = this.session.editor.skeleton
      const { grip, tip, radius, parentBoneName, weaponClass } = this.session.editor.weaponConfirmState
      const bone = skel.bones.find((b) => b.name === parentBoneName) ?? skel.bones[0]
      if (bone === undefined) return
      const boneId = this.session.editor.registry.get_bone_id(bone) ?? bone.name
      const editor = this.session.editor
      const profile = this.session.project.combatProfiles[0]
      const before = { anchors: this.session.project.attachments, traces: profile?.traces }

      const gripAnchor = EquipmentManager.create_anchor({
        anchorId: 'anc_main_grip',
        label: 'Confirmed Weapon Grip',
        parentBoneId: boneId,
        exportBoneName: bone.name,
        semanticRole: 'main-hand',
        position: grip
      })
      const tipAnchor = EquipmentManager.create_anchor({
        anchorId: 'anc_main_tip',
        label: 'Confirmed Weapon Tip',
        parentBoneId: boneId,
        exportBoneName: bone.name,
        semanticRole: 'weapon-tip',
        position: tip
      })

      const upsert = <T>(items: T[], item: T, matches: (value: T) => boolean): T[] =>
        items.some(matches) ? items.map((value) => matches(value) ? item : value) : [...items, item]
      const attachments = upsert(this.session.project.attachments, gripAnchor, (anchor) => anchor.anchorId === gripAnchor.anchorId)
      this.session.project.attachments = upsert(attachments, tipAnchor, (anchor) => anchor.anchorId === tipAnchor.anchorId)
      this.session.editor.equipment.set_anchors(this.session.project.attachments)

      if (profile !== undefined) {
        const len = new Vector3(...grip).distanceTo(new Vector3(...tip))
        const existing = profile.traces.find((trace) => trace.traceId === 'tr_main_weapon')
        profile.traces = upsert(profile.traces, {
          traceId: 'tr_main_weapon',
          label: `${weaponClass} Trace`,
          shapeType: 'swept-sphere',
          maxTemporalSubsteps: 8,
          maxArcAngleRadians: 0.22,
          repeatPolicy: 'once-per-strike',
          rearmIntervalSeconds: 0.25,
          respectEnvironmentOcclusion: true,
          ...existing,
          spatialSamples: Math.max(3, Math.min(10, Math.ceil(len / (radius * 1.5)))),
          radiusMeters: radius,
          startAnchorId: gripAnchor.anchorId,
          endAnchorId: tipAnchor.anchorId
        }, (trace) => trace.traceId === 'tr_main_weapon')
      }
      const restore = (state: typeof before): void => {
        this.session.project.attachments = state.anchors
        editor.equipment.set_anchors(state.anchors)
        const current = this.session.project.combatProfiles[0]
        if (current !== undefined && state.traces !== undefined) current.traces = state.traces
        this.session.render()
      }
      this.history().push(snapshot_command('Apply weapon setup', before, {
        anchors: this.session.project.attachments, traces: profile?.traces
      }, restore))
      this.session.log(`Confirmed weapon anchors on "${bone.name}" (radius=${radius}m).`)
    })
    bind_control(this.body?.querySelector('#wb-apply-attack-window'), 'click', () => {
      const graph = this.session.editor.combatGraph
      const attack = graph.get_document().nodes.find((node) => node.kind === 'attack' || node.kind === 'combo')
      const clipId = this.session.get_editor_clip_id()
      const clip = clipId === null ? undefined : this.session.available_clips().get(clipId)
      const start = this.body?.querySelector<HTMLInputElement>('#wb-attack-start')?.valueAsNumber ?? NaN
      const end = this.body?.querySelector<HTMLInputElement>('#wb-attack-end')?.valueAsNumber ?? NaN
      if (attack === undefined || clip === undefined || clipId === null ||
        !graph.configure_attack_window(attack.nodeId, clipId, clip.duration, start, end)) {
        this.session.log('Enter a window within the animation, with the end after the start.', 'warning')
        return
      }
      this.record_graph_edit()
      this.sync_graph_to_project()
      this.weaponSourceClips.delete(this.session.editor)
      this.session.log('Attack window applied. Launch the test arena to try it.', 'completed', 'test-attack')
    })
  }

  private bind_collider_review (): void {
    const editor = this.session.editor
    const review = this.colliderReviews.get(editor)
    if (review === undefined) return
    const hide = (): void => {
      this.session.host.viewport?.stop()
      this.colliderReviews.delete(editor)
    }
    bind_control(this.body?.querySelector('#wb-preview-colliders'), 'click', () => {
      this.session.stop_preview()
      const paths = [
        ...review.hurtboxes.map((box) => ({ boneId: box.boneId, start: box.localOffset, end: box.localEndOffset, radius: box.radiusMeters })),
        ...review.secondaryColliders.map((collider) => ({
          boneId: collider.boneId, start: collider.localOffset, end: collider.localEndOffset, radius: collider.radius
        }))
      ].flatMap(({ boneId, start, end, radius }) => {
        const bone = editor.registry.get_bone_by_id(boneId)
        if (bone === undefined) return []
        return collider_outline(bone, new Vector3(...start), end === undefined ? undefined : new Vector3(...end), radius)
      })
      if (this.session.host.viewport !== undefined && paths.length > 0) this.session.host.viewport.show_guides(paths)
      else this.session.log('No new collider shapes to preview.')
    })
    bind_control(this.body?.querySelector('#wb-apply-colliders'), 'click', () => {
      const profile = this.session.project.combatProfiles[0]
      const chain = this.session.project.secondaryMotionProfiles[0]?.chains[0]
      const before: { hurtboxes?: HurtboxDefinition[], colliders?: SecondaryColliderShape[] } = {
        hurtboxes: profile?.hurtboxes, colliders: chain?.colliders
      }
      const after = {
        hurtboxes: before.hurtboxes === undefined ? undefined : [
          ...before.hurtboxes, ...review.hurtboxes.filter((box) =>
            editor.registry.get_bone_by_id(box.boneId) !== undefined && !before.hurtboxes!.some((entry) => entry.boneId === box.boneId))
        ],
        colliders: before.colliders === undefined ? undefined : [
          ...before.colliders, ...review.secondaryColliders.filter((shape) =>
            editor.registry.get_bone_by_id(shape.boneId) !== undefined && !before.colliders!.some((entry) => entry.boneId === shape.boneId))
        ]
      }
      const restore = (state: typeof before): void => {
        const currentProfile = this.session.project.combatProfiles[0]
        const currentChain = this.session.project.secondaryMotionProfiles[0]?.chains.find((entry) => entry.chainId === chain?.chainId)
        if (currentProfile !== undefined && state.hurtboxes !== undefined) currentProfile.hurtboxes = state.hurtboxes
        if (currentChain !== undefined && state.colliders !== undefined) {
          currentChain.colliders = state.colliders
          editor.tailBuilder.set_chains(this.session.project.secondaryMotionProfiles[0].chains)
        }
        this.session.render()
      }
      restore(after)
      this.history().push(snapshot_command('Apply fitted colliders', before, after, restore))
      hide()
      this.session.log('Applied fitted colliders. Existing shapes were preserved.')
      this.body?.querySelector<HTMLElement>('#wb-fit-colliders')?.focus()
    })
    bind_control(this.body?.querySelector('#wb-discard-colliders'), 'click', () => {
      hide()
      this.session.render()
      this.body?.querySelector<HTMLElement>('#wb-fit-colliders')?.focus()
    })
  }

  private collision_shapes () {
    const editor = this.session.editor
    const hurtboxes = (this.session.project.combatProfiles[0]?.hurtboxes ?? []).filter((shape) => shape.shape !== 'box')
      .map((box) => ({
        id: box.hurtboxId, label: box.label, boneId: box.boneId,
        coordinates: { start: box.localOffset, end: box.localEndOffset, radius: box.radiusMeters },
        save: (values: ShapeCoordinates): void => {
          const profile = this.session.project.combatProfiles[0]
          if (profile === undefined) return
          profile.hurtboxes = profile.hurtboxes.map((shape) => shape.hurtboxId === box.hurtboxId
            ? { ...shape, localOffset: values.start, localEndOffset: values.end, radiusMeters: values.radius }
            : shape)
        }
      }))
    const tails = (this.session.project.secondaryMotionProfiles[0]?.chains ?? []).flatMap((chain) =>
      chain.colliders.filter((shape) => shape.shape !== 'plane').map((collider) => ({
        id: `${chain.chainId}:${collider.colliderId}`,
        label: `${chain.label} · ${editor.registry.get_bone_by_id(collider.boneId)?.name ?? collider.boneId}`,
        boneId: collider.boneId,
        coordinates: { start: collider.localOffset, end: collider.localEndOffset, radius: collider.radius },
        save: (values: ShapeCoordinates): void => {
          const secondary = this.session.project.secondaryMotionProfiles[0]
          const current = secondary?.chains.find((entry) => entry.chainId === chain.chainId)
          if (secondary === undefined || current === undefined) return
          current.colliders = current.colliders.map((shape) => shape.colliderId === collider.colliderId
            ? { ...shape, localOffset: values.start, localEndOffset: values.end, radius: values.radius }
            : shape)
          editor.tailBuilder.set_chains(secondary.chains)
        }
      })))
    return [...hurtboxes, ...tails].filter((shape) => editor.registry.get_bone_by_id(shape.boneId) !== undefined)
  }

  private bind_collider_handles (): void {
    const viewport = this.session.host.viewport
    const select = this.body?.querySelector<HTMLSelectElement>('#wb-collider-shape')
    if (viewport === undefined || select == null) return
    const editor = this.session.editor
    bind_control(select, 'change', () => this.selectedCollider.set(editor, select.value))
    for (const part of ['start', 'end', 'radius'] as const) {
      bind_control(this.body?.querySelector(`#wb-move-collider-${part}`), 'click', () => {
        const selected = this.collision_shapes().find((shape) => shape.id === select.value)
        const bone = selected === undefined ? undefined : editor.registry.get_bone_by_id(selected.boneId)
        if (selected === undefined || bone === undefined) return
        const { start, end, radius } = selected.coordinates
        if (part === 'end' && end === undefined) {
          this.session.log('This shape has a single center. Use Move Collider.', 'warning')
          return
        }
        this.session.stop_preview()
        this.session.host.pause_clip?.()
        let before: ShapeCoordinates = structuredClone(selected.coordinates)
        const startPoint = new Vector3(...start)
        const midpoint = end === undefined ? startPoint.clone() : startPoint.clone().lerp(new Vector3(...end), 0.5)
        const direction = end === undefined ? new Vector3(0, 1, 0) : new Vector3(...end).sub(startPoint).normalize()
        const axis = (Math.abs(direction.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 0, 1))
        axis.addScaledVector(direction, -axis.dot(direction)).normalize()
        const origin = part === 'radius' ? midpoint.clone().addScaledVector(axis, radius) : new Vector3(...(before[part] ?? start))
        const calculate = (world: Vector3): ShapeCoordinates => {
          const local = bone.worldToLocal(world.clone())
          if (part === 'radius') return { ...before, radius: Math.max(0.01, Math.abs(local.sub(midpoint).dot(axis))) }
          if (part === 'end') return { ...before, end: local.toArray() }
          const offset = local.clone().sub(new Vector3(...before.start))
          return { ...before, start: local.toArray(), end: before.end === undefined ? undefined : new Vector3(...before.end).add(offset).toArray() }
        }
        if (!viewport.move(bone.localToWorld(origin), (world) => {
          const next = calculate(world)
          const restore = (coordinates: ShapeCoordinates): void => {
            selected.save(coordinates)
            this.session.render()
          }
          if (JSON.stringify(next) === JSON.stringify(before)) return
          restore(next)
          this.history().push(snapshot_command('Adjust collider', before, next, restore))
          before = structuredClone(next)
          this.session.log(`Adjusted “${selected.label}”.`)
        }, (world) => {
          const coordinates = calculate(world)
          return collider_outline(bone, new Vector3(...coordinates.start),
            coordinates.end === undefined ? undefined : new Vector3(...coordinates.end), coordinates.radius)
        })) return
        this.session.log('Drag the viewport arrows to adjust the selected collider.', 'ready')
      })
    }
  }

  private bind_viewport_actions (): void {
    const viewport = this.session.host.viewport
    if (viewport === undefined) return
    bind_control(this.body?.querySelector('#wb-weapon-snap'), 'change', (event) => {
      viewport.set_snap((event.target as HTMLInputElement).checked)
    })
    for (const part of ['grip', 'tip', 'radius'] as const) {
      bind_control(this.body?.querySelector(`#wb-move-weapon-${part}`), 'click', () => {
        this.read_weapon_settings()
        const editor = this.session.editor
        const form = editor.weaponConfirmState
        const bone = editor.skeleton.bones.find((bone) => bone.name === form.parentBoneName)
        if (bone === undefined) return
        this.session.stop_preview()
        this.session.host.pause_clip?.()
        const middle = new Vector3(...form.grip).lerp(new Vector3(...form.tip), 0.5)
        const direction = new Vector3(...form.tip).sub(new Vector3(...form.grip)).normalize()
        const axis = Math.abs(direction.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 0, 1)
        axis.addScaledVector(direction, -axis.dot(direction)).normalize()
        const handle = part === 'radius' ? middle.clone().addScaledVector(axis, form.radius) : new Vector3(...form[part])
        const calculate = (world: Vector3): typeof form => {
          const after = structuredClone(editor.weaponConfirmState)
          const local = bone.worldToLocal(world.clone())
          if (part === 'radius') after.radius = Number(Math.max(0.02, Math.min(0.6, Math.abs(local.sub(middle).dot(axis)))).toFixed(4))
          else after[part] = local.toArray().map((value) => Number(value.toFixed(4))) as [number, number, number]
          return after
        }
        if (!viewport.move(bone.localToWorld(handle), (world) => {
          const before = structuredClone(editor.weaponConfirmState)
          const after = calculate(world)
          if (JSON.stringify(before) === JSON.stringify(after)) return
          const restore = (state: typeof before): void => {
            editor.weaponConfirmState = structuredClone(state)
            this.session.render()
          }
          restore(after)
          this.history().push(snapshot_command(`Move weapon ${part}`, before, after, restore))
          this.session.log(`Updated the weapon ${part}. Apply Weapon Setup to use it in the test arena.`)
        }, (world) => {
          const edit = calculate(world)
          return collider_outline(bone, new Vector3(...edit.grip), new Vector3(...edit.tip), edit.radius)
        })) return
        this.session.log(`Drag the viewport arrows to adjust the weapon ${part}.`, 'ready')
      })
    }
  }

  private read_weapon_settings (): void {
    const state = this.session.editor.weaponConfirmState
    const read = (id: string, fallback: number): number => {
      const value = this.body?.querySelector<HTMLInputElement>(id)?.valueAsNumber
      return value !== undefined && Number.isFinite(value) ? value : fallback
    }
    const weaponClass = this.body?.querySelector<HTMLSelectElement>('#wb-wp-class')?.value as WeaponPreparationProposal['weaponClass'] | undefined
    state.weaponClass = weaponClass ?? state.weaponClass
    state.parentBoneName = this.body?.querySelector<HTMLSelectElement>('#wb-wp-bone')?.value ?? state.parentBoneName
    state.grip = [read('#wb-wp-gx', state.grip[0]), read('#wb-wp-gy', state.grip[1]), read('#wb-wp-gz', state.grip[2])]
    state.tip = [read('#wb-wp-tx', state.tip[0]), read('#wb-wp-ty', state.tip[1]), read('#wb-wp-tz', state.tip[2])]
    state.radius = Math.max(0.02, read('#wb-wp-rad', state.radius))
  }

  private async import_weapon (name: string, buffer: (signal: AbortSignal) => Promise<ArrayBuffer>): Promise<void> {
    if (this.session.editor.meshes.length === 0) {
      this.session.log('Open a rigged character before attaching a weapon.', 'warning', 'open-character')
      return
    }
    const job = this.session.begin_job('Loading weapon')
    if (job === null) return
    const editor = this.session.editor
    try {
      const gltf = await new GLTFLoader().parseAsync(await buffer(job.signal), '')
      if (!this.session.finish_job(job)) return
      const bone = editor.skeleton.bones.find((b) => b.name === editor.weaponConfirmState.parentBoneName) ??
        editor.skeleton.bones.find((b) => /right.*hand|hand.*r/i.test(b.name)) ?? editor.skeleton.bones[0]
      editor.importedWeaponObject?.removeFromParent()
      editor.lastWeaponProposal = null
      this.weaponSourceClips.delete(editor)
      gltf.scene.name = `workbench_weapon_${gltf.scene.uuid}`
      editor.importedWeaponObject = gltf.scene
      editor.importedWeaponName = name.replace(/\.[^.]+$/, '')
      if (bone !== undefined) {
        bone.add(gltf.scene)
        editor.weaponConfirmState.parentBoneName = bone.name
      }
      this.session.log(`Attached “${name}”. Suggest its grip and tip before applying the weapon setup.`, 'completed', 'prepare-attack')
    } catch (error) {
      if (this.session.finish_job(job)) {
        this.session.log(`Could not load the weapon. ${error instanceof Error ? error.message : String(error)}`, 'error', 'import-weapon')
      }
    }
  }

  private render_combat_graph_svg (): string {
    const doc = this.session.editor.combatGraph.get_document()
    const nodeMap = new Map(doc.nodes.map((n) => [n.nodeId, n]))
    const scaleX = 0.65
    const scaleY = 0.55

    const edgesSvg = doc.edges.map((e) => {
      const a = nodeMap.get(e.fromNodeId)
      const b = nodeMap.get(e.toNodeId)
      if (a === undefined || b === undefined) return ''
      const x1 = a.x * scaleX + 44
      const y1 = a.y * scaleY + 14
      const x2 = b.x * scaleX
      const y2 = b.y * scaleY + 14
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#60a5fa" stroke-width="1.6" />`
    }).join('')

    const nodesSvg = doc.nodes.map((n) => {
      const nx = Math.round(n.x * scaleX)
      const ny = Math.round(n.y * scaleY)
      const fill = n.kind === 'idle' ? '#334155' : n.kind === 'finisher' ? '#b91c1c' : '#1d4ed8'
      return `<g><rect x="${nx}" y="${ny}" width="86" height="28" rx="6" fill="${fill}" stroke="#93c5fd" stroke-width="1" /><text x="${nx + 43}" y="${ny + 18}" fill="#f8fafc" font-size="9" text-anchor="middle">${escape_html(n.label.slice(0, 12))}</text></g>`
    }).join('')

    return `<svg class="m2m-wb-graph-svg" viewBox="0 0 390 120" aria-label="Combat State Graph">${edgesSvg}${nodesSvg}</svg>`
  }

  private resolve_active_weapon_object (): { object: Object3D, name: string, parentBone: Bone | null } | null {
    if (this.session.editor.importedWeaponObject !== null) {
      const skel = this.session.editor.skeleton
      const bone = skel?.bones.find((b) => b.name === this.session.editor.weaponConfirmState.parentBoneName) ?? null
      return { object: this.session.editor.importedWeaponObject, name: this.session.editor.importedWeaponName || 'imported_weapon', parentBone: bone }
    }
    const rigBones = new Set(this.session.editor.registry.get_registered_bones())
    const attached = (this.session.host.get_attached_props?.() ?? []).filter((prop) =>
      prop.parentBone !== null && rigBones.has(prop.parentBone))
    if (attached.length > 0) {
      const first = attached[0]
      return { object: first.object, name: first.name, parentBone: first.parentBone }
    }
    return null
  }
}
