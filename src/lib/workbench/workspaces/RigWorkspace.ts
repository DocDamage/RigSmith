import { type Bone, Vector3 } from 'three'
import { CharacterAnatomyAnalyzer } from '../../rigging/CharacterAnatomyAnalyzer.ts'
import { BONE_REFERENCE_CATEGORY_LABELS, find_dangling_bone_references } from '../../rigging/BoneReferenceIndex.ts'
import {
  ProceduralWingTailSystem,
  type TailBehaviorPreset,
  type WingFlightMode
} from '../../secondary-motion/ProceduralWingTailSystem.ts'
import { type WorkbenchSession } from '../WorkbenchSession.ts'
import { escape_html, render_shared_timeline, type WorkspaceController } from './WorkspaceController.ts'

/** Rig & AI tab: rig intelligence, anatomy, bone-chain editing, wings and tails. */
export class RigWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null

  constructor (session: WorkbenchSession) {
    this.session = session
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

    body.innerHTML = `
      ${timelineHtml}
      ${this.render_dangling_references_card()}
      <div class="m2m-wb-card">
        <strong>Universal Rig Intelligence (#1)</strong>
        <div>Supported: <code>${caps}</code> | Limbs: <strong>${profile?.supportLimbs.length ?? 0}</strong> | Chains: <strong>${chains.length}</strong></div>
        <div>${anat !== null ? `Archetype: <span class="m2m-wb-badge ok">${anat.archetype}</span> Conf: <strong>${Math.round(anat.overallConfidence * 100)}%</strong> Ambiguous: <strong>${anat.ambiguousJoints.length}</strong>` : `Missing: <small>${missing}</small>`}</div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-analyze-anatomy">Analyze Anatomy</button>
          <button type="button" class="m2m-wb-btn" id="wb-apply-anatomy" ${anat !== null ? '' : 'disabled'}>Apply Proposal</button>
          <button type="button" class="m2m-wb-btn" id="wb-refresh-rig">Refresh Profile</button>
        </div>
      </div>
      <div class="m2m-wb-card">
        <strong>Visual Bone-Chain Editor (#1)</strong>
        <div class="m2m-wb-row">
          <label>Bone <select id="wb-edit-bone" class="m2m-wb-btn">${editBoneOptions}</select></label>
          <button type="button" class="m2m-wb-btn" id="wb-bone-split">Split</button>
          <button type="button" class="m2m-wb-btn" id="wb-bone-merge">Merge</button>
          <button type="button" class="m2m-wb-btn" id="wb-bone-extend">Extend</button>
          <button type="button" class="m2m-wb-btn" id="wb-bone-mirror">Mirror</button>
          <button type="button" class="m2m-wb-btn" id="wb-bone-undo" ${this.session.editor.boneEditor.can_undo() ? '' : 'disabled'}>Undo</button>
        </div>
      </div>
      <div class="m2m-wb-card">
        <strong>Procedural Wings &amp; Tail Rigging (#5)</strong>
        <div class="m2m-wb-row">
          <label>Parent Bone <select id="wb-tail-parent" class="m2m-wb-btn">${boneOptions}</select></label>
          <label>Segments <input id="wb-tail-segs" type="number" min="2" max="12" value="${this.session.editor.tailFormState.segmentCount}" style="width:48px" /></label>
        </div>
        <div class="m2m-wb-row">
          <label>Length (m) <input id="wb-tail-len" type="number" min="0.2" max="5" step="0.1" value="${this.session.editor.tailFormState.lengthMeters}" style="width:56px" /></label>
          <label>Droop (m) <input id="wb-tail-droop" type="number" min="-1" max="2" step="0.05" value="${this.session.editor.tailFormState.droopMeters}" style="width:56px" /></label>
          <label>Radius (m) <input id="wb-tail-rad" type="number" min="0.1" max="1.5" step="0.05" value="${this.session.editor.tailFormState.influenceRadius}" style="width:56px" /></label>
        </div>
        <div class="m2m-wb-row">
          <label>Dir X/Y/Z
            <input id="wb-tail-dx" type="number" step="0.1" value="${this.session.editor.tailFormState.direction[0]}" style="width:42px" />
            <input id="wb-tail-dy" type="number" step="0.1" value="${this.session.editor.tailFormState.direction[1]}" style="width:42px" />
            <input id="wb-tail-dz" type="number" step="0.1" value="${this.session.editor.tailFormState.direction[2]}" style="width:42px" />
          </label>
          <label><input type="checkbox" id="wb-tail-tip" ${this.session.editor.tailFormState.includeTerminalTipBone ? 'checked' : ''} /> Terminal tip bone</label>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-add-tail">Create Tail</button>
          <button type="button" class="m2m-wb-btn" id="wb-resample-tail" ${chains.length > 0 ? '' : 'disabled'}>Resample</button>
          <button type="button" class="m2m-wb-btn" id="wb-delete-tail" ${chains.length > 0 ? '' : 'disabled'}>Delete</button>
          <button type="button" class="m2m-wb-btn" id="wb-undo-tail" ${this.session.editor.tailBuilder.can_undo() ? '' : 'disabled'}>Undo</button>
        </div>
        <div class="m2m-wb-row">
          <label>L Wing Root <select id="wb-wing-left-bone" class="m2m-wb-btn">${wingBoneOptions(this.session.editor.manualWingLeftBoneName)}</select></label>
          <label>R Wing Root <select id="wb-wing-right-bone" class="m2m-wb-btn">${wingBoneOptions(this.session.editor.manualWingRightBoneName)}</select></label>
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
          <button type="button" class="m2m-wb-btn" id="wb-gen-flight">Gen Flight Cycle</button>
        </div>
      </div>
      <div class="m2m-wb-log">${escape_html(this.session.lastLog)}</div>
    `
    this.bind_rig_actions()
  }

  private bind_rig_actions (): void {
    this.body?.querySelector('#wb-analyze-anatomy')?.addEventListener('click', () => {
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

    this.body?.querySelector('#wb-apply-anatomy')?.addEventListener('click', () => {
      if (this.session.editor.lastAnatomyReport === null) return
      this.session.project.rigProfiles[0] = this.session.editor.lastAnatomyReport.proposedProfile
      if (this.session.editor.lastAnatomyReport.proposedSecondaryChains.length > 0 && this.session.editor.tailBuilder.get_chains().length === 0) {
        this.session.editor.tailBuilder.set_chains(this.session.editor.lastAnatomyReport.proposedSecondaryChains)
        if (this.session.project.secondaryMotionProfiles[0] !== undefined) {
          this.session.project.secondaryMotionProfiles[0].chains = this.session.editor.tailBuilder.get_chains()
        }
      }
      this.session.log(`Applied proposed ${this.session.editor.lastAnatomyReport.archetype} profile (${this.session.editor.lastAnatomyReport.proposedProfile.supportLimbs.length} support limbs).`)
    })

    this.body?.querySelector<HTMLSelectElement>('#wb-edit-bone')?.addEventListener('change', (e) => {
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

    this.body?.querySelector('#wb-bone-split')?.addEventListener('click', () => runBoneEdit('split'))
    this.body?.querySelector('#wb-bone-merge')?.addEventListener('click', () => runBoneEdit('merge'))
    this.body?.querySelector('#wb-bone-extend')?.addEventListener('click', () => runBoneEdit('extend'))
    this.body?.querySelector('#wb-bone-mirror')?.addEventListener('click', () => runBoneEdit('mirror'))
    this.body?.querySelector('#wb-bone-undo')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) return
      if (this.session.editor.boneEditor.undo(this.session.editor.skeleton, meshes, this.session.editor.registry)) {
        this.session.sync_editor()
        this.session.log('Undid bone-chain topology edit.')
      }
    })

    this.body?.querySelector<HTMLSelectElement>('#wb-wing-left-bone')?.addEventListener('change', (e) => {
      this.session.editor.manualWingLeftBoneName = (e.target as HTMLSelectElement).value
    })
    this.body?.querySelector<HTMLSelectElement>('#wb-wing-right-bone')?.addEventListener('change', (e) => {
      this.session.editor.manualWingRightBoneName = (e.target as HTMLSelectElement).value
    })
    this.body?.querySelector<HTMLSelectElement>('#wb-wing-mode')?.addEventListener('change', (e) => {
      this.session.editor.wingMode = (e.target as HTMLSelectElement).value as WingFlightMode
    })
    this.body?.querySelector<HTMLSelectElement>('#wb-tail-preset')?.addEventListener('change', (e) => {
      this.session.editor.tailPreset = (e.target as HTMLSelectElement).value as TailBehaviorPreset
    })
    this.body?.querySelector('#wb-gen-flight')?.addEventListener('click', () => {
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
        this.session.log('No wings detected or mapped. Select Left/Right Wing Root bones (not the root bone) or analyze a winged rig first.')
        return
      }

      const flightClip = ProceduralWingTailSystem.generate_flight_cycle({
        clipName: `flight_${this.session.editor.wingMode}`,
        wings: wingConfigs,
        skeleton: skel,
        registry: this.session.editor.registry,
        pelvisBoneId: this.session.project.rigProfiles[0]?.pelvisBoneId
      })
      this.session.editor.lastBakedClip = flightClip
      this.session.project.wingProfiles = wingConfigs
      this.session.log(`Generated "${flightClip.name}" (${flightClip.duration.toFixed(2)}s, ${wingConfigs.length} wing(s), mode=${this.session.editor.wingMode}).`)
    })

    this.body?.querySelector('#wb-refresh-rig')?.addEventListener('click', () => {
      this.session.sync_editor()
      this.session.log(`Profile refreshed: ${this.session.project.rigProfiles[0]?.supportLimbs.length ?? 0} limb(s).`)
    })

    this.body?.querySelector('#wb-add-tail')?.addEventListener('click', () => {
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

    this.body?.querySelector('#wb-resample-tail')?.addEventListener('click', () => {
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

    this.body?.querySelector('#wb-delete-tail')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      const chain = this.session.editor.tailBuilder.get_chains()[0]
      if (meshes.length === 0 || chain === undefined) return
      if (this.session.editor.tailBuilder.delete_tail(chain.chainId, this.session.editor.skeleton, meshes, this.session.editor.registry)) {
        this.session.sync_editor()
        this.session.log(`Deleted tail "${chain.label}".`)
      }
    })

    this.body?.querySelector('#wb-undo-tail')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) return
      if (this.session.editor.tailBuilder.undo(this.session.editor.skeleton, meshes, this.session.editor.registry)) {
        this.session.sync_editor()
        this.session.log('Undid tail topology change and restored original skin weights.')
      }
    })
  }

  private read_tail_curve_from_form (parentBone: Bone): Vector3[] {
    const segInput = this.body?.querySelector<HTMLInputElement>('#wb-tail-segs')
    const lenInput = this.body?.querySelector<HTMLInputElement>('#wb-tail-len')
    const droopInput = this.body?.querySelector<HTMLInputElement>('#wb-tail-droop')
    const radInput = this.body?.querySelector<HTMLInputElement>('#wb-tail-rad')
    const dxInput = this.body?.querySelector<HTMLInputElement>('#wb-tail-dx')
    const dyInput = this.body?.querySelector<HTMLInputElement>('#wb-tail-dy')
    const dzInput = this.body?.querySelector<HTMLInputElement>('#wb-tail-dz')
    const tipCheckbox = this.body?.querySelector<HTMLInputElement>('#wb-tail-tip')
    const parentSelect = this.body?.querySelector<HTMLSelectElement>('#wb-tail-parent')

    this.session.editor.tailFormState.parentBoneName = parentSelect?.value ?? parentBone.name
    this.session.editor.tailFormState.segmentCount = Math.max(2, Math.min(12, Number(segInput?.value ?? this.session.editor.tailFormState.segmentCount) || 4))
    this.session.editor.tailFormState.lengthMeters = Math.max(0.2, Number(lenInput?.value ?? this.session.editor.tailFormState.lengthMeters) || 0.9)
    this.session.editor.tailFormState.droopMeters = Number(droopInput?.value ?? this.session.editor.tailFormState.droopMeters) || 0
    this.session.editor.tailFormState.influenceRadius = Math.max(0.08, Number(radInput?.value ?? this.session.editor.tailFormState.influenceRadius) || 0.45)
    this.session.editor.tailFormState.direction = [
      Number(dxInput?.value ?? this.session.editor.tailFormState.direction[0]) || 0,
      Number(dyInput?.value ?? this.session.editor.tailFormState.direction[1]) || 0,
      Number(dzInput?.value ?? this.session.editor.tailFormState.direction[2]) || -1
    ]
    this.session.editor.tailFormState.includeTerminalTipBone = tipCheckbox?.checked ?? this.session.editor.tailFormState.includeTerminalTipBone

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
