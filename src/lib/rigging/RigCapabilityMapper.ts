import { type Bone, type Skeleton, type SkinnedMesh, Vector3 } from 'three'
import {
  type CapabilityDiagnostic,
  type CapabilityValidationReport,
  type LimbSolverType,
  type RigCapabilityProfile,
  type SupportLimb
} from '../project/ProjectSchema.ts'
import { type AnatomyAnalysisReport, CharacterAnatomyAnalyzer } from './CharacterAnatomyAnalyzer.ts'
import { RigIdentityRegistry } from './RigIdentityRegistry.ts'

function find_bone_matching (bones: Bone[], patterns: RegExp[]): Bone | undefined {
  for (const pattern of patterns) {
    const match = bones.find((b) => pattern.test(b.name))
    if (match !== undefined) {
      return match
    }
  }
  return undefined
}

function build_limb_from_root (
  limbId: string,
  label: string,
  thigh: Bone,
  bones: Bone[],
  registry: RigIdentityRegistry,
  exportAlias: string,
  solverType: LimbSolverType = 'two-bone-analytic'
): SupportLimb {
  const orderedBones: Bone[] = [thigh]
  let curr: Bone | undefined = thigh
  for (let depth = 0; depth < 3; depth++) {
    const childBone: Bone | undefined = curr.children.find((c): c is Bone => bones.includes(c as Bone))
    if (childBone === undefined) {
      break
    }
    orderedBones.push(childBone)
    curr = childBone
  }

  const orderedBoneIds = orderedBones.map((b) => registry.get_bone_id(b) ?? b.name)
  // Compute rest reach distance from hip/thigh to ankle/foot
  let totalReach = 0
  for (let i = 0; i < orderedBones.length - 1; i++) {
    const p0 = orderedBones[i].getWorldPosition(new Vector3())
    const p1 = orderedBones[i + 1].getWorldPosition(new Vector3())
    totalReach += p0.distanceTo(p1)
  }

  return {
    limbId,
    label,
    orderedBoneIds,
    solverType: orderedBoneIds.length >= 4 && solverType === 'two-bone-analytic' ? 'digitigrade' : solverType,
    poleDirection: [0, 0, 1],
    jointLimits: [],
    soleOffset: [0, -0.05, 0],
    heelOffset: [0, -0.05, -0.06],
    toeOffset: [0, -0.05, 0.1],
    maxReachMeters: Math.max(0.25, totalReach * 0.995),
    maxSlopeDegrees: 45,
    exportAlias
  }
}

/**
 * Inspects a skeleton + RigIdentityRegistry and creates/validates a RigCapabilityProfile.
 * Reports exact supported capabilities and missing mappings rather than assuming all rigs fit a human mannequin.
 */
export class RigCapabilityMapper {
  public static analyze_anatomy (
    skeleton: Skeleton,
    registry: RigIdentityRegistry,
    skinnedMeshes: SkinnedMesh[] = []
  ): AnatomyAnalysisReport {
    return CharacterAnatomyAnalyzer.analyze(skeleton, registry, skinnedMeshes)
  }

  public static build_profile (
    skeleton: Skeleton,
    registry: RigIdentityRegistry,
    options?: {
      secondaryChainIds?: string[]
      attachmentAnchorIds?: string[]
      hurtboxIds?: string[]
      skinnedMeshes?: SkinnedMesh[]
    }
  ): RigCapabilityProfile {
    const bones = skeleton.bones
    bones.forEach((b) => { b.updateMatrixWorld(true) })

    const rootBone = find_bone_matching(bones, [/^root$/i, /armature/i]) ?? bones[0]
    const pelvisBone = find_bone_matching(bones, [/pelvis/i, /hips?/i, /root/i]) ?? rootBone

    const supportLimbs: SupportLimb[] = []

    const leftLeg = find_bone_matching(bones, [
      /^(left[_-]?upleg|upleg[_-]?l|thigh[_.-]?l|l[_-]?thigh|leg[_-]?l|back[_-]?leg[_-]?l|hind[_-]?leg[_-]?l)/i,
      /mixamorig:LeftUpLeg/i,
      /thigh.*l/i
    ])
    const rightLeg = find_bone_matching(bones, [
      /^(right[_-]?upleg|upleg[_-]?r|thigh[_.-]?r|r[_-]?thigh|leg[_-]?r|back[_-]?leg[_-]?r|hind[_-]?leg[_-]?r)/i,
      /mixamorig:RightUpLeg/i,
      /thigh.*r/i
    ])
    const frontLeftLeg = find_bone_matching(bones, [
      /^(front[_-]?leg[_-]?l|foreleg[_-]?l|front[_-]?left[_-]?leg)/i
    ])
    const frontRightLeg = find_bone_matching(bones, [
      /^(front[_-]?leg[_-]?r|foreleg[_-]?r|front[_-]?right[_-]?leg)/i
    ])

    if (leftLeg !== undefined) {
      supportLimbs.push(build_limb_from_root('limb_left_leg', 'Left Leg', leftLeg, bones, registry, 'contact_l'))
    }
    if (rightLeg !== undefined) {
      supportLimbs.push(build_limb_from_root('limb_right_leg', 'Right Leg', rightLeg, bones, registry, 'contact_r'))
    }
    if (frontLeftLeg !== undefined) {
      supportLimbs.push(build_limb_from_root('limb_front_left_leg', 'Front Left Leg', frontLeftLeg, bones, registry, 'contact_fl'))
    }
    if (frontRightLeg !== undefined) {
      supportLimbs.push(build_limb_from_root('limb_front_right_leg', 'Front Right Leg', frontRightLeg, bones, registry, 'contact_fr'))
    }

    // Fallback to Universal Rig Intelligence (topology + symmetry + position) when names are non-standard
    let resolvedRootId = rootBone !== undefined ? (registry.get_bone_id(rootBone) ?? rootBone.name) : ''
    let resolvedPelvisId = pelvisBone !== undefined ? (registry.get_bone_id(pelvisBone) ?? pelvisBone.name) : ''
    let finalLimbs = supportLimbs
    if (finalLimbs.length === 0) {
      const anatomy = CharacterAnatomyAnalyzer.analyze(skeleton, registry, options?.skinnedMeshes ?? [])
      finalLimbs = anatomy.proposedProfile.supportLimbs
      if (anatomy.pelvisBoneId !== '') resolvedPelvisId = anatomy.pelvisBoneId
      if (anatomy.rootBoneId !== '') resolvedRootId = anatomy.rootBoneId
    }

    const profile: RigCapabilityProfile = {
      profileId: `prof_${registry.get_rig_id()}`,
      rigId: registry.get_rig_id(),
      rootBoneId: resolvedRootId,
      pelvisBoneId: resolvedPelvisId,
      supportLimbs: finalLimbs,
      secondaryChainIds: options?.secondaryChainIds ?? [],
      attachmentAnchorIds: options?.attachmentAnchorIds ?? [],
      hurtboxIds: options?.hurtboxIds ?? [],
      actionMappings: {},
      validation: { valid: true, supportedCapabilities: [], missingRequirements: [], diagnostics: [] }
    }

    profile.validation = this.validate_profile(profile, registry)
    return profile
  }

  public static validate_profile (
    profile: RigCapabilityProfile,
    registry: RigIdentityRegistry
  ): CapabilityValidationReport {
    const diagnostics: CapabilityDiagnostic[] = []
    const missingRequirements: string[] = []
    const supportedCapabilities: CapabilityValidationReport['supportedCapabilities'] = ['export']

    if (profile.rootBoneId === '' || registry.get_bone_by_id(profile.rootBoneId) === undefined) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_ROOT_BONE',
        message: 'Root bone ID could not be resolved in the active rig.'
      })
      missingRequirements.push('Root bone mapping')
    }

    if (profile.pelvisBoneId === '' || registry.get_bone_by_id(profile.pelvisBoneId) === undefined) {
      diagnostics.push({
        severity: 'warning',
        code: 'MISSING_PELVIS_BONE',
        message: 'Pelvis/hip bone is unmapped; pelvis height adjustment during grounding will be disabled.'
      })
      missingRequirements.push('Pelvis bone mapping')
    }

    let validLimbCount = 0
    for (const limb of profile.supportLimbs) {
      const resolvedBones = limb.orderedBoneIds.filter((id) => registry.get_bone_by_id(id) !== undefined)
      if (resolvedBones.length < 3) {
        diagnostics.push({
          severity: 'warning',
          code: 'INCOMPLETE_LIMB_CHAIN',
          message: `Support limb "${limb.label}" requires at least 3 resolved bones (hip/knee/ankle); found ${resolvedBones.length}.`,
          targetId: limb.limbId
        })
      } else {
        validLimbCount++
      }
    }

    if (validLimbCount > 0) {
      supportedCapabilities.push('grounding')
    } else {
      diagnostics.push({
        severity: 'info',
        code: 'NO_SUPPORT_LIMBS',
        message: 'No valid support limbs mapped. Map at least one 3-bone leg chain to enable contact grounding and leg IK.'
      })
      missingRequirements.push('At least 1 mapped support limb (hip -> knee -> ankle)')
    }

    if (profile.secondaryChainIds.length > 0) {
      supportedCapabilities.push('secondary-motion')
    }
    if (profile.attachmentAnchorIds.length > 0) {
      supportedCapabilities.push('melee-traces')
    }
    if (profile.hurtboxIds.length > 0 && profile.attachmentAnchorIds.length > 0) {
      supportedCapabilities.push('combat')
    }

    const hasErrors = diagnostics.some((d) => d.severity === 'error')
    return {
      valid: !hasErrors,
      supportedCapabilities,
      missingRequirements,
      diagnostics
    }
  }
}
