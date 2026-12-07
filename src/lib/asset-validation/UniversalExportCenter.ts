import { type AnimationClip, type Skeleton, type SkinnedMesh } from 'three'
import { PortablePlayerPackager } from '../project/PortablePlayerPackager.ts'
import { ProjectArchive } from '../project/ProjectArchive.ts'
import {
  type MotionProject,
  type ReplayInputFrame,
  type RigCapabilityProfile
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { AssetValidator, type PreflightIssue, type PreflightValidationReport } from './AssetValidator.ts'

export type UniversalExportPreset = 'glb-standard' | 'fbx-standard' | 'm2m-project' | 'standalone-player'

export interface ExportArtifactBoundary {
  portableBakedAnimation: {
    included: boolean
    formats: Array<'glb' | 'fbx'>
    carries: string[]
    limitations: string[]
  }
  runtimeBehaviorData: {
    included: boolean
    requiresCompatibleRuntime: boolean
    carries: string[]
  }
}

export interface ExportChecklistItem {
  checkId: string
  label: string
  passed: boolean
  severity: 'error' | 'warning' | 'info'
  details: string
}

export interface UniversalExportInspectionReport {
  preset: UniversalExportPreset
  readyToExport: boolean
  readinessScore: number
  preflight: PreflightValidationReport
  checklist: ExportChecklistItem[]
  boundary: ExportArtifactBoundary
  summary: string
}

export interface FinalPackageIssue {
  severity: 'error' | 'warning'
  code: string
  message: string
  target?: string
}

export interface FinalPackageVerificationReport {
  passed: boolean
  preset: UniversalExportPreset
  checkedFiles: string[]
  glbValidations: Array<{ path: string, byteLength: number, khronosPassed: boolean, numErrors: number, numWarnings: number }>
  issues: FinalPackageIssue[]
  summary: string
}

export interface ValidatedExportExecutionResult {
  executed: boolean
  blocked: boolean
  preset: UniversalExportPreset
  report: UniversalExportInspectionReport
  packageVerification?: FinalPackageVerificationReport
  reason: string
  bytes?: Uint8Array
  filename?: string
  mimeType?: string
}

/**
 * Priority 10: Universal Export and Validation Center.
 * Inspects rig mappings, skin weights, animation tracks, attachment points, and
 * contact/combat definitions per export preset, clearly separating portable baked
 * visual motion from runtime behavior definitions.
 */
export class UniversalExportCenter {
  public static inspect_for_export (options: {
    preset: UniversalExportPreset
    project: MotionProject
    skinnedMeshes: SkinnedMesh[]
    skeleton: Skeleton
    registry: RigIdentityRegistry
    clips: AnimationClip[]
    profile?: RigCapabilityProfile
  }): UniversalExportInspectionReport {
    const profile = options.profile ?? options.project.rigProfiles[0]
    const combat = options.project.combatProfiles[0]
    const anchors = options.project.attachments

    const preflight = AssetValidator.run_preflight_check({
      skinnedMeshes: options.skinnedMeshes,
      skeleton: options.skeleton,
      registry: options.registry,
      clips: options.clips,
      anchors,
      contactTracks: options.project.contactTracks,
      combatProfile: combat,
      requireCustomMetadata: options.preset === 'm2m-project' || options.preset === 'standalone-player',
      hasCustomMetadata: options.project.rigs.length > 0
    })

    const checklist: ExportChecklistItem[] = []

    // 1. Bone mappings resolve
    const unresolvedLimbs = (profile?.supportLimbs ?? []).filter((l) =>
      l.orderedBoneIds.some((id) => options.registry.get_bone_by_id(id) === undefined)
    )
    checklist.push({
      checkId: 'chk_bone_mappings',
      label: 'Rig Bone Mappings Resolve',
      passed: unresolvedLimbs.length === 0 && (profile?.rootBoneId ?? '') !== '',
      severity: unresolvedLimbs.length > 0 ? 'error' : 'info',
      details: unresolvedLimbs.length === 0
        ? `All ${profile?.supportLimbs.length ?? 0} support limb(s) and root/pelvis bones resolve in active skeleton.`
        : `${unresolvedLimbs.length} support limb(s) reference missing bone IDs.`
    })

    // 2. Animation tracks exist
    const hasMissingTracksIssue = preflight.issues.some((i) => i.code === 'UNRESOLVED_TRACK_BONE')
    checklist.push({
      checkId: 'chk_anim_tracks',
      label: 'Animation Track Coverage',
      passed: options.clips.length > 0 && !hasMissingTracksIssue,
      severity: options.clips.length === 0 ? 'warning' : hasMissingTracksIssue ? 'warning' : 'info',
      details: options.clips.length === 0
        ? 'No animation clips loaded; export will contain static bind pose only.'
        : `${options.clips.length} animation clip(s) inspected; ${hasMissingTracksIssue ? 'some tracks target missing bones.' : 'all tracks resolve cleanly.'}`
    })

    // 3. Skin weights & inverseBindMatrices valid
    const skinErrors = preflight.issues.filter((i: PreflightIssue) =>
      i.code === 'INVERSE_BIND_MISMATCH' || i.code === 'SKIN_INDEX_OUT_OF_RANGE' || i.code === 'MISSING_SKIN_ATTRIBUTES'
    )
    checklist.push({
      checkId: 'chk_skin_weights',
      label: 'Skin Weights & Inverse Bind Matrices',
      passed: skinErrors.length === 0,
      severity: skinErrors.length > 0 ? 'error' : 'info',
      details: skinErrors.length === 0
        ? `Validated ${options.skinnedMeshes.length} SkinnedMesh binding(s).`
        : skinErrors.map((e) => e.message).join(' ')
    })

    // 4. Attachment points intact
    const unresolvedAnchors = preflight.issues.filter((i) => i.code === 'UNRESOLVED_SOCKET_ANCHOR')
    checklist.push({
      checkId: 'chk_attachments',
      label: 'Attachment Anchors Intact',
      passed: unresolvedAnchors.length === 0,
      severity: unresolvedAnchors.length > 0 ? 'error' : 'info',
      details: unresolvedAnchors.length === 0
        ? `${anchors.length} attachment anchor(s) bound cleanly.`
        : `${unresolvedAnchors.length} anchor(s) have broken bone bindings.`
    })

    // 5. Contact & combat data matches exported rig & clip durations
    const clipDurationIssues = preflight.issues.filter((i) =>
      i.code === 'CONTACT_TRACK_EXCEEDS_CLIP' || i.code === 'ACTION_WINDOW_EXCEEDS_CLIP'
    )
    const hurtboxMissingBones = (combat?.hurtboxes ?? []).filter(
      (h) => options.registry.get_bone_by_id(h.boneId) === undefined
    )
    const behaviorConsistent = clipDurationIssues.length === 0 && hurtboxMissingBones.length === 0
    checklist.push({
      checkId: 'chk_behavior_sync',
      label: 'Contact & Combat Metadata Sync',
      passed: behaviorConsistent,
      severity: behaviorConsistent ? 'info' : 'warning',
      details: behaviorConsistent
        ? `${options.project.contactTracks.length} contact track(s) and ${combat?.actions.length ?? 0} combat action(s) align with rig & clips.`
        : `Found ${clipDurationIssues.length} clip timing mismatch(es) and ${hurtboxMissingBones.length} unresolved hurtbox bone(s).`
    })

    // 6. Preset boundary declaration: Portable Baked Motion vs Runtime Behavior
    const isPortableOnly = options.preset === 'glb-standard' || options.preset === 'fbx-standard'
    const boundary: ExportArtifactBoundary = {
      portableBakedAnimation: {
        included: true,
        formats: options.preset === 'fbx-standard' ? ['fbx'] : ['glb'],
        carries: [
          'Skeleton hierarchy & rest transforms',
          'Skinned meshes & vertex weights',
          'Baked local bone position/quaternion animation tracks',
          'Attached socket bone nodes'
        ],
        limitations: isPortableOnly
          ? [
              'External engines (Unity/Unreal/Godot) do not automatically execute Mesh2Motion foot IK, tail physics, or combat state machines from raw GLB/FBX alone.',
              'Use "m2m-project" or "standalone-player" preset to preserve live runtime grounding and combat behavior.'
            ]
          : []
      },
      runtimeBehaviorData: {
        included: !isPortableOnly,
        requiresCompatibleRuntime: true,
        carries: isPortableOnly
          ? []
          : [
              'RigCapabilityProfile & persistent bone identity mappings',
              'Editable ContactTracks & locomotion calibration',
              'SecondaryMotionProfile (KawaiiChainSolver + wing/tail params)',
              'CombatProfile, swept traces, hurtboxes, and TestScenario',
              'Non-destructive animation layer stacks & motion-matching config'
            ]
      }
    }

    const failedErrors = checklist.filter((c) => !c.passed && c.severity === 'error').length
    const readyToExport = preflight.passed && failedErrors === 0
    const readinessScore = Math.max(0, Math.min(100, preflight.score - failedErrors * 10))

    return {
      preset: options.preset,
      readyToExport,
      readinessScore,
      preflight,
      checklist,
      boundary,
      summary: `${options.preset} inspection ${readyToExport ? 'READY' : 'BLOCKED'} (score=${readinessScore}/100, portableBaked=yes, runtimeBehavior=${boundary.runtimeBehaviorData.included ? 'yes' : 'no'}).`
    }
  }

  /**
   * Unified validated export pipeline: enforces preflight & preset requirements
   * before running the actual GLB, FBX, `.m2m.zip`, or standalone player export.
   */
  public static async execute_validated_export (options: {
    preset: UniversalExportPreset
    project: MotionProject
    skinnedMeshes: SkinnedMesh[]
    skeleton: Skeleton
    registry: RigIdentityRegistry
    clips: AnimationClip[]
    profile?: RigCapabilityProfile
    requireZeroWarnings?: boolean
    exportBakedClip?: (format: 'glb' | 'fbx') => Promise<void>
    buildAssetBlobs?: () => Promise<Map<string, Uint8Array>>
    recordedInputs?: ReplayInputFrame[]
  }): Promise<ValidatedExportExecutionResult> {
    const report = this.inspect_for_export({
      preset: options.preset,
      project: options.project,
      skinnedMeshes: options.skinnedMeshes,
      skeleton: options.skeleton,
      registry: options.registry,
      clips: options.clips,
      profile: options.profile
    })

    const hasWarningBlock = options.requireZeroWarnings === true &&
      report.checklist.some((c) => !c.passed && c.severity === 'warning')

    if (!report.readyToExport || hasWarningBlock) {
      const failedLabels = report.checklist.filter((c) => !c.passed).map((c) => c.label).join(', ')
      return {
        executed: false,
        blocked: true,
        preset: options.preset,
        report,
        reason: `Export blocked by Universal Export validation (${failedLabels || 'preflight errors'}).`
      }
    }

    const safeName = (options.project.name || 'Mesh2Motion_Project').replace(/\s+/g, '_')

    if (options.preset === 'glb-standard' || options.preset === 'fbx-standard') {
      const fmt = options.preset === 'fbx-standard' ? 'fbx' : 'glb'
      if (options.exportBakedClip === undefined) {
        return {
          executed: false,
          blocked: true,
          preset: options.preset,
          report,
          reason: `No ${fmt.toUpperCase()} exporter callback configured.`
        }
      }
      await options.exportBakedClip(fmt)
      return {
        executed: true,
        blocked: false,
        preset: options.preset,
        report,
        filename: `${safeName}.${fmt}`,
        reason: `Validated and exported ${fmt.toUpperCase()} (${report.readinessScore}/100).`
      }
    }

    const blobs = options.buildAssetBlobs !== undefined
      ? await options.buildAssetBlobs()
      : new Map<string, Uint8Array>()

    if (options.preset === 'm2m-project') {
      const bytes = await ProjectArchive.pack(options.project, blobs)
      const packageVerification = await this.verify_exported_package({
        preset: 'm2m-project',
        packageBytes: bytes
      })
      if (!packageVerification.passed) {
        return {
          executed: false,
          blocked: true,
          preset: options.preset,
          report,
          packageVerification,
          reason: `Final package verification failed: ${packageVerification.summary}`
        }
      }
      return {
        executed: true,
        blocked: false,
        preset: options.preset,
        report,
        packageVerification,
        bytes,
        filename: `${safeName}.m2m.zip`,
        mimeType: 'application/zip',
        reason: `Validated, packed, and verified .m2m.zip (${bytes.byteLength} bytes, ${packageVerification.glbValidations.length} GLB(s) verified).`
      }
    }

    const bytes = await PortablePlayerPackager.export_package(options.project, {
      recordedInputs: options.recordedInputs ?? [],
      assetBlobs: blobs
    })
    const packageVerification = await this.verify_exported_package({
      preset: 'standalone-player',
      packageBytes: bytes
    })
    if (!packageVerification.passed) {
      return {
        executed: false,
        blocked: true,
        preset: options.preset,
        report,
        packageVerification,
        reason: `Final package verification failed: ${packageVerification.summary}`
      }
    }
    return {
      executed: true,
      blocked: false,
      preset: options.preset,
      report,
      packageVerification,
      bytes,
      filename: `${safeName}_player.zip`,
      mimeType: 'application/zip',
      reason: `Validated, packaged, and verified standalone web player (${bytes.byteLength} bytes, ${packageVerification.glbValidations.length} GLB(s) verified).`
    }
  }

  /**
   * Post-packaging verification pass: inspects the actual generated ZIP archive,
   * required runtime/manifest files, cross-references inside the packaged project,
   * and GLB binary + Khronos glTF-Validator validity for every packaged GLB asset.
   */
  public static async verify_exported_package (options: {
    preset: 'm2m-project' | 'standalone-player' | 'glb-standard'
    packageBytes: Uint8Array
  }): Promise<FinalPackageVerificationReport> {
    const issues: FinalPackageIssue[] = []
    const checkedFiles: string[] = []
    const glbValidations: FinalPackageVerificationReport['glbValidations'] = []

    const verify_glb_blob = async (path: string, glbBytes: Uint8Array): Promise<void> => {
      if (glbBytes.byteLength < 12) {
        issues.push({
          severity: 'error',
          code: 'TRUNCATED_GLB',
          message: `GLB asset "${path}" is truncated (${glbBytes.byteLength} bytes).`,
          target: path
        })
        glbValidations.push({ path, byteLength: glbBytes.byteLength, khronosPassed: false, numErrors: 1, numWarnings: 0 })
        return
      }
      const view = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength)
      const magic = view.getUint32(0, true)
      const version = view.getUint32(4, true)
      const declaredLen = view.getUint32(8, true)
      if (magic !== 0x46546C67 || version !== 2 || declaredLen !== glbBytes.byteLength) {
        issues.push({
          severity: 'error',
          code: 'INVALID_GLB_HEADER',
          message: `GLB asset "${path}" has invalid header (magic=0x${magic.toString(16)}, version=${version}, declared=${declaredLen}, actual=${glbBytes.byteLength}).`,
          target: path
        })
        glbValidations.push({ path, byteLength: glbBytes.byteLength, khronosPassed: false, numErrors: 1, numWarnings: 0 })
        return
      }
      const khronos = await AssetValidator.validate_glb_bytes(glbBytes)
      glbValidations.push({
        path,
        byteLength: glbBytes.byteLength,
        khronosPassed: khronos.passed,
        numErrors: khronos.numErrors,
        numWarnings: khronos.numWarnings
      })
      if (!khronos.passed) {
        const firstErr = khronos.messages.find((m) => m.severity === 0)?.message ?? 'Khronos validation failed'
        issues.push({
          severity: 'error',
          code: 'KHRONOS_GLB_VALIDATION_FAILED',
          message: `Packaged GLB "${path}" failed Khronos glTF-Validator: ${firstErr}`,
          target: path
        })
      }
    }

    if (options.preset === 'glb-standard') {
      checkedFiles.push('export.glb')
      await verify_glb_blob('export.glb', options.packageBytes)
      const passed = !issues.some((i) => i.severity === 'error')
      return {
        passed,
        preset: options.preset,
        checkedFiles,
        glbValidations,
        issues,
        summary: passed ? 'GLB binary verified.' : issues.map((i) => i.message).join(' ')
      }
    }

    let project: MotionProject
    let assetBlobs: Map<string, Uint8Array>

    try {
      if (options.preset === 'm2m-project') {
        const unpacked = await ProjectArchive.unpack(options.packageBytes)
        project = unpacked.project
        assetBlobs = unpacked.assets
        checkedFiles.push('manifest.json')
      } else {
        const loaded = await PortablePlayerPackager.load_package(options.packageBytes)
        project = loaded.project
        assetBlobs = loaded.assets
        checkedFiles.push('runtime-config.json', 'project.m2m.json', 'index.html', 'player-runtime.js')
        if (!loaded.playerRuntimeScript || loaded.playerRuntimeScript.trim().length < 50) {
          issues.push({
            severity: 'error',
            code: 'MISSING_PLAYER_RUNTIME',
            message: 'Standalone player ZIP is missing or has an empty player-runtime.js bundle.',
            target: 'player-runtime.js'
          })
        }
        if (!loaded.indexHtml || !loaded.indexHtml.includes('player-runtime.js')) {
          issues.push({
            severity: 'error',
            code: 'INVALID_PLAYER_INDEX',
            message: 'Standalone player index.html does not reference player-runtime.js.',
            target: 'index.html'
          })
        }
      }
    } catch (err) {
      issues.push({
        severity: 'error',
        code: 'CORRUPT_EXPORT_ARCHIVE',
        message: `Failed to unpack ${options.preset} ZIP: ${err instanceof Error ? err.message : String(err)}`
      })
      return {
        passed: false,
        preset: options.preset,
        checkedFiles,
        glbValidations,
        issues,
        summary: issues[0].message
      }
    }

    // Check every declared asset exists inside the ZIP & verify GLB bytes
    for (const asset of project.assets) {
      checkedFiles.push(`assets/${asset.path}`)
      const blob = assetBlobs.get(asset.path)
      if (blob === undefined || blob.byteLength === 0) {
        issues.push({
          severity: 'error',
          code: 'MISSING_PACKAGED_ASSET',
          message: `Declared asset "${asset.path}" (${asset.assetId}) is missing or empty inside the ZIP.`,
          target: asset.path
        })
        continue
      }
      if (asset.format === 'glb' || asset.path.toLowerCase().endsWith('.glb')) {
        await verify_glb_blob(asset.path, blob)
      }
    }

    // Verify all GLBs present in assets folder even if not declared on project.assets
    for (const [path, blob] of assetBlobs.entries()) {
      if (path.toLowerCase().endsWith('.glb') && !glbValidations.some((g) => g.path === path)) {
        checkedFiles.push(`assets/${path}`)
        await verify_glb_blob(path, blob)
      }
    }

    // Verify internal cross-references inside the packaged MotionProject
    const rigIds = new Set(project.rigs.map((r) => r.rigId))
    const boneIds = new Set(project.rigs.flatMap((r) => r.bones.map((b) => b.boneId)))
    const combatIds = new Set(project.combatProfiles.map((c) => c.profileId))

    for (const asset of project.assets) {
      if (asset.rigId !== undefined && rigIds.size > 0 && !rigIds.has(asset.rigId)) {
        issues.push({
          severity: 'error',
          code: 'UNRESOLVED_ASSET_RIG_REF',
          message: `Asset "${asset.path}" references missing rigId "${asset.rigId}".`,
          target: asset.assetId
        })
      }
    }
    for (const rp of project.rigProfiles) {
      if (boneIds.size > 0) {
        for (const limb of rp.supportLimbs) {
          for (const bId of limb.orderedBoneIds) {
            if (!boneIds.has(bId)) {
              issues.push({
                severity: 'error',
                code: 'UNRESOLVED_LIMB_BONE_REF',
                message: `Support limb "${limb.label}" references missing boneId "${bId}" in packaged project.`,
                target: limb.limbId
              })
            }
          }
        }
      }
    }
    for (const att of project.attachments) {
      if (boneIds.size > 0 && !boneIds.has(att.parentBoneId)) {
        issues.push({
          severity: 'error',
          code: 'UNRESOLVED_ATTACHMENT_BONE_REF',
          message: `Attachment "${att.label}" references missing parentBoneId "${att.parentBoneId}".`,
          target: att.anchorId
        })
      }
    }
    for (const scn of project.scenarios) {
      for (const act of scn.actors) {
        if (combatIds.size > 0 && !combatIds.has(act.combatProfileId)) {
          issues.push({
            severity: 'error',
            code: 'UNRESOLVED_ACTOR_COMBAT_REF',
            message: `Scenario actor "${act.actorId}" references missing combatProfileId "${act.combatProfileId}".`,
            target: act.actorId
          })
        }
      }
    }

    const passed = !issues.some((i) => i.severity === 'error')
    return {
      passed,
      preset: options.preset,
      checkedFiles,
      glbValidations,
      issues,
      summary: passed
        ? `Verified ${checkedFiles.length} packaged file(s) and ${glbValidations.length} GLB(s) cleanly.`
        : issues.map((i) => i.message).join(' ')
    }
  }
}
