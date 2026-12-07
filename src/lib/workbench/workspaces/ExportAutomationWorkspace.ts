import { type AnimationClip, type SkinnedMesh } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { UniversalExportCenter, type UniversalExportPreset } from '../../asset-validation/UniversalExportCenter.ts'
import { WorkerExecutionError } from '../../automation/AutomationWorkerClient.ts'
import { PoseAdapter } from '../../motion-runtime/PoseBuffer.ts'
import { ProjectArchive } from '../../project/ProjectArchive.ts'
import { type ArchivedCharacter, type WorkbenchSession } from '../WorkbenchSession.ts'
import { escape_html, type WorkspaceController } from './WorkspaceController.ts'

/** Export & Auto tab: validated export, automation recipes and project files. */
export class ExportAutomationWorkspace implements WorkspaceController {
  private readonly session: WorkbenchSession
  private body: HTMLElement | null = null
  private exportPreset: UniversalExportPreset = 'standalone-player'

  constructor (session: WorkbenchSession) {
    this.session = session
  }

  public render (body: HTMLElement): void {
    this.body = body
    const workerBusy = this.session.activeWorkerAbort !== null
    const exp = this.session.lastExportInspection
    const expChecklist = (exp?.checklist ?? []).map((c) => `
      <div class="m2m-wb-list-item">
        <span>${escape_html(c.label)}</span>
        <span class="m2m-wb-badge ${c.passed ? 'ok' : c.severity === 'error' ? 'err' : 'warn'}">${c.passed ? 'PASS' : c.severity.toUpperCase()}</span>
      </div>
    `).join('')

    body.innerHTML = `
      <div class="m2m-wb-card">
        <strong>Universal Export &amp; Validation Center (#10)</strong>
        <div class="m2m-wb-row">
          <label>Preset
            <select id="wb-export-preset" class="m2m-wb-btn">
              <option value="glb-standard" ${this.exportPreset === 'glb-standard' ? 'selected' : ''}>Standard GLB (Baked)</option>
              <option value="fbx-standard" ${this.exportPreset === 'fbx-standard' ? 'selected' : ''}>Standard FBX (Baked)</option>
              <option value="m2m-project" ${this.exportPreset === 'm2m-project' ? 'selected' : ''}>Mesh2Motion Project (.m2m.zip)</option>
              <option value="standalone-player" ${this.exportPreset === 'standalone-player' ? 'selected' : ''}>Standalone Playable Package</option>
            </select>
          </label>
          <button type="button" class="m2m-wb-btn" id="wb-inspect-export">Inspect</button>
          <button type="button" class="m2m-wb-btn primary" id="wb-run-validated-export">Validated Export</button>
        </div>
        ${exp !== null ? `<div><strong>${exp.readyToExport ? 'READY' : 'BLOCKED'}</strong> (score=${exp.readinessScore}/100) | Runtime Behavior: <code>${exp.boundary.runtimeBehaviorData.included ? 'included' : 'baked-only'}</code></div>` : ''}
        ${expChecklist ? `<div class="m2m-wb-list">${expChecklist}</div>` : ''}
      </div>
      <div class="m2m-wb-card">
        <strong>Automation Recipe (A1) &amp; Validation (A4)</strong>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-auto-analyze" ${workerBusy ? 'disabled' : ''}>Analyze (Worker)</button>
          ${this.session.editor.pendingWorkerFallback === 'analyze' ? '<button type="button" class="m2m-wb-btn" id="wb-fallback-analyze">Run on Main Thread</button>' : ''}
          <button type="button" class="m2m-wb-btn" id="wb-auto-apply" ${this.session.editor.lastProposal !== null ? '' : 'disabled'}>Apply Selected</button>
          <button type="button" class="m2m-wb-btn" id="wb-auto-undo" ${this.session.editor.automation.can_undo() ? '' : 'disabled'}>Undo</button>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn" id="wb-auto-batch" ${workerBusy ? 'disabled' : ''}>Run Batch</button>
          <button type="button" class="m2m-wb-btn" id="wb-preflight-val">Preflight Validate (A4)</button>
          <button type="button" class="m2m-wb-btn" id="wb-cancel-auto-worker" ${workerBusy ? '' : 'disabled'}>Cancel</button>
        </div>
      </div>
      <div class="m2m-wb-card">
        <strong>Standalone Persistence &amp; Player</strong>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-save-project">Save .m2m.zip</button>
          <button type="button" class="m2m-wb-btn" id="wb-load-project">Load .m2m.zip</button>
          <input type="file" id="wb-load-project-input" accept=".zip,.m2m.zip" style="display:none" />
          <button type="button" class="m2m-wb-btn" id="wb-export-player">Export Playable Web Package</button>
        </div>
      </div>
      <div class="m2m-wb-log">${escape_html(this.session.lastLog)}</div>
    `
    this.bind_auto_export_actions()
  }

  private bind_auto_export_actions (): void {
    this.body?.querySelector<HTMLSelectElement>('#wb-export-preset')?.addEventListener('change', (e) => {
      this.exportPreset = (e.target as HTMLSelectElement).value as UniversalExportPreset
    })

    this.body?.querySelector('#wb-inspect-export')?.addEventListener('click', () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) {
        this.session.log('Load a rigged character first.')
        return
      }
      const skel = this.session.editor.skeleton
      this.session.lastExportInspection = UniversalExportCenter.inspect_for_export({
        preset: this.exportPreset,
        project: this.session.project,
        skinnedMeshes: meshes,
        skeleton: skel,
        registry: this.session.editor.registry,
        clips: Array.from(this.session.get_editor_clips().values()),
        profile: this.session.project.rigProfiles[0]
      })
      this.session.log(this.session.lastExportInspection.summary)
    })

    this.body?.querySelector('#wb-run-validated-export')?.addEventListener('click', () => {
      void this.session.run_validated_export(this.exportPreset)
    })

    const buildContext = () => {
      const meshes = this.session.editor.meshes
      if (meshes.length === 0) throw new Error('Load a skinned mesh first.')
      const skel = this.session.editor.skeleton
      return {
        project: this.session.project,
        skeleton: skel,
        skinnedMeshes: meshes,
        registry: this.session.editor.registry,
        restPose: PoseAdapter.capture_rest_pose(skel, this.session.editor.registry),
        clips: this.session.get_editor_clips()
      }
    }

    this.body?.querySelector('#wb-cancel-auto-worker')?.addEventListener('click', () => {
      this.session.activeWorkerAbort?.abort()
      this.session.activeWorkerAbort = null
      this.session.log('Cancelled worker automation job.')
    })

    const runAnalyzeJob = (allowMainThreadFallback: boolean): void => {
      try {
        const ctx = buildContext()
        const ac = new AbortController()
        this.session.activeWorkerAbort = ac
        this.session.editor.pendingWorkerFallback = null
        this.session.render()
        void this.session.editor.automation.preview_async(ctx, this.session.editor.activeRecipe, ac.signal, allowMainThreadFallback)
          .then((proposal) => {
            if (this.session.activeWorkerAbort !== ac) return
            this.session.activeWorkerAbort = null
            this.session.editor.pendingWorkerFallback = null
            this.session.editor.lastProposal = proposal
            this.session.log(`Worker preview ready: ${proposal.contactAnalyses.length} clip analyses, score=${proposal.preflightValidation?.score ?? 100}.`)
          })
          .catch((err) => {
            if (this.session.activeWorkerAbort !== ac) return
            this.session.activeWorkerAbort = null
            if (err instanceof WorkerExecutionError && err.reason !== 'cancelled') {
              this.session.editor.pendingWorkerFallback = 'analyze'
              this.session.log(`Worker failed (${err.message}). Click "Run on Main Thread" to execute explicitly.`)
              return
            }
            this.session.log(err instanceof Error ? err.message : String(err))
          })
      } catch (err) {
        this.session.log(err instanceof Error ? err.message : String(err))
      }
    }

    this.body?.querySelector('#wb-auto-analyze')?.addEventListener('click', () => {
      runAnalyzeJob(false)
    })
    this.body?.querySelector('#wb-fallback-analyze')?.addEventListener('click', () => {
      runAnalyzeJob(true)
    })

    this.body?.querySelector('#wb-auto-apply')?.addEventListener('click', () => {
      if (this.session.editor.lastProposal === null) return
      try {
        const ctx = buildContext()
        const res = this.session.editor.automation.apply(ctx, this.session.editor.lastProposal)
        this.session.project = res.project
        this.session.log(`Applied ${res.appliedCount} item(s) (${res.skippedStaleCount} stale skipped).`)
      } catch (err) {
        this.session.log(err instanceof Error ? err.message : String(err))
      }
    })

    this.body?.querySelector('#wb-auto-undo')?.addEventListener('click', () => {
      const prev = this.session.editor.automation.undo_last_apply()
      if (prev !== null) {
        this.session.project = prev
        this.session.log('Undid last automation commit.')
      }
    })

    this.body?.querySelector('#wb-auto-batch')?.addEventListener('click', () => {
      try {
        const ctx = buildContext()
        const clipIds = Array.from(ctx.clips.keys())
        const ac = new AbortController()
        this.session.activeWorkerAbort = ac
        this.session.render()
        void this.session.editor.automation.batch({
          context: ctx,
          recipe: this.session.editor.activeRecipe,
          itemClipIds: clipIds,
          signal: ac.signal
        }).then(({ report, updatedProject }) => {
          if (this.session.activeWorkerAbort !== ac) return
          this.session.activeWorkerAbort = null
          this.session.project = updatedProject
          this.session.log(`Batch finished: ${report.successCount} ok, ${report.failureCount} failed, score=${report.validationScore}.`)
        }).catch((err) => {
          if (this.session.activeWorkerAbort !== ac) return
          this.session.activeWorkerAbort = null
          this.session.log(err instanceof Error ? err.message : String(err))
        })
      } catch (err) {
        this.session.log(err instanceof Error ? err.message : String(err))
      }
    })

    this.body?.querySelector('#wb-preflight-val')?.addEventListener('click', () => {
      try {
        const ctx = buildContext()
        const report = this.session.editor.automation.validate(ctx)
        this.session.log(`Preflight ${report.passed ? 'PASSED' : 'FAILED'} (score=${report.score}, issues=${report.issues.length}).`)
      } catch (err) {
        this.session.log(err instanceof Error ? err.message : String(err))
      }
    })

    this.body?.querySelector('#wb-save-project')?.addEventListener('click', () => {
      void this.session.run_validated_export('m2m-project')
    })

    const loadInput = this.body?.querySelector<HTMLInputElement>('#wb-load-project-input')
    this.body?.querySelector('#wb-load-project')?.addEventListener('click', () => {
      loadInput?.click()
    })
    loadInput?.addEventListener('change', () => {
      const file = loadInput.files?.[0]
      if (file === undefined) return
      void file.arrayBuffer()
        .then((buf) => ProjectArchive.unpack(new Uint8Array(buf)))
        .then(async ({ project, assets }) => {
          const loader = new GLTFLoader()
          const characters: ArchivedCharacter[] = []
          for (const asset of project.assets) {
            const bytes = assets.get(asset.path)
            if (asset.kind !== 'character' || asset.format !== 'glb' || bytes === undefined) continue
            const gltf = await loader.parseAsync(new Uint8Array(bytes).buffer, '')
            const meshes: SkinnedMesh[] = []
            gltf.scene.traverse((object) => {
              const mesh = object as SkinnedMesh
              if (mesh.isSkinnedMesh) {
                if (asset.rigId !== undefined) mesh.userData.m2mRigId = asset.rigId
                meshes.push(mesh)
              }
            })
            if (meshes.length === 0) throw new Error(`Character asset "${asset.path}" has no skinned meshes.`)
            const clips = new Map<string, AnimationClip>()
            for (const clip of gltf.animations) {
              const metadata = project.clips.find((entry) => entry.name === clip.name &&
                (entry.assetId !== undefined
                  ? entry.assetId === asset.assetId
                  : entry.assetPath === asset.path || asset.clipIds?.includes(entry.clipId) === true) &&
                (entry.rigId === undefined || entry.rigId === asset.rigId))
              clips.set(metadata?.clipId ?? clip.name, clip)
            }
            characters.push({ root: gltf.scene, meshes, clips })
          }
          this.session.set_project(project, assets, characters)
          this.session.log(`Loaded .m2m.zip "${project.name}" (${project.secondaryMotionProfiles[0]?.chains.length ?? 0} chain(s), ${project.animationStacks?.length ?? 0} stack(s)).`)
        })
        .catch((err) => {
          this.session.log(`Load failed: ${err instanceof Error ? err.message : String(err)}`)
        })
    })

    this.body?.querySelector('#wb-export-player')?.addEventListener('click', () => {
      void this.session.run_validated_export('standalone-player')
    })
  }
}
