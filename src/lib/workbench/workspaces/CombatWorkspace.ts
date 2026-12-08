import { type Bone, type Object3D, Vector3 } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { ColliderFitter, type WeaponPreparationProposal } from '../../asset-analysis/ColliderFitter.ts'
import { AutomationWorkerClient, WorkerExecutionError } from '../../automation/AutomationWorkerClient.ts'
import { CombatAuthoringGraph } from '../../combat/CombatAuthoringGraph.ts'
import { EquipmentManager } from '../../combat/EquipmentManager.ts'
import { type UndoTarget } from '../../history/CommandHistory.ts'
import { PoseAdapter } from '../../motion-runtime/PoseBuffer.ts'
import { type WorkbenchSession } from '../WorkbenchSession.ts'
import { escape_html, render_shared_timeline, type WorkspaceController } from './WorkspaceController.ts'

/** Combat Graph tab: combo authoring, hitbox fitting and weapon preparation. */
export class CombatWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null

  constructor (session: WorkbenchSession) {
    this.session = session
  }

  public history (): UndoTarget {
    const graph = this.session.editor.combatGraph
    const change = (action: 'undo' | 'redo', message: string): boolean => {
      if (!graph[action]()) return false
      this.sync_graph_to_project()
      this.session.log(message)
      return true
    }
    return {
      can_undo: () => graph.can_undo(),
      can_redo: () => graph.can_redo(),
      undo: () => change('undo', 'Undid combat graph edit.'),
      redo: () => change('redo', 'Redid combat graph edit.')
    }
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
    const graphSvg = this.render_combat_graph_svg()
    const debugEntries = this.session.hitboxDebugger.get_entries().slice(-4).map((d) =>
      `<div class="m2m-wb-list-item"><span>#${d.tick} ${escape_html(d.actionId)}: ${escape_html(d.reason)}</span><span class="m2m-wb-badge ${d.outcome === 'hit' ? 'ok' : 'warn'}">${d.outcome}</span></div>`
    ).join('')

    body.innerHTML = `
      ${timelineHtml}
      <div class="m2m-wb-card">
        <strong>Visual Combat Graph &amp; Analyzer (#4)</strong>
        ${graphSvg}
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-cg-add-combo">+ Add Combo Node</button>
          <button type="button" class="m2m-wb-btn primary" id="wb-cg-analyze">Analyze Coverage &amp; Range</button>
          <button type="button" class="m2m-wb-btn" id="wb-cg-compile">Sync Graph</button>
        </div>
        ${this.session.editor.lastCombatAnalysis !== null ? `<div><small>Reach: ${this.session.editor.lastCombatAnalysis.minReachMeters}â€“${this.session.editor.lastCombatAnalysis.maxReachMeters}m | Avg Startup: ${this.session.editor.lastCombatAnalysis.averageStartupFrames}f | Combos: ${this.session.editor.lastCombatAnalysis.comboReachableCount}</small></div>` : ''}
        ${debugEntries ? `<div class="m2m-wb-list">${debugEntries}</div>` : ''}
      </div>
      <div class="m2m-wb-card">
        <strong>Attachments, Traces &amp; Combat</strong>
        <div>Anchors: <strong>${this.session.project.attachments.length}</strong> | Traces: <strong>${combat?.traces.length ?? 0}</strong> | Hurtboxes: <strong>${combat?.hurtboxes.length ?? 0}</strong></div>
        <div>Weapon Source: <small>${escape_html(weaponSourceLabel)}</small></div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-fit-colliders" ${workerBusy ? 'disabled' : ''}>Auto-Fit Colliders (Worker A3)</button>
          ${this.session.editor.pendingWorkerFallback === 'colliders' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-colliders">Run on Main Thread (Fallback)</button>' : ''}
          <button type="button" class="m2m-wb-btn" id="wb-import-weapon-btn">Import Weapon GLB</button>
          <input type="file" id="wb-import-weapon-input" accept=".glb,.gltf" style="display:none" />
        </div>
      </div>
      <div class="m2m-wb-card">
        <strong>Guided Weapon Preparation &amp; Confirm</strong>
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
        <div class="m2m-wb-row">
          <label>Grip
            <input id="wb-wp-gx" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.grip[0]}" style="width:46px" />
            <input id="wb-wp-gy" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.grip[1]}" style="width:46px" />
            <input id="wb-wp-gz" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.grip[2]}" style="width:46px" />
          </label>
        </div>
        <div class="m2m-wb-row">
          <label>Tip
            <input id="wb-wp-tx" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.tip[0]}" style="width:46px" />
            <input id="wb-wp-ty" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.tip[1]}" style="width:46px" />
            <input id="wb-wp-tz" type="number" step="0.02" value="${this.session.editor.weaponConfirmState.tip[2]}" style="width:46px" />
          </label>
          <label>Rad <input id="wb-wp-rad" type="number" min="0.02" max="0.6" step="0.02" value="${this.session.editor.weaponConfirmState.radius}" style="width:48px" /></label>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-prepare-weapon">Inspect Weapon Geometry</button>
          <button type="button" class="m2m-wb-btn primary" id="wb-confirm-weapon">Confirm Weapon Anchors</button>
        </div>
      </div>
      <div class="m2m-wb-log">${escape_html(this.session.lastLog)}</div>
    `
    this.bind_combat_actions()
  }

  private bind_combat_actions (): void {
    this.body?.querySelector('#wb-cg-add-combo')?.addEventListener('click', () => {
      const clips = Array.from(this.session.get_editor_clips().keys())
      const clipId = this.session.get_editor_clip_id() ?? clips[0] ?? 'clip_attack'
      const nodes = this.session.editor.combatGraph.get_document().nodes
      const prevNode = nodes[nodes.length - 1]
      const added = this.session.editor.combatGraph.add_action_node({
        label: `Combo ${nodes.length}`,
        kind: nodes.length >= 3 ? 'finisher' : 'combo',
        clipId,
        damage: 25 + nodes.length * 8
      }, prevNode?.nodeId)
      this.sync_graph_to_project()
      this.session.log(`Added combat node "${added.label}" and compiled combo transitions.`)
    })

    this.body?.querySelector('#wb-cg-compile')?.addEventListener('click', () => {
      if (this.session.project.combatProfiles[0] === undefined) return
      this.sync_graph_to_project()
      this.session.log(`Compiled ${this.session.project.combatProfiles[0].actions.length} action(s) from visual combat graph.`)
    })

    this.body?.querySelector('#wb-cg-analyze')?.addEventListener('click', () => {
      const combat = this.session.project.combatProfiles[0]
      if (combat === undefined) return
      this.session.editor.lastCombatAnalysis = CombatAuthoringGraph.analyze_combat_profile(
        combat,
        this.session.project.attachments,
        this.session.get_editor_clips()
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
        registry: this.session.editor.registry
      })
      const ac = new AbortController()
      this.session.activeWorkerAbort = ac
      this.session.editor.pendingWorkerFallback = null
      this.session.render()

      void AutomationWorkerClient.fit_colliders(workerInput, { signal: ac.signal, allowMainThreadFallback })
        .then((out) => {
          if (this.session.activeWorkerAbort !== ac) return
          this.session.activeWorkerAbort = null
          this.session.editor.pendingWorkerFallback = null
          if (this.session.project.combatProfiles[0] !== undefined) {
            this.session.project.combatProfiles[0].hurtboxes = out.hurtboxes
          }
          if (this.session.project.secondaryMotionProfiles[0]?.chains[0] !== undefined) {
            this.session.project.secondaryMotionProfiles[0].chains[0].colliders = out.secondaryColliders
          }
          this.session.log(`Worker fitted ${out.hurtboxes.length} hurtbox(es), ${out.secondaryColliders.length} collider(s), ${out.anatomicalTraces.length} anatomical trace(s).`)
        })
        .catch((err) => {
          if (this.session.activeWorkerAbort !== ac) return
          this.session.activeWorkerAbort = null
          if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
            this.session.editor.pendingWorkerFallback = 'colliders'
            this.session.log(`Worker failed (${err.message}). Click "Run on Main Thread (Fallback)" to execute explicitly.`)
            return
          }
          this.session.log(err instanceof Error ? err.message : String(err))
        })
    }

    this.body?.querySelector('#wb-fit-colliders')?.addEventListener('click', () => {
      runColliderJob(false)
    })
    this.body?.querySelector('#wb-fallback-colliders')?.addEventListener('click', () => {
      runColliderJob(true)
    })

    const fileInput = this.body?.querySelector<HTMLInputElement>('#wb-import-weapon-input')
    this.body?.querySelector('#wb-import-weapon-btn')?.addEventListener('click', () => {
      fileInput?.click()
    })
    fileInput?.addEventListener('change', () => {
      const file = fileInput.files?.[0]
      if (file === undefined) return
      const editor = this.session.editor
      void file.arrayBuffer().then(async (buf) => {
        const loader = new GLTFLoader()
        const gltf = await loader.parseAsync(buf, '')
        if (this.session.editors.get(editor.registry.get_rig_id()) !== editor) return
        editor.importedWeaponObject = gltf.scene
        editor.importedWeaponName = file.name.replace(/\.[^.]+$/, '')
        const skel = editor.skeleton
        const bone = skel?.bones.find((b) => b.name === editor.weaponConfirmState.parentBoneName) ??
          skel?.bones.find((b) => /right.*hand|hand.*r/i.test(b.name)) ??
          skel?.bones[0]
        if (bone !== undefined) {
          bone.add(gltf.scene)
          editor.weaponConfirmState.parentBoneName = bone.name
        }
        this.session.log(`Imported weapon "${file.name}". Click "Inspect Weapon Geometry" to compute grip & tip anchors.`)
      }).catch((err) => {
        this.session.log(`Weapon import failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    })

    this.body?.querySelector('#wb-prepare-weapon')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) {
        this.session.log('Load a rigged character first.')
        return
      }
      const weapon = this.resolve_active_weapon_object()
      if (weapon === null) {
        this.session.log('No weapon equipped or imported. Attach a prop in the Props dock or click "Import Weapon GLB" first.')
        return
      }

      const skel = this.session.editor.skeleton
      const selectedBoneName = this.body?.querySelector<HTMLSelectElement>('#wb-wp-bone')?.value ?? weapon.parentBone?.name
      const hand = skel.bones.find((b) => b.name === selectedBoneName) ?? weapon.parentBone ?? skel.bones[0]
      const weaponClass = (this.body?.querySelector<HTMLSelectElement>('#wb-wp-class')?.value ?? 'sword') as WeaponPreparationProposal['weaponClass']
      const clipId = this.session.get_editor_clip_id()
      const clip = clipId !== null ? this.session.get_editor_clips().get(clipId) : undefined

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
        this.session.editor.weaponConfirmState = {
          weaponClass,
          parentBoneName: hand.name,
          grip: [...prep.gripAnchor.localTransform.position],
          tip: [...prep.tipAnchor.localTransform.position],
          radius: prep.traceDefinition.radiusMeters
        }
        this.session.log(`Inspected "${weapon.name}" (${prep.traceDefinition.spatialSamples} spheres, axis=[${prep.principalAxisLocal.join(',')}], ${prep.suggestedAttackWindows.length} suggested window(s)). Adjust grip/tip if needed and click Confirm.`)
      } catch (err) {
        this.session.log(`Inspect weapon failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    this.body?.querySelector('#wb-confirm-weapon')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) return
      const skel = this.session.editor.skeleton
      const boneName = this.body?.querySelector<HTMLSelectElement>('#wb-wp-bone')?.value ?? this.session.editor.weaponConfirmState.parentBoneName
      const bone = skel.bones.find((b) => b.name === boneName) ?? skel.bones[0]
      const boneId = this.session.editor.registry.get_bone_id(bone) ?? bone.name

      const grip: [number, number, number] = [
        Number(this.body?.querySelector<HTMLInputElement>('#wb-wp-gx')?.value ?? 0) || 0,
        Number(this.body?.querySelector<HTMLInputElement>('#wb-wp-gy')?.value ?? 0) || 0,
        Number(this.body?.querySelector<HTMLInputElement>('#wb-wp-gz')?.value ?? 0) || 0
      ]
      const tip: [number, number, number] = [
        Number(this.body?.querySelector<HTMLInputElement>('#wb-wp-tx')?.value ?? 0) || 0,
        Number(this.body?.querySelector<HTMLInputElement>('#wb-wp-ty')?.value ?? 0.85) || 0,
        Number(this.body?.querySelector<HTMLInputElement>('#wb-wp-tz')?.value ?? 0) || 0
      ]
      const radius = Math.max(0.02, Number(this.body?.querySelector<HTMLInputElement>('#wb-wp-rad')?.value ?? 0.12) || 0.12)

      this.session.editor.weaponConfirmState = {
        weaponClass: (this.body?.querySelector<HTMLSelectElement>('#wb-wp-class')?.value ?? 'sword') as WeaponPreparationProposal['weaponClass'],
        parentBoneName: bone.name,
        grip,
        tip,
        radius
      }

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

      this.session.project.attachments = [gripAnchor, tipAnchor]
      this.session.editor.equipment.set_anchors(this.session.project.attachments)

      if (this.session.project.combatProfiles[0] !== undefined) {
        const len = new Vector3(...grip).distanceTo(new Vector3(...tip))
        this.session.project.combatProfiles[0].traces = [
          {
            traceId: 'tr_main_weapon',
            label: `${this.session.editor.lastWeaponProposal?.weaponClass ?? 'Weapon'} Trace`,
            startAnchorId: gripAnchor.anchorId,
            endAnchorId: tipAnchor.anchorId,
            shapeType: 'swept-sphere',
            radiusMeters: radius,
            spatialSamples: Math.max(3, Math.min(10, Math.ceil(len / (radius * 1.5)))),
            maxTemporalSubsteps: 8,
            maxArcAngleRadians: 0.22,
            repeatPolicy: 'once-per-strike',
            rearmIntervalSeconds: 0.25,
            respectEnvironmentOcclusion: true
          }
        ]
      }
      this.session.log(`Confirmed weapon anchors on "${bone.name}" (radius=${radius}m).`)
    })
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
