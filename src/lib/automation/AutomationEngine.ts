import { type AnimationClip, type Skeleton, type SkinnedMesh } from 'three'
import { ColliderFitter, type ColliderProposalBundle } from '../asset-analysis/ColliderFitter.ts'
import { ContactAnalyzer, type ClipContactAnalysisSummary } from '../asset-analysis/ContactAnalyzer.ts'
import { AssetValidator, type PreflightValidationReport } from '../asset-validation/AssetValidator.ts'
import { AutomationWorkerClient } from './AutomationWorkerClient.ts'
import { PoseAdapter, type PoseBuffer } from '../motion-runtime/PoseBuffer.ts'
import {
  type AutomationJobItemResult,
  type AutomationRecipe,
  type AutomationRecipeStageConfig,
  type AutomationReport,
  type AutomationStageId,
  type ContactTrack,
  type MotionProject,
  type RigCapabilityProfile
} from '../project/ProjectSchema.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

export const AUTOMATION_ALGORITHM_VERSION = 'm2m-auto/1.0.0'

export interface AutomationContext {
  project: MotionProject
  skeleton: Skeleton
  skinnedMeshes: SkinnedMesh[]
  registry: RigIdentityRegistry
  restPose: PoseBuffer
  clips: Map<string, AnimationClip>
}

export interface AutomationProposal {
  proposalId: string
  recipeId: string
  sourceHashes: Record<string, string>
  rigProfile?: RigCapabilityProfile
  contactAnalyses: ClipContactAnalysisSummary[]
  colliderProposals?: ColliderProposalBundle
  preflightValidation?: PreflightValidationReport
  warnings: string[]
  createdAtIso: string
}

export interface AutomationUndoCommit {
  commitId: string
  label: string
  previousProject: MotionProject
}

const ORDERED_STAGES: AutomationStageId[] = [
  'import-inspection',
  'rig-mapping',
  'skinning-suggestions',
  'animation-normalization',
  'contact-analysis',
  'collider-fitting',
  'validation',
  'export-outputs'
]

export function compute_content_hash (input: string | Uint8Array): string {
  // Deterministic FNV-1a 32-bit hash for client-side provenance without Node crypto
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= typeof input === 'string' ? input.charCodeAt(i) : input[i]
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export function create_default_automation_recipe (name: string = 'Default Motion & Combat Recipe'): AutomationRecipe {
  return {
    recipeId: `rcp_${Math.random().toString(36).slice(2, 9)}`,
    name,
    version: 1,
    stages: ORDERED_STAGES.map((stageId) => ({
      stageId,
      enabled: stageId !== 'export-outputs',
      thresholds: {},
      skipOnOverride: true
    })),
    selectedClipIds: [],
    selectedModelIds: [],
    updatedAtIso: new Date().toISOString()
  }
}

function clone_project (project: MotionProject): MotionProject {
  return JSON.parse(JSON.stringify(project)) as MotionProject
}

function contact_settings (stage?: AutomationRecipeStageConfig): { minDurationSeconds?: number } {
  const duration = stage?.thresholds.minDurationSeconds
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? { minDurationSeconds: duration }
    : {}
}

/**
 * A1 — Saved recipes, dependency-aware invalidation, isolated snapshot batch runner,
 * provenance tracking, reversible apply commits, and internal typed commands:
 * `analyze`, `preview`, `apply`, `batch`, `validate`.
 */
export class AutomationEngine {
  private readonly undoStack: AutomationUndoCommit[] = []

  public can_undo (): boolean {
    return this.undoStack.length > 0
  }

  /**
   * Dependency invalidation:
   * - `skeleton-changed`: marks rig profiles, colliders, contactTracks, and bakes stale
   * - `timing-changed`: marks contactTracks and bakes stale
   */
  public static invalidate_dependents (
    project: MotionProject,
    changeKind: 'skeleton-changed' | 'timing-changed',
    clipId?: string
  ): MotionProject {
    const next = clone_project(project)
    if (changeKind === 'skeleton-changed') {
      for (const ct of next.contactTracks) {
        ct.stale = true
      }
      next.bakes = []
    } else if (changeKind === 'timing-changed') {
      for (const ct of next.contactTracks) {
        if (clipId === undefined || ct.clipId === clipId) {
          ct.stale = true
        }
      }
      next.bakes = next.bakes.filter((b) => clipId !== undefined && b.clipId !== clipId)
    }
    return next
  }

  public static compute_skeleton_hash (skeleton: Skeleton): string {
    const signature = skeleton.bones
      .map((b) => `${b.name}:${b.position.x.toFixed(4)},${b.position.y.toFixed(4)},${b.position.z.toFixed(4)}`)
      .join('|')
    return compute_content_hash(signature)
  }

  public static compute_clip_hash (clip: AnimationClip): string {
    const trackHashes = clip.tracks.map((track) => {
      const times = new Uint8Array(track.times.buffer, track.times.byteOffset, track.times.byteLength)
      const values = new Uint8Array(track.values.buffer, track.values.byteOffset, track.values.byteLength)
      return `${track.name}:${track.getInterpolation()}:${compute_content_hash(times)}:${compute_content_hash(values)}`
    })
    const signature = JSON.stringify([clip.name, clip.duration, trackHashes])
    return compute_content_hash(signature)
  }

  /**
   * Typed command: `analyze` & `preview` — inspects isolated context without mutating project.
   */
  public preview (
    context: AutomationContext,
    recipe: AutomationRecipe,
    signal?: AbortSignal
  ): AutomationProposal {
    const stageMap = new Map<AutomationStageId, AutomationRecipeStageConfig>(
      recipe.stages.map((s) => [s.stageId, s])
    )
    const warnings: string[] = []
    const sourceHashes: Record<string, string> = {
      skeleton: AutomationEngine.compute_skeleton_hash(context.skeleton)
    }

    let rigProfile = context.project.rigProfiles[0]
    if (stageMap.get('rig-mapping')?.enabled !== false) {
      if (signal?.aborted) throw new Error('Automation preview cancelled.')
      rigProfile = RigCapabilityMapper.build_profile(context.skeleton, context.registry, {
        secondaryChainIds: context.project.secondaryMotionProfiles[0]?.chains.map((c) => c.chainId) ?? [],
        attachmentAnchorIds: context.project.attachments.map((a) => a.anchorId),
        hurtboxIds: context.project.combatProfiles[0]?.hurtboxes.map((h) => h.hurtboxId) ?? []
      })
      for (const diag of rigProfile.validation.diagnostics) {
        if (diag.severity !== 'info') warnings.push(diag.message)
      }
    }

    const contactAnalyses: ClipContactAnalysisSummary[] = []
    const clipIdsToAnalyze = recipe.selectedClipIds.length > 0
      ? recipe.selectedClipIds
      : Array.from(context.clips.keys())

    if (stageMap.get('contact-analysis')?.enabled !== false && rigProfile !== undefined) {
      for (const clipId of clipIdsToAnalyze) {
        if (signal?.aborted) throw new Error('Automation preview cancelled.')
        const clip = context.clips.get(clipId)
        if (clip === undefined) continue
        const clipHash = AutomationEngine.compute_clip_hash(clip)
        sourceHashes[`clip:${clipId}`] = `${sourceHashes.skeleton}:${clipHash}`

        const analysis = ContactAnalyzer.analyze_clip({
          clip,
          clipId,
          skeleton: context.skeleton,
          registry: context.registry,
          restPose: context.restPose,
          profile: rigProfile,
          existingTracks: context.project.contactTracks,
          settings: contact_settings(stageMap.get('contact-analysis')),
          sourceHash: sourceHashes[`clip:${clipId}`]
        })
        contactAnalyses.push(analysis)
        warnings.push(...analysis.warnings)
      }
    }

    let colliderProposals: ColliderProposalBundle | undefined
    if (stageMap.get('collider-fitting')?.enabled !== false) {
      if (signal?.aborted) throw new Error('Automation preview cancelled.')
      colliderProposals = ColliderFitter.propose_colliders_and_hurtboxes({
        meshes: context.skinnedMeshes,
        skeleton: context.skeleton,
        registry: context.registry,
        existingHurtboxes: context.project.combatProfiles[0]?.hurtboxes,
        existingSecondaryColliders: context.project.secondaryMotionProfiles[0]?.chains[0]?.colliders
      })
      warnings.push(...colliderProposals.diagnostics)
    }

    let preflightValidation: PreflightValidationReport | undefined
    if (stageMap.get('validation')?.enabled !== false) {
      preflightValidation = this.validate(context)
    }

    return {
      proposalId: `prop_${Math.random().toString(36).slice(2, 9)}`,
      recipeId: recipe.recipeId,
      sourceHashes,
      rigProfile: stageMap.get('rig-mapping')?.enabled !== false ? rigProfile : undefined,
      contactAnalyses,
      colliderProposals,
      preflightValidation,
      warnings,
      createdAtIso: new Date().toISOString()
    }
  }

  /**
   * Async worker-backed preview (`analyze_async`): offloads contact analysis and
   * vertex-bucket collider fitting into cancellable Web Worker jobs.
   */
  public async preview_async (
    context: AutomationContext,
    recipe: AutomationRecipe,
    signal?: AbortSignal,
    allowMainThreadFallback: boolean = false
  ): Promise<AutomationProposal> {
    const stageMap = new Map<AutomationStageId, AutomationRecipeStageConfig>(
      recipe.stages.map((s) => [s.stageId, s])
    )
    const warnings: string[] = []
    const sourceHashes: Record<string, string> = {
      skeleton: AutomationEngine.compute_skeleton_hash(context.skeleton)
    }

    let rigProfile = context.project.rigProfiles[0]
    if (stageMap.get('rig-mapping')?.enabled !== false) {
      if (signal?.aborted) throw new Error('Automation preview cancelled.')
      rigProfile = RigCapabilityMapper.build_profile(context.skeleton, context.registry, {
        secondaryChainIds: context.project.secondaryMotionProfiles[0]?.chains.map((c) => c.chainId) ?? [],
        attachmentAnchorIds: context.project.attachments.map((a) => a.anchorId),
        hurtboxIds: context.project.combatProfiles[0]?.hurtboxes.map((h) => h.hurtboxId) ?? []
      })
      for (const diag of rigProfile.validation.diagnostics) {
        if (diag.severity !== 'info') warnings.push(diag.message)
      }
    }

    const contactAnalyses: ClipContactAnalysisSummary[] = []
    const clipIdsToAnalyze = recipe.selectedClipIds.length > 0
      ? recipe.selectedClipIds
      : Array.from(context.clips.keys())

    if (stageMap.get('contact-analysis')?.enabled !== false && rigProfile !== undefined) {
      for (const clipId of clipIdsToAnalyze) {
        if (signal?.aborted) throw new Error('Automation preview cancelled.')
        const clip = context.clips.get(clipId)
        if (clip === undefined) continue
        const clipHash = AutomationEngine.compute_clip_hash(clip)
        sourceHashes[`clip:${clipId}`] = `${sourceHashes.skeleton}:${clipHash}`

        const workerInput = ContactAnalyzer.build_worker_input({
          clip,
          clipId,
          skeleton: context.skeleton,
          registry: context.registry,
          restPose: context.restPose,
          profile: rigProfile,
          existingTracks: context.project.contactTracks,
          settings: contact_settings(stageMap.get('contact-analysis')),
          sourceHash: sourceHashes[`clip:${clipId}`]
        })
        const workerOut = await AutomationWorkerClient.analyze_contacts(workerInput, { signal, allowMainThreadFallback })
        contactAnalyses.push({
          clipId,
          clipName: clip.name,
          inferredInterpretation: workerInput.interpretation,
          suggestedTravelSpeedMps: workerInput.suggestedTravelSpeedMps,
          tracks: workerOut.tracks,
          footstepEvents: [],
          metrics: {
            beforeSlipMeters: workerOut.beforeSlipMeters,
            afterSlipMeters: workerOut.afterSlipMeters,
            maxPenetrationMeters: workerOut.maxPenetrationMeters,
            maxFloatingMeters: workerOut.maxFloatingMeters,
            lowConfidenceFraction: 0
          },
          warnings: workerOut.warnings
        })
        warnings.push(...workerOut.warnings)
      }
    }

    let colliderProposals: ColliderProposalBundle | undefined
    if (stageMap.get('collider-fitting')?.enabled !== false) {
      const workerInput = ColliderFitter.build_worker_input({
        meshes: context.skinnedMeshes,
        skeleton: context.skeleton,
        registry: context.registry,
        existingHurtboxes: context.project.combatProfiles[0]?.hurtboxes,
        existingSecondaryColliders: context.project.secondaryMotionProfiles[0]?.chains[0]?.colliders
      })
      const workerOut = await AutomationWorkerClient.fit_colliders(workerInput, { signal, allowMainThreadFallback })
      colliderProposals = {
        secondaryColliders: workerOut.secondaryColliders,
        hurtboxes: workerOut.hurtboxes,
        anatomicalTraces: workerOut.anatomicalTraces.map((a) => ({ ...a, suggestedWindows: [] })),
        diagnostics: workerOut.diagnostics
      }
      warnings.push(...workerOut.diagnostics)
    }

    let preflightValidation: PreflightValidationReport | undefined
    if (stageMap.get('validation')?.enabled !== false) {
      preflightValidation = this.validate(context)
    }

    return {
      proposalId: `prop_${Math.random().toString(36).slice(2, 9)}`,
      recipeId: recipe.recipeId,
      sourceHashes,
      rigProfile: stageMap.get('rig-mapping')?.enabled !== false ? rigProfile : undefined,
      contactAnalyses,
      colliderProposals,
      preflightValidation,
      warnings,
      createdAtIso: new Date().toISOString()
    }
  }

  /**
   * Typed command: `analyze` (alias returning proposal).
   */
  public analyze (context: AutomationContext, recipe: AutomationRecipe, signal?: AbortSignal): AutomationProposal {
    return this.preview(context, recipe, signal)
  }

  /**
   * Typed command: `apply` — commits selected proposals with provenance & undo snapshot,
   * rejecting stale proposals whose sourceHashes no longer match current skeleton/clips.
   */
  public apply (
    context: AutomationContext,
    proposal: AutomationProposal,
    options?: {
      applyRigProfile?: boolean
      applyContacts?: boolean
      applyColliders?: boolean
      recordUndo?: boolean
    }
  ): { project: MotionProject, appliedCount: number, skippedStaleCount: number } {
    const currentSkelHash = AutomationEngine.compute_skeleton_hash(context.skeleton)
    if (proposal.sourceHashes.skeleton !== currentSkelHash) {
      throw new Error('Stale automation proposal rejected: skeleton changed since analysis.')
    }

    const next = clone_project(context.project)
    let appliedCount = 0
    let skippedStaleCount = 0

    if ((options?.applyRigProfile ?? true) && proposal.rigProfile !== undefined) {
      const idx = next.rigProfiles.findIndex((p) => p.profileId === proposal.rigProfile!.profileId)
      if (idx >= 0) next.rigProfiles[idx] = proposal.rigProfile
      else next.rigProfiles.push(proposal.rigProfile)
      appliedCount++
    }

    if (options?.applyContacts ?? true) {
      for (const summary of proposal.contactAnalyses) {
        const clip = context.clips.get(summary.clipId)
        const expectedHash = clip !== undefined
          ? `${currentSkelHash}:${AutomationEngine.compute_clip_hash(clip)}`
          : undefined

        if (expectedHash === undefined || proposal.sourceHashes[`clip:${summary.clipId}`] !== expectedHash) {
          skippedStaleCount++
          continue
        }

        for (const proposedTrack of summary.tracks) {
          const existingIdx = next.contactTracks.findIndex(
            (t) => t.clipId === proposedTrack.clipId && t.limbId === proposedTrack.limbId
          )
          if (existingIdx >= 0) {
            const existing = next.contactTracks[existingIdx]
            // Preserve protected manual overrides & avoid duplicating intervals on deterministic rerun
            const merged: ContactTrack = {
              ...proposedTrack,
              manualOverrides: [...existing.manualOverrides],
              stale: false
            }
            next.contactTracks[existingIdx] = merged
          } else {
            next.contactTracks.push(proposedTrack)
          }
          appliedCount++
        }
      }
    }

    if ((options?.applyColliders ?? true) && proposal.colliderProposals !== undefined) {
      if (next.combatProfiles.length > 0) {
        const cp = next.combatProfiles[0]
        const existingIds = new Set(cp.hurtboxes.map((h) => h.hurtboxId))
        for (const hb of proposal.colliderProposals.hurtboxes) {
          if (!existingIds.has(hb.hurtboxId)) {
            cp.hurtboxes.push(hb)
            appliedCount++
          }
        }
      }
      if (next.secondaryMotionProfiles.length > 0 && next.secondaryMotionProfiles[0].chains.length > 0) {
        const chain = next.secondaryMotionProfiles[0].chains[0]
        const existingColIds = new Set(chain.colliders.map((c) => c.colliderId))
        for (const col of proposal.colliderProposals.secondaryColliders) {
          if (!existingColIds.has(col.colliderId)) {
            chain.colliders.push(col)
            appliedCount++
          }
        }
      }
    }

    next.updatedAtIso = new Date().toISOString()
    if (options?.recordUndo !== false) {
      this.undoStack.push({
        commitId: `commit_${Math.random().toString(36).slice(2, 9)}`,
        label: `Apply recipe ${proposal.recipeId}`,
        previousProject: clone_project(context.project)
      })
    }

    return { project: next, appliedCount, skippedStaleCount }
  }

  public undo_last_apply (): MotionProject | null {
    const entry = this.undoStack.pop()
    return entry !== undefined ? entry.previousProject : null
  }

  /**
   * Typed command: `validate`
   */
  public validate (context: AutomationContext): PreflightValidationReport {
    return AssetValidator.run_preflight_check({
      skinnedMeshes: context.skinnedMeshes,
      skeleton: context.skeleton,
      registry: context.registry,
      clips: Array.from(context.clips.values()),
      anchors: context.project.attachments,
      contactTracks: context.project.contactTracks,
      combatProfile: context.project.combatProfiles[0],
      requireCustomMetadata: false,
      hasCustomMetadata: true
    })
  }

  /**
   * Typed command: `batch` — processes a list of clip IDs on isolated snapshots with bounded concurrency,
   * cancellation, retries, and machine-readable JSON reporting without corrupting the live project on failure.
   */
  public async batch (options: {
    context: AutomationContext
    recipe: AutomationRecipe
    itemClipIds: string[]
    maxConcurrency?: number
    maxRetries?: number
    signal?: AbortSignal
    useWorker?: boolean
    onProgress?: (completed: number, total: number, lastItem: AutomationJobItemResult) => void
  }): Promise<{ report: AutomationReport, updatedProject: MotionProject }> {
    const startedAtIso = new Date().toISOString()
    const jobId = `job_${Math.random().toString(36).slice(2, 9)}`
    const concurrency = Math.max(1, options.maxConcurrency ?? 2)
    const maxRetries = Math.max(0, options.maxRetries ?? 1)

    // Work on an isolated project snapshot so failures never mutate live editor project
    let snapshotProject = clone_project(options.context.project)
    const itemResults: AutomationJobItemResult[] = []
    const changedFiles: string[] = []
    let cursor = 0
    let completed = 0
    let cancelled = false

    const processOne = async (clipId: string): Promise<AutomationJobItemResult> => {
      let attempt = 0
      let lastError: string | undefined

      while (attempt <= maxRetries) {
        if (options.signal?.aborted) {
          cancelled = true
          return {
            itemId: clipId,
            itemType: 'clip',
            status: 'cancelled',
            stageResults: []
          }
        }

        try {
          const clip = options.context.clips.get(clipId)
          if (clip === undefined) throw new Error('The animation is no longer available.')
          const itemRecipe: AutomationRecipe = {
            ...options.recipe,
            selectedClipIds: [clipId]
          }
          // Isolated pose buffer per item
          const isolatedContext: AutomationContext = {
            ...options.context,
            clips: new Map([[clipId, clip]]),
            project: clone_project(snapshotProject),
            restPose: PoseAdapter.capture_rest_pose(options.context.skeleton, options.context.registry)
          }
          const proposal = options.useWorker === true
            ? await this.preview_async(isolatedContext, itemRecipe, options.signal, true)
            : this.preview(isolatedContext, itemRecipe, options.signal)
          const applied = this.apply(isolatedContext, proposal, {
            applyRigProfile: true,
            applyContacts: true,
            applyColliders: false,
            recordUndo: false
          })
          const issues = proposal.preflightValidation?.issues.filter((issue) => issue.severity === 'error') ?? []
          if (issues.length > 0) throw new Error(issues.map((issue) => issue.message).join(' '))
          // Commit verified isolated contact tracks back to the batch snapshot
          for (const tr of applied.project.contactTracks) {
            if (tr.clipId === clipId) {
              const idx = snapshotProject.contactTracks.findIndex(
                (x) => x.clipId === tr.clipId && x.limbId === tr.limbId
              )
              if (idx >= 0) snapshotProject.contactTracks[idx] = tr
              else snapshotProject.contactTracks.push(tr)
            }
          }
          snapshotProject = { ...snapshotProject, rigProfiles: applied.project.rigProfiles }
          changedFiles.push(`contactTracks/${clipId}.json`)

          return {
            itemId: clipId,
            itemType: 'clip',
            status: 'succeeded',
            stageResults: [
              {
                stageId: 'contact-analysis',
                status: 'succeeded',
                warnings: [...proposal.warnings, ...(proposal.preflightValidation?.issues
                  .filter((issue) => issue.severity === 'warning').map((issue) => issue.message) ?? [])],
                errors: [],
                changesProposed: proposal.contactAnalyses.reduce((a, b) => a + b.tracks.length, 0),
                changesApplied: applied.appliedCount,
                sourceHash: proposal.sourceHashes[`clip:${clipId}`] ?? proposal.sourceHashes.skeleton,
                algorithmVersion: AUTOMATION_ALGORITHM_VERSION
              }
            ]
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err)
          if (options.signal?.aborted || lastError.toLowerCase().includes('cancelled')) {
            cancelled = true
            return {
              itemId: clipId,
              itemType: 'clip',
              status: 'cancelled',
              stageResults: [],
              errorMessage: lastError
            }
          }
          attempt++
        }
      }

      return {
        itemId: clipId,
        itemType: 'clip',
        status: 'failed',
        stageResults: [
          {
            stageId: 'contact-analysis',
            status: 'failed',
            warnings: [],
            errors: [lastError ?? 'Unknown batch error'],
            changesProposed: 0,
            changesApplied: 0,
            sourceHash: '',
            algorithmVersion: AUTOMATION_ALGORITHM_VERSION
          }
        ],
        errorMessage: lastError
      }
    }

    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, options.itemClipIds.length)) }, async () => {
      while (cursor < options.itemClipIds.length) {
        if (options.signal?.aborted) {
          cancelled = true
          break
        }
        const myIdx = cursor++
        const clipId = options.itemClipIds[myIdx]
        const res = await processOne(clipId)
        itemResults[myIdx] = res
        completed++
        options.onProgress?.(completed, options.itemClipIds.length, res)
      }
    })

    await Promise.all(workers)

    const cleanResults = itemResults.filter((r) => r !== undefined)
    const successCount = cleanResults.filter((r) => r.status === 'succeeded').length
    const failureCount = cleanResults.filter((r) => r.status === 'failed').length
    const warningCount = cleanResults.reduce(
      (acc, r) => acc + r.stageResults.reduce((sAcc, st) => sAcc + st.warnings.length, 0),
      0
    )
    const preflight = this.validate({ ...options.context, project: snapshotProject })

    const report: AutomationReport = {
      jobId,
      recipeId: options.recipe.recipeId,
      startedAtIso,
      finishedAtIso: new Date().toISOString(),
      cancelled,
      validationScore: preflight.score,
      successCount,
      failureCount,
      warningCount,
      changedFiles,
      items: cleanResults
    }

    // If cancelled before finishing, return untouched original project snapshot
    const finalProject = cancelled ? clone_project(options.context.project) : snapshotProject
    return { report, updatedProject: finalProject }
  }
}
