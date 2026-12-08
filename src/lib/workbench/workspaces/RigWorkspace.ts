import { type Bone, Vector3 } from 'three'
import { CommandHistory, snapshot_command } from '../../history/CommandHistory.ts'
import { CharacterAnatomyAnalyzer } from '../../rigging/CharacterAnatomyAnalyzer.ts'
import { BONE_REFERENCE_CATEGORY_LABELS, find_dangling_bone_references } from '../../rigging/BoneReferenceIndex.ts'
import {
  ProceduralWingTailSystem,
  type TailBehaviorPreset,
  type WingFlightMode
} from '../../secondary-motion/ProceduralWingTailSystem.ts'
import { type RigEditorContext, type WorkbenchSession } from '../WorkbenchSession.ts'
import { bind_control, escape_html, patch_workspace, render_shared_timeline, type WorkspaceController } from './WorkspaceController.ts'

/** Rig & AI tab: rig intelligence, anatomy, bone-chain editing, wings and tails. */
export class RigWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null
  private readonly histories = new WeakMap<RigEditorContext, CommandHistory>()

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

  public render (body: HTMLElement): void {
    this.body = body
    const profile = this.session.project.rigProfiles[0]
    const timelineHtml = render_shared_timeline(this.session)
    const skeletonBones = this.session.editor.skeleton.bones ?? []
    const caps = profile?.validation.supportedCapabilities.join(', ') ?? 'none'
    const missing = profile?.validation.missingRequirements.join(', ') || 'None'
    const boneOptions = skeletonBones.map((b) =>
      `<option value="${escape_html(b.name)}" ${b.name === this.session.editor.tailFormState.parentBoneName ? 'selected' : ''}>${escape_html(b.name)}</option>`
    ).join('')
    const editBoneOptions = skeletonBones.map((b) =>
      `<option value="${escape_html(b.name)}" ${b.name === this.session.editor.selectedEditBoneName ? 'selected' : ''}>${escape_html(b.name)}</option>`
    ).join('')
    const wingBoneOptions = (selectedName: string) =>
      `<option value="">(auto-detect / none)</option>` +
      skeletonBones
        .filter((b, idx) => idx > 0 || skeletonBones.length === 1)
        .map((b) => `<option value="${escape_html(b.name)}" ${b.name === selectedName ? 'selected' : ''}>${escape_html(b.name)}</option>`)
        .join('')
    const chains = this.session.editor.tailBuilder.get_chains()
    const anat = this.session.editor.lastAnatomyReport
    const tail = this.session.editor.tailFormState
    const customizedTail = tail.direction.some((value, axis) => value !== [0, 0, -1][axis]) ||
      !tail.includeTerminalTipBone

    patch_workspace(body, `
      ${timelineHtml}
      ${this.render_dangling_references_card()}
      <div class="m2m-wb-card" data-wb-section="1">
        <strong>Rig capabilities</strong>
        <div>Supported: <code>${escape_html(caps)}</code> | Limbs: <strong>${profile?.supportLimbs.length ?? 0}</strong> | Chains: <strong>${chains.length}</strong></div>
        <div>${anat !== null ? `Suggested rig type: <strong>${anat.archetype}</strong>. Mapping confidence: ${Math.round(anat.overallConfidence * 100)}%.` : `Missing: <small>${escape_html(missing)}</small>`}</div>
        ${anat !== null && anat.ambiguousJoints.length > 0 ? `<details data-wb-section="anatomy-review">
          <summary>Review ${anat.ambiguousJoints.length} uncertain joints</summary>
          <ul>${anat.ambiguousJoints.map((joint) => `<li>${escape_html(joint.boneName)} · ${escape_html(joint.reason)}</li>`).join('')}</ul>
          <p class="mx-standard-only">Switch to Pro to select or edit individual joints.</p>
        </details>` : ''}
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-analyze-anatomy">Analyze Anatomy</button>
          <button type="button" class="m2m-wb-btn" id="wb-apply-anatomy" ${anat !== null ? '' : 'disabled'}>Apply Proposal</button>
          <button type="button" class="m2m-wb-btn" id="wb-refresh-rig">Refresh Profile</button>
        </div>
      </div>
      <div class="m2m-wb-card mx-pro-only" data-wb-section="2">
        <strong>Edit bone chains</strong>
        <div class="m2m-wb-row">
          <label>Bone <select id="wb-edit-bone" class="m2m-wb-btn">${editBoneOptions}</select></label>
          <button type="button" class="m2m-wb-btn" id="wb-bone-split">Split</button>
          <button type="button" class="m2m-wb-btn" id="wb-bone-merge">Merge</button>
          <button type="button" class="m2m-wb-btn" id="wb-bone-extend">Extend</button>
          <button type="button" class="m2m-wb-btn" id="wb-bone-mirror">Mirror</button>
          <button type="button" class="m2m-wb-btn" id="wb-bone-undo" ${this.session.editor.boneEditor.can_undo() ? '' : 'disabled'}>Undo</button>
        </div>
      </div>
      <div class="m2m-wb-card" data-wb-section="3">
        <strong>Wings and tails</strong>
        ${this.session.host.viewport === undefined ? '' : `
          <div class="m2m-wb-row" data-wb-section="tail-handles">
            <button type="button" class="m2m-wb-btn" id="wb-move-tail-tip">Move Tail Tip</button>
            <button type="button" class="m2m-wb-btn" id="wb-move-tail-bend">Move Tail Bend</button>
            <button type="button" class="m2m-wb-btn" id="wb-pick-tail-base">Pick Tail Base</button>
            <label><input type="checkbox" id="wb-tail-snap" ${this.session.host.viewport.snap ? 'checked' : ''} /> Snap 5 cm</label>
          </div>`}
        <div class="m2m-wb-row">
          <label>Parent Bone <select id="wb-tail-parent" class="m2m-wb-btn">${boneOptions}</select></label>
          <label>Segments <input id="wb-tail-segs" type="number" min="2" max="12" value="${this.session.editor.tailFormState.segmentCount}" style="width:48px" /></label>
        </div>
        <div class="m2m-wb-row">
          <label>Length (m) <input id="wb-tail-len" type="number" min="0.2" max="5" step="0.1" value="${this.session.editor.tailFormState.lengthMeters}" style="width:56px" /></label>
          <label>Droop (m) <input id="wb-tail-droop" type="number" min="-1" max="2" step="0.05" value="${this.session.editor.tailFormState.droopMeters}" style="width:56px" /></label>
          <label>Radius (m) <input id="wb-tail-rad" type="number" min="0.1" max="1.5" step="0.05" value="${this.session.editor.tailFormState.influenceRadius}" style="width:56px" /></label>
        </div>
        ${customizedTail ? '<p class="mx-standard-only">Custom tail settings active. Switch to Pro to edit direction or tip.</p>' : ''}
        <div class="m2m-wb-row mx-pro-only" data-wb-section="tail-direction">
          <label>Direction
            <input id="wb-tail-dx" aria-label="Tail direction X" type="number" step="0.1" value="${this.session.editor.tailFormState.direction[0]}" style="width:42px" />
            <input id="wb-tail-dy" aria-label="Tail direction Y" type="number" step="0.1" value="${this.session.editor.tailFormState.direction[1]}" style="width:42px" />
            <input id="wb-tail-dz" aria-label="Tail direction Z" type="number" step="0.1" value="${this.session.editor.tailFormState.direction[2]}" style="width:42px" />
          </label>
          <label><input type="checkbox" id="wb-tail-tip" ${this.session.editor.tailFormState.includeTerminalTipBone ? 'checked' : ''} /> Terminal tip bone</label>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-add-tail">Create Tail</button>
          <button type="button" class="m2m-wb-btn" id="wb-resample-tail" ${chains.length > 0 ? '' : 'disabled'}>Resample</button>
          <button type="button" class="m2m-wb-btn" id="wb-delete-tail" ${chains.length > 0 ? '' : 'disabled'}>Delete</button>
          <button type="button" class="m2m-wb-btn" id="wb-undo-tail" ${this.session.editor.tailBuilder.can_undo() ? '' : 'disabled'}>Undo</button>
        </div>
        <p class="mx-standard-only">${this.session.editor.manualWingLeftBoneName !== '' || this.session.editor.manualWingRightBoneName !== ''
          ? 'Custom wing joints are active. Switch to Pro to edit them.'
          : 'Flight uses mapped wing roots. Switch to Pro to choose different joints.'}</p>
        <div class="m2m-wb-row mx-pro-only" data-wb-section="wing-roots">
          <label>Left wing root <select id="wb-wing-left-bone" class="m2m-wb-btn">${wingBoneOptions(this.session.editor.manualWingLeftBoneName)}</select></label>
          <label>Right wing root <select id="wb-wing-right-bone" class="m2m-wb-btn">${wingBoneOptions(this.session.editor.manualWingRightBoneName)}</select></label>
          ${this.session.host.viewport === undefined ? '' : `
            <button type="button" class="m2m-wb-btn" id="wb-pick-wing-left">Pick Left Wing</button>
            <button type="button" class="m2m-wb-btn" id="wb-pick-wing-right">Pick Right Wing</button>
            <button type="button" class="m2m-wb-btn" id="wb-mirror-wing">Suggest Opposite Wing</button>`}
        </div>
        <div class="m2m-wb-row">
          <label>Wing Mode
            <select id="wb-wing-mode" class="m2m-wb-btn">
              <option value="flap" ${this.session.editor.wingMode === 'flap' ? 'selected' : ''}>Flap</option>
              <option value="glide" ${this.session.editor.wingMode === 'glide' ? 'selected' : ''}>Glide</option>
              <option value="hover" ${this.session.editor.wingMode === 'hover' ? 'selected' : ''}>Hover</option>
              <option value="fold" ${this.session.editor.wingMode === 'fold' ? 'selected' : ''}>Fold</option>
            </select>
          </label>
          <label>Tail Preset
            <select id="wb-tail-preset" class="m2m-wb-btn">
              <option value="idle-sway" ${this.session.editor.tailPreset === 'idle-sway' ? 'selected' : ''}>Sway</option>
              <option value="curl" ${this.session.editor.tailPreset === 'curl' ? 'selected' : ''}>Curl</option>
              <option value="coil" ${this.session.editor.tailPreset === 'coil' ? 'selected' : ''}>Coil</option>
              <option value="strike" ${this.session.editor.tailPreset === 'strike' ? 'selected' : ''}>Strike</option>
              <option value="counterbalance" ${this.session.editor.tailPreset === 'counterbalance' ? 'selected' : ''}>Counterbalance</option>
            </select>
          </label>
          <button type="button" class="m2m-wb-btn" id="wb-gen-flight">Create Flight Animation</button>
        </div>
      </div>
    `)
    this.bind_rig_actions()
  }

  private bind_rig_actions (): void {
    bind_control(this.body?.querySelector('#wb-analyze-anatomy'), 'click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) {
        this.session.log('Load a rigged mesh first to analyze anatomy.')
        return
      }
      const skel = this.session.editor.skeleton
      this.session.editor.lastAnatomyReport = CharacterAnatomyAnalyzer.analyze(skel, this.session.editor.registry, meshes)
      this.session.project.anatomyReports = [this.session.editor.lastAnatomyReport]
      this.session.log(`Anatomy: ${this.session.editor.lastAnatomyReport.archetype} (${Math.round(this.session.editor.lastAnatomyReport.overallConfidence * 100)}% conf, ${this.session.editor.lastAnatomyReport.proposedProfile.supportLimbs.length} limbs, ${this.session.editor.lastAnatomyReport.proposedWings.length} wings, ${this.session.editor.lastAnatomyReport.ambiguousJoints.length} ambiguous).`)
    })

    bind_control(this.body?.querySelector('#wb-apply-anatomy'), 'click', () => {
      const editor = this.session.editor
      const report = editor.lastAnatomyReport
      if (report === null) return
      const before = { profiles: this.session.project.rigProfiles, chains: editor.tailBuilder.get_chains() }
      const after = {
        profiles: [report.proposedProfile, ...before.profiles.slice(1)],
        chains: before.chains.length > 0 ? before.chains : report.proposedSecondaryChains
      }
      const restore = (state: typeof before): void => {
        editor.tailBuilder.set_chains(state.chains)
        this.session.project.rigProfiles = state.profiles
        const secondary = this.session.project.secondaryMotionProfiles[0]
        if (secondary !== undefined) secondary.chains = editor.tailBuilder.get_chains()
        this.session.render()
      }
      restore(after)
      this.history().push(snapshot_command('Apply anatomy mapping', before, after, restore))
      this.session.log(`Applied the suggested ${report.archetype} profile with ${report.proposedProfile.supportLimbs.length} support limbs.`)
    })

    bind_control(this.body?.querySelector<HTMLSelectElement>('#wb-edit-bone'), 'change', (e) => {
      this.session.editor.selectedEditBoneName = (e.target as HTMLSelectElement).value
    })

    const runBoneEdit = (op: 'split' | 'merge' | 'extend' | 'mirror'): void => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) return
      const skel = this.session.editor.skeleton
      const boneName = this.body?.querySelector<HTMLSelectElement>('#wb-edit-bone')?.value ?? this.session.editor.selectedEditBoneName
      const bone = skel.bones.find((b) => b.name === boneName) ?? skel.bones[0]
      if (bone === undefined) return
      try {
        if (op === 'split') {
          const mid = this.session.editor.boneEditor.split_bone(skel, meshes, this.session.editor.registry, bone, 0.5)
          this.session.sync_editor()
          this.session.log(`Split "${bone.name}" -> created "${mid.name}".`)
        } else if (op === 'merge') {
          const parent = this.session.editor.boneEditor.merge_bones(skel, meshes, this.session.editor.registry, bone)
          this.session.editor.selectedEditBoneName = parent.name
          this.session.sync_editor()
          this.session.log(`Merged "${bone.name}" into "${parent.name}".`)
        } else if (op === 'extend') {
          const ext = this.session.editor.boneEditor.extend_chain(skel, meshes, this.session.editor.registry, bone, [0, 0.2, 0])
          this.session.sync_editor()
          this.session.log(`Extended "${bone.name}" with "${ext.name}".`)
        } else {
          const mirrored = this.session.editor.boneEditor.mirror_chain(skel, meshes, this.session.editor.registry, bone, 'x')
          this.session.sync_editor()
          this.session.log(`Mirrored chain from "${bone.name}" (${mirrored.length} bone(s)).`)
        }
      } catch (err) {
        this.session.log(`Bone edit failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    bind_control(this.body?.querySelector('#wb-bone-split'), 'click', () => runBoneEdit('split'))
    bind_control(this.body?.querySelector('#wb-bone-merge'), 'click', () => runBoneEdit('merge'))
    bind_control(this.body?.querySelector('#wb-bone-extend'), 'click', () => runBoneEdit('extend'))
    bind_control(this.body?.querySelector('#wb-bone-mirror'), 'click', () => runBoneEdit('mirror'))
    bind_control(this.body?.querySelector('#wb-bone-undo'), 'click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) return
      if (this.session.editor.boneEditor.undo(this.session.editor.skeleton, meshes, this.session.editor.registry)) {
        this.session.sync_editor()
        this.session.log('Undid bone-chain topology edit.')
      }
    })

    bind_control(this.body?.querySelector<HTMLSelectElement>('#wb-wing-left-bone'), 'change', (e) => {
      this.session.editor.manualWingLeftBoneName = (e.target as HTMLSelectElement).value
    })
    bind_control(this.body?.querySelector<HTMLSelectElement>('#wb-wing-right-bone'), 'change', (e) => {
      this.session.editor.manualWingRightBoneName = (e.target as HTMLSelectElement).value
    })
    bind_control(this.body?.querySelector<HTMLSelectElement>('#wb-wing-mode'), 'change', (e) => {
      this.session.editor.wingMode = (e.target as HTMLSelectElement).value as WingFlightMode
    })
    bind_control(this.body?.querySelector<HTMLSelectElement>('#wb-tail-preset'), 'change', (e) => {
      this.session.editor.tailPreset = (e.target as HTMLSelectElement).value as TailBehaviorPreset
    })
    bind_control(this.body?.querySelector('#wb-gen-flight'), 'click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) {
        this.session.log('Load a rigged mesh first.')
        return
      }
      const skel = this.session.editor.skeleton
      const rootBone = skel.bones[0]
      const anat = this.session.editor.lastAnatomyReport ?? CharacterAnatomyAnalyzer.analyze(skel, this.session.editor.registry, meshes)

      const collectManualChain = (startBoneName: string, side: 'left' | 'right') => {
        if (startBoneName === '') return null
        const startBone = skel.bones.find((b) => b.name === startBoneName)
        if (startBone === undefined || (skel.bones.length > 1 && startBone === rootBone)) {
          return null
        }
        const chainIds: string[] = []
        let curr: Bone | undefined = startBone
        for (let depth = 0; depth < 4 && curr !== undefined; depth++) {
          chainIds.push(this.session.editor.registry.get_bone_id(curr) ?? curr.name)
          curr = curr.children.find((c): c is Bone => skel.bones.includes(c as Bone))
        }
        return {
          ...ProceduralWingTailSystem.create_default_wing_config(side, chainIds, [], this.session.editor.wingSpanMeters),
          flightMode: this.session.editor.wingMode,
          flapFrequencyHz: this.session.editor.wingFreqHz
        }
      }

      const manualWings = [
        collectManualChain(this.session.editor.manualWingLeftBoneName, 'left'),
        collectManualChain(this.session.editor.manualWingRightBoneName, 'right')
      ].filter((w): w is NonNullable<typeof w> => w !== null)

      const wingConfigs = manualWings.length > 0
        ? manualWings
        : anat.proposedWings.map((w) => ({
            ...ProceduralWingTailSystem.create_default_wing_config(w.side, w.mainChainBoneIds, w.digitChainsBoneIds, Math.max(1.2, w.spanMeters)),
            flightMode: this.session.editor.wingMode,
            flapFrequencyHz: this.session.editor.wingFreqHz
          }))

      if (wingConfigs.length === 0) {
        this.session.log('No wings detected or mapped. Check the rig or switch to Pro to assign wing joints.', 'warning', 'review-rig')
        return
      }

      const flightClip = ProceduralWingTailSystem.generate_flight_cycle({
        clipName: `flight_${this.session.editor.wingMode}`,
        wings: wingConfigs,
        skeleton: skel,
        registry: this.session.editor.registry,
        pelvisBoneId: this.session.project.rigProfiles[0]?.pelvisBoneId
      })
      this.session.remember_bake(flightClip)
      this.session.project.wingProfiles = wingConfigs
      this.session.log(`Generated "${flightClip.name}" (${flightClip.duration.toFixed(2)}s, ${wingConfigs.length} wing(s), mode=${this.session.editor.wingMode}).`)
    })

    bind_control(this.body?.querySelector('#wb-refresh-rig'), 'click', () => {
      this.session.sync_editor()
      this.session.log(`Profile refreshed: ${this.session.project.rigProfiles[0]?.supportLimbs.length ?? 0} limb(s).`)
    })

    for (const control of this.body?.querySelectorAll('#wb-tail-parent, [id^="wb-tail-"]:is(input, select)') ?? []) {
      if (control.id === 'wb-tail-preset' || control.id === 'wb-tail-snap') continue
      bind_control(control, 'change', () => this.read_tail_settings())
    }
    this.bind_viewport_actions()

    bind_control(this.body?.querySelector('#wb-add-tail'), 'click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) {
        this.session.log('No active skinned mesh found in viewport.')
        return
      }
      const skel = this.session.editor.skeleton
      const selectedName = this.body?.querySelector<HTMLSelectElement>('#wb-tail-parent')?.value
      const parentBone = skel.bones.find((b) => b.name === selectedName) ??
        skel.bones.find((b) => /hips|pelvis/i.test(b.name)) ??
        skel.bones[0]
      const curvePoints = this.read_tail_curve_from_form(parentBone)
      try {
        const res = this.session.editor.tailBuilder.create_tail(skel, meshes, this.session.editor.registry, {
          parentBone,
          curvePoints,
          segmentCount: this.session.editor.tailFormState.segmentCount,
          influenceRadiusMeters: this.session.editor.tailFormState.influenceRadius,
          includeTerminalTipBone: this.session.editor.tailFormState.includeTerminalTipBone
        })
        this.session.sync_editor()
        this.session.log(`Created tail "${res.chainDefinition.label}" (${res.createdBones.length} bones, ${res.affectedVertexCount} vertices weighted).`)
      } catch (err) {
        this.session.log(`Tail skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    bind_control(this.body?.querySelector('#wb-resample-tail'), 'click', () => {
      const meshes = this.session.editor.meshes
      const chain = this.session.editor.tailBuilder.get_chains()[0]
      if (meshes.length === 0 || chain === undefined) return
      const skel = this.session.editor.skeleton
      const firstBone = this.session.editor.registry.get_bone_by_id(chain.boneIds[0])
      const parentBone = (firstBone?.parent as Bone | null) ?? skel.bones[0]
      const curvePoints = this.read_tail_curve_from_form(parentBone)
      try {
        const res = this.session.editor.tailBuilder.resample_tail(
          chain.chainId,
          this.session.editor.tailFormState.segmentCount,
          curvePoints,
          this.session.editor.tailFormState.influenceRadius,
          skel,
          meshes,
          this.session.editor.registry
        )
        this.session.sync_editor()
        this.session.log(`Resampled tail to ${res.deformingBoneIds.length} segment(s).`)
      } catch (err) {
        this.session.log(`Resample failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    bind_control(this.body?.querySelector('#wb-delete-tail'), 'click', () => {
      const meshes = this.session.editor.meshes
      const chain = this.session.editor.tailBuilder.get_chains()[0]
      if (meshes.length === 0 || chain === undefined) return
      if (this.session.editor.tailBuilder.delete_tail(chain.chainId, this.session.editor.skeleton, meshes, this.session.editor.registry)) {
        this.session.sync_editor()
        this.session.log(`Deleted tail "${chain.label}".`)
      }
    })

    bind_control(this.body?.querySelector('#wb-undo-tail'), 'click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) return
      if (this.session.editor.tailBuilder.undo(this.session.editor.skeleton, meshes, this.session.editor.registry)) {
        this.session.sync_editor()
        this.session.log('Undid tail topology change and restored original skin weights.')
      }
    })
  }

  private bind_viewport_actions (): void {
    const viewport = this.session.host.viewport
    if (viewport === undefined) return
    const editor = this.session.editor
    const restore = (settings: RigEditorContext['tailFormState']): void => {
      editor.tailFormState = structuredClone(settings)
      this.session.render()
    }
    const editTail = (label: string, next: RigEditorContext['tailFormState']): void => {
      const before = structuredClone(editor.tailFormState)
      if (JSON.stringify(before) === JSON.stringify(next)) return
      restore(next)
      this.history().push(snapshot_command(label, before, next, restore))
      this.session.log(`${label}. Use Create Tail or Resample to apply the shape.`)
    }
    bind_control(this.body?.querySelector('#wb-tail-snap'), 'change', (event) => {
      viewport.set_snap((event.target as HTMLInputElement).checked)
    })
    bind_control(this.body?.querySelector('#wb-pick-tail-base'), 'click', () => {
      this.session.stop_preview()
      if (editor.skeleton.bones.length === 0) return
      viewport.pick_bone(editor.skeleton.bones, (bone) => {
        editTail('Set tail base', { ...structuredClone(editor.tailFormState), parentBoneName: bone.name })
      })
      this.session.log('Click a highlighted joint to place the tail base.', 'ready')
    })
    const moveTail = (handle: 'tip' | 'bend'): void => {
      const parent = editor.skeleton.bones.find((bone) => bone.name === editor.tailFormState.parentBoneName)
      if (parent === undefined) return
      this.session.stop_preview()
      const curve = this.read_tail_curve_from_form(parent)
      const origin = parent.getWorldPosition(new Vector3())
      const index = handle === 'tip' ? 2 : 1
      const position = curve[index]
      const initialDroop = editor.tailFormState.droopMeters
      if (!viewport.move(position, (world) => {
        const next = structuredClone(editor.tailFormState)
        if (handle === 'bend') {
          next.droopMeters = Math.max(-1, Math.min(2, initialDroop + (position.y - world.y) / 0.45))
        } else {
          const delta = world.sub(origin)
          delta.y += next.droopMeters
          next.lengthMeters = Math.max(0.2, Math.min(5, delta.length()))
          if (delta.lengthSq() > 1e-6) next.direction = delta.normalize().toArray()
        }
        editTail(handle === 'tip' ? 'Moved tail tip' : 'Moved tail bend', next)
      }, [[origin, ...curve]])) return
      this.session.log(handle === 'tip' ? 'Drag the X, Y or Z arrows to move the tail tip.' : 'Drag the Y arrow to adjust the tail bend.', 'ready')
    }
    bind_control(this.body?.querySelector('#wb-move-tail-tip'), 'click', () => moveTail('tip'))
    bind_control(this.body?.querySelector('#wb-move-tail-bend'), 'click', () => moveTail('bend'))
    const setWing = (side: 'Left' | 'Right', name: string): void => {
      const key = side === 'Left' ? 'manualWingLeftBoneName' : 'manualWingRightBoneName'
      const restoreWing = (value: string): void => {
        editor[key] = value
        this.session.render()
      }
      const before = editor[key]
      if (before === name) return
      restoreWing(name)
      this.history().push(snapshot_command(`Set ${side.toLowerCase()} wing root`, before, name, restoreWing))
      this.session.log(`${side} wing root set to “${name}”.`)
    }
    for (const side of ['Left', 'Right'] as const) {
      bind_control(this.body?.querySelector(`#wb-pick-wing-${side.toLowerCase()}`), 'click', () => {
        this.session.stop_preview()
        viewport.pick_bone(editor.skeleton.bones.slice(1), (bone) => setWing(side, bone.name))
        this.session.log(`Click a highlighted joint for the ${side.toLowerCase()} wing root.`, 'ready')
      })
    }
    bind_control(this.body?.querySelector('#wb-mirror-wing'), 'click', () => {
      const left = editor.manualWingLeftBoneName
      const right = editor.manualWingRightBoneName
      const name = left !== '' ? left.replace(/left/gi, 'right').replace(/([_.-])l$/i, '$1r')
        : right.replace(/right/gi, 'left').replace(/([_.-])r$/i, '$1l')
      const mirror = editor.skeleton.bones.find((bone) => bone.name.toLowerCase() === name.toLowerCase())
      if (mirror !== undefined && name !== (left || right)) setWing(left !== '' ? 'Right' : 'Left', mirror.name)
      else this.session.log('No matching opposite joint was found. Pick the other wing root in the viewport.', 'warning')
    })
  }

  private read_tail_settings (): void {
    const settings = this.session.editor.tailFormState
    const read = (id: string, fallback: number): number => {
      const value = this.body?.querySelector<HTMLInputElement>(id)?.valueAsNumber
      return value !== undefined && Number.isFinite(value) ? value : fallback
    }
    const tipCheckbox = this.body?.querySelector<HTMLInputElement>('#wb-tail-tip')
    const parentSelect = this.body?.querySelector<HTMLSelectElement>('#wb-tail-parent')

    settings.parentBoneName = parentSelect?.value ?? settings.parentBoneName
    settings.segmentCount = Math.max(2, Math.min(12, Math.round(read('#wb-tail-segs', settings.segmentCount))))
    settings.lengthMeters = Math.max(0.2, read('#wb-tail-len', settings.lengthMeters))
    settings.droopMeters = read('#wb-tail-droop', settings.droopMeters)
    settings.influenceRadius = Math.max(0.08, read('#wb-tail-rad', settings.influenceRadius))
    settings.direction = [
      read('#wb-tail-dx', settings.direction[0]),
      read('#wb-tail-dy', settings.direction[1]),
      read('#wb-tail-dz', settings.direction[2])
    ]
    settings.includeTerminalTipBone = tipCheckbox?.checked ?? settings.includeTerminalTipBone
  }

  private read_tail_curve_from_form (parentBone: Bone): Vector3[] {
    this.read_tail_settings()
    parentBone.updateMatrixWorld(true)
    const origin = parentBone.getWorldPosition(new Vector3())
    const dir = new Vector3(...this.session.editor.tailFormState.direction)
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1)
    dir.normalize()

    const L = this.session.editor.tailFormState.lengthMeters
    const droop = this.session.editor.tailFormState.droopMeters
    return [
      origin.clone().addScaledVector(dir, L * 0.1),
      origin.clone().addScaledVector(dir, L * 0.55).add(new Vector3(0, -droop * 0.45, 0)),
      origin.clone().addScaledVector(dir, L).add(new Vector3(0, -droop, 0))
    ]
  }

  private render_dangling_references_card (): string {
    const dangling = find_dangling_bone_references(this.session.project, this.session.editor.registry.get_rig_id())
    if (dangling.length === 0) return ''
    const byCategory = new Map<string, string[]>()
    for (const ref of dangling) {
      const label = BONE_REFERENCE_CATEGORY_LABELS[ref.category]
      byCategory.set(label, [...(byCategory.get(label) ?? []), `${ref.label} → ${ref.boneId}`])
    }
    const items = Array.from(byCategory, ([label, entries]) =>
      `<li><strong>${escape_html(label)}:</strong> ${entries.map((entry) => escape_html(entry)).join(', ')}</li>`).join('')
    return `
        <div class="m2m-wb-card m2m-wb-warning" id="wb-dangling-refs" role="alert">
          <strong>Bone references that no longer resolve <span class="m2m-wb-badge err">${dangling.length}</span></strong>
          <p>These records point at joint identities this character no longer has, usually because a joint was kept as new
          during identity review. Re-point or remove them; the export check reports each one as an error.</p>
          <ul>${items}</ul>
        </div>`
  }
}
