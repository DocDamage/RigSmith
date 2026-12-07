import { type AnimationClip, type Skeleton, type SkinnedMesh } from 'three'
import {
  type AttachmentAnchor,
  type CombatProfile,
  type ContactTrack
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

export interface PreflightIssue {
  severity: 'error' | 'warning' | 'info'
  code: string
  message: string
  target?: string
}

export interface PreflightValidationReport {
  passed: boolean
  score: number
  issues: PreflightIssue[]
  stats: {
    meshCount: number
    boneCount: number
    clipCount: number
    anchorCount: number
    contactTrackCount: number
  }
}

export interface KhronosValidationResult {
  passed: boolean
  numErrors: number
  numWarnings: number
  numInfos: number
  messages: Array<{ code: string, severity: number, message: string, pointer?: string }>
}

/**
 * A4 — Preflight asset/rig/animation/combat validation and Khronos glTF-Validator adapter.
 * Note: Khronos glTF-Validator applies strictly to GLB/glTF artifacts; FBX exports use
 * structural preflight and reimport verification checks.
 */
export class AssetValidator {
  public static run_preflight_check (options: {
    skinnedMeshes: SkinnedMesh[]
    skeleton: Skeleton
    registry: RigIdentityRegistry
    clips: AnimationClip[]
    anchors?: AttachmentAnchor[]
    contactTracks?: ContactTrack[]
    combatProfile?: CombatProfile
    requireCustomMetadata?: boolean
    hasCustomMetadata?: boolean
  }): PreflightValidationReport {
    const issues: PreflightIssue[] = []
    const bones = options.skeleton.bones

    // 1. Duplicate or missing bone names + NaN bone transforms
    const seenBoneNames = new Map<string, number>()
    for (const bone of bones) {
      if (bone.name.trim() === '') {
        issues.push({ severity: 'error', code: 'EMPTY_BONE_NAME', message: 'Skeleton contains an unnamed bone.' })
      } else {
        seenBoneNames.set(bone.name, (seenBoneNames.get(bone.name) ?? 0) + 1)
      }

      const vals = [
        bone.position.x, bone.position.y, bone.position.z,
        bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w,
        bone.scale.x, bone.scale.y, bone.scale.z
      ]
      if (vals.some((v) => !Number.isFinite(v))) {
        issues.push({
          severity: 'error',
          code: 'NAN_BONE_TRANSFORM',
          message: `Bone "${bone.name}" has NaN or infinite transform values.`,
          target: bone.name
        })
      }
    }

    for (const [name, count] of seenBoneNames.entries()) {
      if (count > 1) {
        issues.push({
          severity: 'error',
          code: 'DUPLICATE_BONE_NAME',
          message: `Duplicate bone name "${name}" (${count} occurrences) will break track binding.`,
          target: name
        })
      }
    }

    // 2. Per-mesh skin index & inverse-bind compatibility
    for (const mesh of options.skinnedMeshes) {
      const skel = mesh.skeleton
      if (skel === undefined) {
        issues.push({
          severity: 'error',
          code: 'MISSING_MESH_SKELETON',
          message: `SkinnedMesh "${mesh.name}" has no bound skeleton.`,
          target: mesh.name
        })
        continue
      }
      if (skel.boneInverses.length !== skel.bones.length) {
        issues.push({
          severity: 'error',
          code: 'INVERSE_BIND_MISMATCH',
          message: `SkinnedMesh "${mesh.name}" has ${skel.bones.length} bones but ${skel.boneInverses.length} inverseBindMatrices.`,
          target: mesh.name
        })
      }

      const skinIndex = mesh.geometry.getAttribute('skinIndex')
      const skinWeight = mesh.geometry.getAttribute('skinWeight')
      if (skinIndex === undefined || skinWeight === undefined) {
        issues.push({
          severity: 'error',
          code: 'MISSING_SKIN_ATTRIBUTES',
          message: `SkinnedMesh "${mesh.name}" is missing skinIndex or skinWeight geometry attributes.`,
          target: mesh.name
        })
      } else {
        const maxJoint = skel.bones.length - 1
        let outOfRange = 0
        let invalidSum = 0
        for (let v = 0; v < skinIndex.count; v++) {
          let wSum = 0
          for (let k = 0; k < 4; k++) {
            const idx = Math.round(skinIndex.getComponent(v, k))
            const w = skinWeight.getComponent(v, k)
            if (!Number.isFinite(w) || w < 0) {
              invalidSum++
            }
            if (w > 1e-5 && (idx < 0 || idx > maxJoint)) {
              outOfRange++
            }
            wSum += w
          }
          if (Math.abs(wSum - 1) > 0.05) {
            invalidSum++
          }
        }
        if (outOfRange > 0) {
          issues.push({
            severity: 'error',
            code: 'SKIN_INDEX_OUT_OF_RANGE',
            message: `SkinnedMesh "${mesh.name}" has ${outOfRange} skinIndex entries out of range [0..${maxJoint}].`,
            target: mesh.name
          })
        }
        if (invalidSum > 0) {
          issues.push({
            severity: 'warning',
            code: 'UNNORMALIZED_SKIN_WEIGHTS',
            message: `SkinnedMesh "${mesh.name}" has ${invalidSum} vertices with unnormalized or invalid weights.`,
            target: mesh.name
          })
        }
      }
    }

    // 3. Animation clips: track targets, duplicate tracks, strictly increasing times, NaN values, end times
    const boneNameSet = new Set(bones.map((b) => b.name))
    for (const clip of options.clips) {
      if (!Number.isFinite(clip.duration) || clip.duration <= 0) {
        issues.push({
          severity: 'error',
          code: 'INVALID_CLIP_DURATION',
          message: `Clip "${clip.name}" has invalid duration (${clip.duration}).`,
          target: clip.name
        })
      }

      const seenTracks = new Set<string>()
      for (const track of clip.tracks) {
        if (seenTracks.has(track.name)) {
          issues.push({
            severity: 'error',
            code: 'DUPLICATE_TRACK_TARGET',
            message: `Clip "${clip.name}" contains duplicate track "${track.name}".`,
            target: track.name
          })
        }
        seenTracks.add(track.name)

        const dot = track.name.lastIndexOf('.')
        const rawNode = dot !== -1 ? track.name.slice(0, dot) : track.name
        const nodeName = rawNode.includes('/') ? rawNode.slice(rawNode.lastIndexOf('/') + 1) : rawNode
        if (!boneNameSet.has(nodeName)) {
          issues.push({
            severity: 'warning',
            code: 'UNRESOLVED_TRACK_BONE',
            message: `Clip "${clip.name}" targets missing bone "${nodeName}".`,
            target: track.name
          })
        }

        for (let i = 1; i < track.times.length; i++) {
          if (track.times[i] <= track.times[i - 1]) {
            issues.push({
              severity: 'error',
              code: 'NON_INCREASING_KEY_TIMES',
              message: `Track "${track.name}" in "${clip.name}" has non-increasing keyframe times at index ${i}.`,
              target: track.name
            })
            break
          }
        }

        for (let i = 0; i < track.values.length; i++) {
          if (!Number.isFinite(track.values[i])) {
            issues.push({
              severity: 'error',
              code: 'NAN_KEYFRAME_VALUE',
              message: `Track "${track.name}" in "${clip.name}" contains NaN/Infinite value.`,
              target: track.name
            })
            break
          }
        }

        if (track.times.length > 0 && track.times[track.times.length - 1] > clip.duration + 1e-4) {
          issues.push({
            severity: 'warning',
            code: 'TRACK_EXCEEDS_CLIP_DURATION',
            message: `Track "${track.name}" ends after clip duration (${clip.duration.toFixed(3)}s).`,
            target: track.name
          })
        }
      }
    }

    // 4. Unresolved sockets / attachment anchors
    for (const anchor of options.anchors ?? []) {
      const resolved = options.registry.get_bone_by_id(anchor.parentBoneId) ??
        bones.find((b) => b.name === anchor.exportBoneName)
      if (resolved === undefined) {
        issues.push({
          severity: 'error',
          code: 'UNRESOLVED_SOCKET_ANCHOR',
          message: `Attachment anchor "${anchor.label}" references missing parent bone "${anchor.parentBoneId}".`,
          target: anchor.anchorId
        })
      }
    }

    // 5. Contact tracks & combat windows against clip durations (dropped events)
    const clipDurByName = new Map(options.clips.map((c) => [c.name, c.duration]))
    for (const ct of options.contactTracks ?? []) {
      const dur = clipDurByName.get(ct.clipId)
      if (dur !== undefined) {
        for (const iv of ct.intervals) {
          if (iv.startTime > dur + 1e-4) {
            issues.push({
              severity: 'warning',
              code: 'DROPPED_CONTACT_EVENT',
              message: `Contact interval ${iv.intervalId} starts past clip duration (${dur.toFixed(3)}s).`,
              target: iv.intervalId
            })
          }
        }
      }
    }

    if (options.combatProfile !== undefined) {
      for (const act of options.combatProfile.actions) {
        for (const w of act.activeTraceWindows) {
          if (w.endTime > act.totalDuration + 1e-4) {
            issues.push({
              severity: 'warning',
              code: 'DROPPED_ATTACK_WINDOW',
              message: `Attack window "${w.windowId}" in action "${act.label}" exceeds action duration.`,
              target: w.windowId
            })
          }
        }
      }
    }

    if (options.requireCustomMetadata && !options.hasCustomMetadata) {
      issues.push({
        severity: 'error',
        code: 'MISSING_RUNTIME_METADATA',
        message: 'Required Mesh2Motion runtime metadata is missing from export payload.'
      })
    }

    const errors = issues.filter((i) => i.severity === 'error').length
    const warnings = issues.filter((i) => i.severity === 'warning').length
    const score = Math.max(0, 100 - errors * 25 - warnings * 5)

    return {
      passed: errors === 0,
      score,
      issues,
      stats: {
        meshCount: options.skinnedMeshes.length,
        boneCount: bones.length,
        clipCount: options.clips.length,
        anchorCount: options.anchors?.length ?? 0,
        contactTrackCount: options.contactTracks?.length ?? 0
      }
    }
  }

  public static async validate_glb_bytes (glbBytes: Uint8Array | ArrayBuffer): Promise<KhronosValidationResult> {
    const validatorMod = await import('gltf-validator')
    const validateBytesFn =
      validatorMod.validateBytes ??
      (validatorMod.default as { validateBytes?: typeof validatorMod.validateBytes } | undefined)?.validateBytes

    if (typeof validateBytesFn !== 'function') {
      throw new Error('gltf-validator validateBytes function is unavailable.')
    }

    const bytes = glbBytes instanceof Uint8Array ? glbBytes : new Uint8Array(glbBytes)
    const report = await validateBytesFn(bytes) as {
      issues: {
        numErrors: number
        numWarnings: number
        numInfos: number
        messages: Array<{ code: string, severity: number, message: string, pointer?: string }>
      }
    }

    return {
      passed: report.issues.numErrors === 0,
      numErrors: report.issues.numErrors,
      numWarnings: report.issues.numWarnings,
      numInfos: report.issues.numInfos,
      messages: report.issues.messages
    }
  }

  /**
   * FBX validation uses structural export/reimport checks rather than Khronos glTF-Validator.
   */
  public static validate_fbx_structure (options: {
    skinnedMeshes: SkinnedMesh[]
    skeleton: Skeleton
    registry: RigIdentityRegistry
    clips: AnimationClip[]
  }): PreflightValidationReport {
    return this.run_preflight_check({
      skinnedMeshes: options.skinnedMeshes,
      skeleton: options.skeleton,
      registry: options.registry,
      clips: options.clips
    })
  }
}
