import { type UniversalExportPreset } from '../../asset-validation/UniversalExportCenter.ts'
import { type AutomationContext, type AutomationProposal } from '../../automation/AutomationEngine.ts'
import { automation_presets, create_automation_preset, editable_automation_stages } from '../../automation/AutomationPresets.ts'
import { WorkerExecutionError } from '../../automation/AutomationWorkerClient.ts'
import { CommandHistory, snapshot_command } from '../../history/CommandHistory.ts'
import { PoseAdapter } from '../../motion-runtime/PoseBuffer.ts'
import { type AutomationRecipe, type AutomationReport, type MotionProject } from '../../project/ProjectSchema.ts'
import { type RigEditorContext, type WorkbenchSession } from '../WorkbenchSession.ts'
import { bind_control, escape_html, patch_workspace, type WorkspaceController } from './WorkspaceController.ts'

const export_contents: Record<UniversalExportPreset, string> = {
  'glb-standard': 'A skinned model with materials, textures, and the selected animation. Choose a baked clip to include the foot placement and tail motion in its keys.',
  'fbx-standard': 'A skinned model with the selected animation. Choose a baked clip to include the foot placement and tail motion in its keys.',
  'm2m-project': 'An editable Project ZIP with models, clips, rig mappings, animation layers, and combat data.',
  'standalone-player': 'A browser player ZIP with character assets, clips, and playable combat and movement. Extract it and follow README-PLAYER.txt to launch locally.'
}

interface BatchReview {
  report: AutomationReport
  project: MotionProject
  source: MotionProject
  selected: Set<string>
}

/** Export & Auto tab: validated export, automation recipes and project files. */
export class ExportAutomationWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null
  private exportPreset: UniversalExportPreset = 'glb-standard'
  private readonly batchReviews = new WeakMap<RigEditorContext, BatchReview>()
  private readonly histories = new WeakMap<RigEditorContext, CommandHistory>()
  private readonly proposalSelection = new WeakMap<RigEditorContext, Set<string>>()
  private readonly proposalSource = new WeakMap<RigEditorContext, string>()

  constructor (session: WorkbenchSession, private readonly open_project: (file: File) => Promise<void>) {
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
    const workerBusy = this.session.activeWorkerAbort !== null
    const exp = this.session.lastExportInspection
    const { activeRecipe, lastProposal } = this.session.editor
    const recipeName = activeRecipe.presetName
    const customRecipe = activeRecipe.selectedClipIds.length > 0 || activeRecipe.stages.some((stage) =>
      Object.keys(stage.thresholds).length > 0 || (recipeName !== undefined &&
        stage.enabled !== automation_presets[recipeName]?.stages.some((id) => id === stage.stageId)))
    const selected = this.proposalSelection.get(this.session.editor) ?? new Set<string>()
    const clips = this.session.available_clips()
    const batch = this.batchReviews.get(this.session.editor)
    const expChecklist = (exp?.checklist ?? []).map((c) => `
      <div class="m2m-wb-list-item">
        <span>${escape_html(c.label)}</span>
        <span class="m2m-wb-badge ${c.passed ? 'ok' : c.severity === 'error' ? 'err' : 'warn'}">${c.passed ? 'PASS' : c.severity.toUpperCase()}</span>
        ${c.passed ? '' : `<small>${escape_html(c.details)}</small>`}
      </div>
    `).join('')

    patch_workspace(body, `
      <div class="m2m-wb-card" data-wb-section="1">
        <strong>Check and export</strong>
        <div class="m2m-wb-row">
          <label>Where will you use this?
            <select id="wb-export-preset" class="m2m-wb-btn">
              <option value="glb-standard" ${this.exportPreset === 'glb-standard' || this.exportPreset === 'fbx-standard' ? 'selected' : ''}>Animated character</option>
              <option value="m2m-project" ${this.exportPreset === 'm2m-project' ? 'selected' : ''}>Keep editing in RigSmith</option>
              <option value="standalone-player" ${this.exportPreset === 'standalone-player' ? 'selected' : ''}>Playable browser demo</option>
            </select>
          </label>
          ${this.exportPreset === 'glb-standard' || this.exportPreset === 'fbx-standard' ? `
            <label class="mx-pro-only">Format
              <select id="wb-character-format" class="m2m-wb-btn">
                <option value="glb-standard" ${this.exportPreset === 'glb-standard' ? 'selected' : ''}>GLB</option>
                <option value="fbx-standard" ${this.exportPreset === 'fbx-standard' ? 'selected' : ''}>FBX</option>
              </select>
            </label>` : ''}
          <button type="button" class="m2m-wb-btn" id="wb-inspect-export">Check Export</button>
          <button type="button" class="m2m-wb-btn primary" id="wb-run-validated-export">Check and Download</button>
          ${this.exportPreset === 'standalone-player' ? '<button type="button" class="m2m-wb-btn" id="wb-test-export">Test Export Here</button>' : ''}
        </div>
        <p>${export_contents[this.exportPreset]}</p>
        ${this.exportPreset === 'glb-standard' || this.exportPreset === 'fbx-standard' ? '<p>Live physics and combat rules require a Project ZIP or playable demo.</p>' : ''}
        ${this.exportPreset === 'fbx-standard' ? '<p class="mx-standard-only">FBX selected. Switch to Pro to change the file format.</p>' : ''}
        ${exp !== null ? `<div><strong>${exp.readyToExport ? 'Ready to export' : 'Review export issues'}</strong>
          <span class="mx-pro-only"> · Readiness ${exp.readinessScore}/100</span></div>` : ''}
        ${expChecklist ? `<div class="m2m-wb-list">${expChecklist}</div>` : ''}
      </div>
      <div class="m2m-wb-card" data-wb-section="2">
        <strong>Batch automation</strong>
        <label>Recipe
          <select id="wb-auto-recipe" aria-label="Recipe" ${workerBusy ? 'disabled' : ''}>
            ${recipeName === undefined ? '<option value="">Motion and combat setup</option>' : ''}
            ${Object.keys(automation_presets).map((name) =>
              `<option ${recipeName === name ? 'selected' : ''}>${escape_html(name)}</option>`).join('')}
          </select>
        </label>
        ${recipeName === undefined ? '' : `<p>${escape_html(automation_presets[recipeName]?.description ?? '')}</p>`}
        ${customRecipe ? '<p class="mx-standard-only">Custom recipe settings are active. Switch to Pro to edit them.</p>' : ''}
        ${recipeName === 'Rig + Bind + Check' ? '<a href="/create.html">Open Auto-Rigger</a>' : ''}
        <details class="mx-pro-only" data-wb-section="recipe-controls">
          <summary>Recipe settings</summary>
          <fieldset ${workerBusy ? 'disabled' : ''}>
            ${Object.entries(editable_automation_stages).map(([id, label]) => `
              <label><input type="checkbox" id="wb-stage-${id}" data-recipe-stage="${id}"
                ${activeRecipe.stages.find((stage) => stage.stageId === id)?.enabled !== false ? 'checked' : ''} /> ${label}</label>`).join('')}
            <label>Minimum foot plant (s)
              <input id="wb-contact-duration" type="number" min="0.02" max="3" step="0.01"
                value="${escape_html(String(activeRecipe.stages.find((stage) => stage.stageId === 'contact-analysis')?.thresholds.minDurationSeconds ?? 0.08))}" />
            </label>
            <label>Animations to check
              <select id="wb-recipe-clips" multiple size="4" aria-describedby="wb-recipe-scope">
                ${Array.from(clips, ([id, clip]) => `<option value="${escape_html(id)}" ${activeRecipe.selectedClipIds.includes(id) ? 'selected' : ''}>${escape_html(clip.name)}</option>`).join('')}
              </select>
            </label>
            <small id="wb-recipe-scope">Leave the selection empty to check every loaded animation.</small>
          </fieldset>
        </details>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-auto-analyze" ${workerBusy ? 'disabled' : ''}>Preview Automation</button>
          ${this.session.editor.pendingWorkerFallback === 'analyze' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-analyze">Retry in this tab</button>' : ''}
          <button type="button" class="m2m-wb-btn" id="wb-auto-apply" ${selected.size > 0 ? '' : 'disabled'}>Apply Selected</button>
          <button type="button" class="m2m-wb-btn" id="wb-auto-undo" ${this.history().can_undo() ? '' : 'disabled'}>${this.history().next_undo_label() === 'Apply batch' ? 'Undo Batch' : 'Undo'}</button>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-auto-batch" ${workerBusy ? 'disabled' : ''}>Preview Batch</button>
          <button type="button" class="m2m-wb-btn" id="wb-preflight-val">Check Project</button>
          <button type="button" class="m2m-wb-btn" id="wb-cancel-auto-worker" ${workerBusy ? '' : 'disabled'}>Cancel</button>
        </div>
        ${lastProposal === null ? '' : `
          <div class="m2m-wb-list" data-wb-section="automation-review">
            ${[
              ['rig', lastProposal.rigProfile !== undefined, 'Suggested joint mapping'],
              ['contacts', lastProposal.contactAnalyses.some((entry) => entry.tracks.length > 0), 'Foot plants'],
              ['colliders', lastProposal.colliderProposals !== undefined, 'Suggested colliders']
            ].filter(([, show]) => show).map(([id, , label]) => `<label class="m2m-wb-list-item">
                <input type="checkbox" id="wb-auto-scope-${id}" data-automation-scope="${id}" ${selected.has(String(id)) ? 'checked' : ''} /> ${label}
              </label>`).join('')}
            ${(lastProposal.preflightValidation?.issues ?? []).map((issue) => `<p>${escape_html(issue.message)}</p>`).join('')}
            ${lastProposal.warnings.map((warning) => `<p>${escape_html(warning)}</p>`).join('')}
          </div>`}
        ${batch === undefined ? '' : this.render_batch_review(batch)}
      </div>
      <div class="m2m-wb-card" data-wb-section="3">
        <strong>Project files</strong>
        <p>Save a portable copy to open on another device. Browser checkpoints are available from Quick Start.</p>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-save-project">Save Project ZIP</button>
          <button type="button" class="m2m-wb-btn" id="wb-load-project">Open Project ZIP</button>
          <input type="file" id="wb-load-project-input" accept=".zip,.m2m.zip" style="display:none" />
          <button type="button" class="m2m-wb-btn" id="wb-export-player">Export Playable Web Package</button>
        </div>
      </div>
    `)
    this.bind_auto_export_actions()
  }

  private render_batch_review (batch: BatchReview): string {
    const clips = this.session.available_clips()
    const review = batch.report.items.filter((item) => item.status !== 'succeeded' || item.stageResults.some((stage) => stage.warnings.length > 0))
    const complete = batch.report.items.filter((item) => !review.includes(item))
    const renderItem = (item: AutomationReport['items'][number]): string => {
      const name = escape_html(clips.get(item.itemId)?.name ?? item.itemId)
      const notes = [...item.stageResults.flatMap((stage) => stage.warnings), item.errorMessage].filter(Boolean).join(' ')
      const change = item.stageResults.some((stage) => stage.changesProposed > 0)
      return `<li data-wb-section="${escape_html(item.itemId)}">
        ${item.status === 'succeeded' && change ? `<label><input type="checkbox" data-batch-item="${escape_html(item.itemId)}"
          ${batch.selected.has(item.itemId) ? 'checked' : ''} /> ${name}</label>` : name}
        ${notes === '' ? '' : `<p>${escape_html(notes)}</p>`}
      </li>`
    }
    return `<section data-wb-section="batch-review" aria-label="Batch results">
      <strong>Batch results</strong>
      <p>${complete.length} ready · ${review.length} to review</p>
      ${review.length === 0 ? '' : `<strong>Needs review</strong><ul>${review.map(renderItem).join('')}</ul>`}
      ${complete.length === 0 ? '' : `<details data-wb-section="batch-ready"><summary>Ready clips</summary><ul>${complete.map(renderItem).join('')}</ul></details>`}
      <div class="m2m-wb-row">
        <button type="button" class="m2m-wb-btn primary" id="wb-batch-apply" ${batch.selected.size > 0 ? '' : 'disabled'}>Apply Selected Foot Plants</button>
        <button type="button" class="m2m-wb-btn" id="wb-batch-retry" ${batch.report.failureCount > 0 ? '' : 'disabled'}>Rerun Failed</button>
        <button type="button" class="m2m-wb-btn" id="wb-batch-discard">Discard Batch</button>
      </div>
    </section>`
  }

  private accept_proposal (editor: RigEditorContext, project: MotionProject, proposal: AutomationProposal): void {
    editor.lastProposal = proposal
    this.proposalSource.set(editor, JSON.stringify(project))
    this.proposalSelection.set(editor, new Set(proposal.contactAnalyses.some((analysis) => analysis.tracks.length > 0) &&
      proposal.contactAnalyses.every((analysis) => analysis.warnings.length === 0) ? ['contacts'] : []))
  }

  private bind_auto_export_actions (): void {
    const editor = this.session.editor
    const recipe = editor.activeRecipe
    const persist_recipe = (next: AutomationRecipe): void => {
      if (this.session.is_busy()) return
      next.selectedModelIds = [editor.registry.get_rig_id()]
      next.updatedAtIso = new Date().toISOString()
      editor.activeRecipe = next
      this.session.project.recipes = [
        next, ...this.session.project.recipes.filter((entry) => entry.recipeId !== next.recipeId)
      ]
      editor.lastProposal = null
      this.proposalSelection.delete(editor)
      this.batchReviews.delete(editor)
      this.session.render()
    }
    bind_control(this.body?.querySelector('#wb-auto-recipe'), 'change', (event) => {
      const name = (event.target as HTMLSelectElement).value
      if (!Object.prototype.hasOwnProperty.call(automation_presets, name)) return
      const saved = this.session.project.recipes.find((entry) =>
        entry.presetName === name && entry.selectedModelIds.includes(editor.registry.get_rig_id()))
      persist_recipe(saved === undefined ? create_automation_preset(name) : structuredClone(saved))
    })
    for (const checkbox of this.body?.querySelectorAll<HTMLInputElement>('[data-recipe-stage]') ?? []) {
      bind_control(checkbox, 'change', () => {
        persist_recipe({ ...recipe, stages: recipe.stages.map((stage) => stage.stageId === checkbox.dataset.recipeStage
          ? { ...stage, enabled: checkbox.checked }
          : stage) })
      })
    }
    bind_control(this.body?.querySelector('#wb-contact-duration'), 'change', (event) => {
      const input = event.target as HTMLInputElement
      if (!input.validity.valid || !Number.isFinite(input.valueAsNumber)) return
      persist_recipe({ ...recipe, stages: recipe.stages.map((stage) => stage.stageId === 'contact-analysis'
        ? { ...stage, thresholds: { ...stage.thresholds, minDurationSeconds: input.valueAsNumber } }
        : stage) })
    })
    bind_control(this.body?.querySelector('#wb-recipe-clips'), 'change', (event) => {
      const selected = (event.target as HTMLSelectElement).selectedOptions
      persist_recipe({ ...recipe, selectedClipIds: Array.from(selected, (option) => option.value) })
    })
    const proposalScope = this.proposalSelection.get(editor)
    for (const checkbox of this.body?.querySelectorAll<HTMLInputElement>('[data-automation-scope]') ?? []) {
      bind_control(checkbox, 'change', () => {
        const id = checkbox.dataset.automationScope!
        if (checkbox.checked) proposalScope?.add(id)
        else proposalScope?.delete(id)
        this.session.render()
      })
    }
    bind_control(this.body?.querySelector('#wb-character-format'), 'change', (event) => {
      this.exportPreset = (event.target as HTMLSelectElement).value as UniversalExportPreset
      this.session.lastExportInspection = null
      this.session.render()
    })
    bind_control(this.body?.querySelector<HTMLSelectElement>('#wb-export-preset'), 'change', (e) => {
      this.exportPreset = (e.target as HTMLSelectElement).value as UniversalExportPreset
      this.session.lastExportInspection = null
      this.session.render()
    })

    bind_control(this.body?.querySelector('#wb-inspect-export'), 'click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) {
        this.session.log('Open a rigged character before checking export.', 'warning', 'open-character')
        return
      }
      this.session.lastExportInspection = this.session.inspect_export(this.exportPreset)
      this.session.log(this.session.lastExportInspection.summary)
    })

    bind_control(this.body?.querySelector('#wb-run-validated-export'), 'click', () => {
      void this.session.run_validated_export(this.exportPreset)
    })
    bind_control(this.body?.querySelector('#wb-test-export'), 'click', () => {
      void this.session.run_validated_export('standalone-player', { preview: true })
    })

    const buildContext = (): AutomationContext => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) throw new Error('Load a skinned mesh first.')
      const skel = this.session.editor.skeleton
      return {
        project: this.session.project,
        skeleton: skel,
        skinnedMeshes: meshes,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        clips: this.session.available_clips()
      }
    }

    bind_control(this.body?.querySelector('#wb-cancel-auto-worker'), 'click', () => {
      this.session.cancel_job()
    })

    const runAnalyzeJob = (allowMainThreadFallback: boolean): void => {
      try {
        this.session.stop_preview()
        this.session.host.pause_clip?.()
        const ctx = buildContext()
        const ac = this.session.begin_job('Preparing automation preview')
        if (ac === null) return
        this.session.editor.pendingWorkerFallback = null
        void this.session.editor.automation.preview_async(ctx, this.session.editor.activeRecipe, ac.signal, allowMainThreadFallback)
          .then((proposal) => {
            if (!this.session.finish_job(ac)) return
            this.session.editor.pendingWorkerFallback = null
            this.accept_proposal(editor, ctx.project, proposal)
            this.session.log(`Preview ready. Reviewed ${proposal.contactAnalyses.length} animations.`)
          })
          .catch((err) => {
            if (!this.session.finish_job(ac)) return
            if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
              this.session.editor.pendingWorkerFallback = 'analyze'
              this.session.log(`Background task failed (${err.message}). Choose Retry in this tab to try again.`, 'error', 'retry-analyze')
              return
            }
            this.session.log(err instanceof Error ? err.message : String(err), 'error')
          })
      } catch (err) {
        this.session.log(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    bind_control(this.body?.querySelector('#wb-auto-analyze'), 'click', () => {
      runAnalyzeJob(false)
    })
    bind_control(this.body?.querySelector('#wb-fallback-analyze'), 'click', () => {
      runAnalyzeJob(true)
    })

    bind_control(this.body?.querySelector('#wb-auto-apply'), 'click', () => {
      if (editor.lastProposal === null || proposalScope === undefined || proposalScope.size === 0) return
      try {
        const ctx = buildContext()
        if (this.proposalSource.get(editor) !== JSON.stringify(ctx.project)) {
          this.session.log('The project changed after previewing automation. Preview it again.', 'warning')
          return
        }
        const res = editor.automation.apply(ctx, editor.lastProposal, {
          applyRigProfile: proposalScope.has('rig'), applyContacts: proposalScope.has('contacts'),
          applyColliders: proposalScope.has('colliders'), recordUndo: false
        })
        const restore = (project: MotionProject): void => {
          if (proposalScope.has('rig')) this.session.project.rigProfiles = project.rigProfiles
          if (proposalScope.has('contacts')) this.session.project.contactTracks = project.contactTracks
          if (proposalScope.has('colliders')) {
            const activeCombat = this.session.project.combatProfiles[0]
            if (activeCombat !== undefined && project.combatProfiles[0] !== undefined) activeCombat.hurtboxes = project.combatProfiles[0].hurtboxes
            this.session.project.secondaryMotionProfiles = project.secondaryMotionProfiles
            editor.tailBuilder.set_chains(project.secondaryMotionProfiles[0]?.chains ?? [])
          }
          this.session.render()
        }
        const before = structuredClone(ctx.project)
        restore(res.project)
        this.history().push(snapshot_command('Apply automation', before, res.project, restore))
        this.proposalSelection.delete(editor)
        editor.lastProposal = null
        this.session.log(`Applied ${res.appliedCount} item(s) (${res.skippedStaleCount} stale skipped).`)
      } catch (err) {
        this.session.log(err instanceof Error ? err.message : String(err), 'error')
      }
    })

    bind_control(this.body?.querySelector('#wb-auto-undo'), 'click', () => {
      if (this.history().undo()) this.session.log('Undid last automation commit.')
    })

    const runBatch = (retry?: BatchReview): void => {
      try {
        this.session.stop_preview()
        this.session.host.pause_clip?.()
        const ctx = buildContext()
        const clipIds = retry?.report.items.filter((item) => item.status === 'failed').map((item) => item.itemId) ??
          (recipe.selectedClipIds.length > 0 ? recipe.selectedClipIds : Array.from(ctx.clips.keys()))
        if (clipIds.length === 0) {
          this.session.log('Load an animation before previewing a batch.', 'warning', 'select-animation')
          return
        }
        const ac = this.session.begin_job('Processing animation clips')
        if (ac === null) return
        editor.pendingWorkerFallback = null
        const source = structuredClone(this.session.project)
        const clipRecipe = {
          ...recipe, stages: recipe.stages.map((stage) => ['rig-mapping', 'collider-fitting'].includes(stage.stageId)
            ? { ...stage, enabled: false } : stage)
        }
        const modelRecipe = {
          ...recipe, stages: recipe.stages.map((stage) => ['rig-mapping', 'collider-fitting'].includes(stage.stageId)
            ? stage : { ...stage, enabled: false })
        }
        const modelPreview = modelRecipe.stages.some((stage) => stage.enabled)
          ? editor.automation.preview_async(ctx, modelRecipe, ac.signal, true)
          : Promise.resolve(undefined)
        void Promise.all([modelPreview, editor.automation.batch({
          context: ctx,
          recipe: clipRecipe,
          itemClipIds: clipIds,
          signal: ac.signal,
          useWorker: true,
          onProgress: (completed, total) => {
            this.session.set_job_progress(ac, `Checked ${completed} of ${total} animations`)
          }
        })]).then(([model, { report, updatedProject }]) => {
          if (!this.session.finish_job(ac)) return
          if (model !== undefined) this.accept_proposal(editor, source, model)
          const selected = new Set(report.items.filter((item) => item.status === 'succeeded' &&
            item.stageResults.some((stage) => stage.changesProposed > 0) &&
            item.stageResults.every((stage) => stage.warnings.length === 0)).map((item) => item.itemId))
          if (retry !== undefined && JSON.stringify(retry.source) === JSON.stringify(source)) {
            const items = [...retry.report.items.filter((item) => !clipIds.includes(item.itemId)), ...report.items]
            report.items = items
            report.successCount = items.filter((item) => item.status === 'succeeded').length
            report.failureCount = items.filter((item) => item.status === 'failed').length
            for (const id of retry.selected) selected.add(id)
            updatedProject.contactTracks = [
              ...retry.project.contactTracks.filter((track) => !clipIds.includes(track.clipId)),
              ...updatedProject.contactTracks.filter((track) => clipIds.includes(track.clipId))
            ]
          }
          this.batchReviews.set(editor, { report, project: updatedProject, source, selected })
          this.session.log(`Batch preview ready. ${report.successCount} checked, ${report.failureCount} failed.`, report.failureCount > 0 ? 'warning' : 'completed')
        }).catch((err) => {
          if (!this.session.finish_job(ac)) return
          this.session.log(err instanceof Error ? err.message : String(err), 'error')
        })
      } catch (err) {
        this.session.log(err instanceof Error ? err.message : String(err), 'error')
      }
    }
    bind_control(this.body?.querySelector('#wb-auto-batch'), 'click', () => runBatch())
    const batch = this.batchReviews.get(editor)
    bind_control(this.body?.querySelector('#wb-batch-retry'), 'click', () => runBatch(batch))
    bind_control(this.body?.querySelector('#wb-batch-discard'), 'click', () => {
      this.batchReviews.delete(editor)
      this.session.render()
      this.body?.querySelector<HTMLElement>('#wb-auto-batch')?.focus()
    })
    for (const checkbox of this.body?.querySelectorAll<HTMLInputElement>('[data-batch-item]') ?? []) {
      bind_control(checkbox, 'change', () => {
        if (checkbox.checked) batch?.selected.add(checkbox.dataset.batchItem!)
        else batch?.selected.delete(checkbox.dataset.batchItem!)
        this.session.render()
      })
    }
    bind_control(this.body?.querySelector('#wb-batch-apply'), 'click', () => {
      if (batch === undefined || batch.selected.size === 0) return
      if (JSON.stringify(batch.source) !== JSON.stringify(this.session.project)) {
        this.session.log('The project changed after the batch ran. Preview the batch again.', 'warning')
        return
      }
      const before = this.session.project.contactTracks.filter((track) => batch.selected.has(track.clipId))
      const after = batch.project.contactTracks.filter((track) => batch.selected.has(track.clipId))
      const restore = (tracks: MotionProject['contactTracks']): void => {
        this.session.project.contactTracks = [
          ...this.session.project.contactTracks.filter((track) => !batch.selected.has(track.clipId)), ...tracks
        ]
        this.session.render()
      }
      restore(after)
      this.history().push(snapshot_command('Apply batch', before, after, restore))
      this.batchReviews.delete(editor)
      this.session.log(`Applied foot plants to ${batch.selected.size} animations.`)
      this.body?.querySelector<HTMLElement>('#wb-auto-undo')?.focus()
    })

    bind_control(this.body?.querySelector('#wb-preflight-val'), 'click', () => {
      try {
        const ctx = buildContext()
        const report = this.session.editor.automation.validate(ctx)
        this.session.log(report.issues.length === 0 ? 'Project checks passed.' :
          `${report.passed ? 'Review the project warnings.' : 'The project needs attention.'} ${report.issues[0].message}`,
        report.passed && report.issues.length === 0 ? 'completed' : 'warning', report.passed ? undefined : 'inspect-export')
      } catch (err) {
        this.session.log(err instanceof Error ? err.message : String(err), 'error')
      }
    })

    bind_control(this.body?.querySelector('#wb-save-project'), 'click', () => {
      void this.session.run_validated_export('m2m-project')
    })

    const loadInput = this.body?.querySelector<HTMLInputElement>('#wb-load-project-input')
    bind_control(this.body?.querySelector('#wb-load-project'), 'click', () => {
      loadInput?.click()
    })
    bind_control(loadInput, 'change', (event) => {
      const input = event.currentTarget as HTMLInputElement
      const file = input.files?.[0]
      if (file === undefined) return
      input.value = ''
      void this.open_project(file)
    })

    bind_control(this.body?.querySelector('#wb-export-player'), 'click', () => {
      void this.session.run_validated_export('standalone-player')
    })
  }
}
