import { type Bone, type Skeleton, type SkinnedMesh, Vector3 } from 'three'
import {
  type RigCapabilityProfile,
  type SecondaryChainDefinition,
  type SupportLimb
} from '../project/ProjectSchema.ts'
import { RigCapabilityMapper } from './RigCapabilityMapper.ts'
import { RigIdentityRegistry } from './RigIdentityRegistry.ts'

export type AnatomyRole =
  | 'root'
  | 'pelvis'
  | 'spine'
  | 'neck'
  | 'head'
  | 'jaw'
  | 'support-leg'
  | 'arm'
  | 'wing'
  | 'wing-digit'
  | 'tail'
  | 'finger'
  | 'attachment-point'
  | 'unknown'

export type AnatomyArchetype =
  | 'humanoid'
  | 'quadruped'
  | 'dragon'
  | 'avian'
  | 'serpentine'
  | 'multi-limbed'
  | 'custom'

export type AnatomyEvidenceTag =
  | 'topology'
  | 'symmetry'
  | 'position'
  | 'mesh-influence'
  | 'bend-constraint'
  | 'name-hint'

export interface BoneMeshStats {
  boneId: string
  boneName: string
  weightedVertexCount: number
  totalWeight: number
  meshCentroid: [number, number, number] | null
  meshBoundingRadius: number
}

export interface AnalyzedAnatomyChain {
  chainId: string
  role: AnatomyRole
  side: 'left' | 'right' | 'center'
  boneIds: string[]
  boneNames: string[]
  confidence: number
  evidence: AnatomyEvidenceTag[]
  ambiguous: boolean
  alternativeRoles: Array<{ role: AnatomyRole, confidence: number }>
  suggestedSolver: SupportLimb['solverType'] | 'secondary-chain' | 'wing-rig' | 'none'
  poleDirection: [number, number, number]
  notes: string
}

export interface AmbiguousJointFlag {
  boneId: string
  boneName: string
  assignedRole: AnatomyRole
  confidence: number
  competingRoles: AnatomyRole[]
  reason: string
}

export interface ProposedWingStructure {
  side: 'left' | 'right'
  mainChainBoneIds: string[]
  digitChainsBoneIds: string[][]
  spanMeters: number
}

export interface AnatomyAnalysisReport {
  reportId: string
  rigId: string
  archetype: AnatomyArchetype
  overallConfidence: number
  symmetryAxis: 'x'
  symmetryPlaneOffset: number
  characterBounds: {
    min: [number, number, number]
    max: [number, number, number]
    heightMeters: number
    widthMeters: number
    depthMeters: number
  }
  rootBoneId: string
  pelvisBoneId: string
  chains: AnalyzedAnatomyChain[]
  ambiguousJoints: AmbiguousJointFlag[]
  meshStats: BoneMeshStats[]
  proposedProfile: RigCapabilityProfile
  proposedSecondaryChains: SecondaryChainDefinition[]
  proposedWings: ProposedWingStructure[]
  proposedAttachmentBoneIds: string[]
}

interface RawChain {
  bones: Bone[]
  worldPositions: Vector3[]
  startPos: Vector3
  endPos: Vector3
  lengthMeters: number
  side: 'left' | 'right' | 'center'
  avgX: number
  avgY: number
  avgZ: number
  hasSubBranches: boolean
  subBranches: Bone[][]
  parentBone: Bone | null
}

function clamp01 (v: number): number {
  return Math.max(0, Math.min(1, v))
}

function get_bone_children_in_skeleton (bone: Bone, boneSet: Set<Bone>): Bone[] {
  return bone.children.filter((c): c is Bone => boneSet.has(c as Bone))
}

function compute_mesh_stats (skeleton: Skeleton, skinnedMeshes: SkinnedMesh[], registry: RigIdentityRegistry): Map<string, BoneMeshStats> {
  const stats = new Map<string, {
    bone: Bone
    boneId: string
    verts: Vector3[]
    totalWeight: number
  }>()

  for (const bone of skeleton.bones) {
    const boneId = registry.get_bone_id(bone) ?? bone.name
    stats.set(boneId, { bone, boneId, verts: [], totalWeight: 0 })
  }

  const vPos = new Vector3()
  for (const mesh of skinnedMeshes) {
    mesh.updateMatrixWorld(true)
    const posAttr = mesh.geometry.getAttribute('position')
    const skinIdx = mesh.geometry.getAttribute('skinIndex')
    const skinWt = mesh.geometry.getAttribute('skinWeight')
    if (posAttr === undefined || skinIdx === undefined || skinWt === undefined) continue

    const meshBones = mesh.skeleton.bones
    for (let v = 0; v < posAttr.count; v++) {
      vPos.fromBufferAttribute(posAttr, v).applyMatrix4(mesh.matrixWorld)
      for (let slot = 0; slot < 4; slot++) {
        const w = skinWt.getComponent(v, slot)
        if (w <= 0.05) continue
        const jIdx = Math.round(skinIdx.getComponent(v, slot))
        const bone = meshBones[jIdx]
        if (bone === undefined) continue
        const boneId = registry.get_bone_id(bone) ?? bone.name
        const entry = stats.get(boneId)
        if (entry === undefined) continue
        entry.verts.push(vPos.clone())
        entry.totalWeight += w
      }
    }
  }

  const out = new Map<string, BoneMeshStats>()
  for (const [boneId, entry] of stats.entries()) {
    let centroid: [number, number, number] | null = null
    let radius = 0
    if (entry.verts.length > 0) {
      const c = new Vector3()
      for (const p of entry.verts) c.add(p)
      c.divideScalar(entry.verts.length)
      centroid = [c.x, c.y, c.z]
      for (const p of entry.verts) {
        radius = Math.max(radius, p.distanceTo(c))
      }
    }
    out.set(boneId, {
      boneId,
      boneName: entry.bone.name,
      weightedVertexCount: entry.verts.length,
      totalWeight: Number(entry.totalWeight.toFixed(3)),
      meshCentroid: centroid,
      meshBoundingRadius: Number(radius.toFixed(4))
    })
  }
  return out
}

function estimate_bend_pole (bones: Bone[]): { pole: [number, number, number], solver: SupportLimb['solverType'] } {
  if (bones.length < 3) {
    return { pole: [0, 0, 1], solver: 'two-bone-analytic' }
  }
  const p0 = bones[0].getWorldPosition(new Vector3())
  const p1 = bones[1].getWorldPosition(new Vector3())
  const p2 = bones[2].getWorldPosition(new Vector3())

  const dir02 = new Vector3().subVectors(p2, p0)
  const mid = new Vector3().addVectors(p0, p2).multiplyScalar(0.5)
  const bendVec = new Vector3().subVectors(p1, mid)
  if (bendVec.lengthSq() > 1e-6 && dir02.lengthSq() > 1e-6) {
    // Project bend perpendicular to hip-ankle axis
    const axis = dir02.clone().normalize()
    bendVec.addScaledVector(axis, -bendVec.dot(axis))
    if (bendVec.lengthSq() > 1e-6) {
      bendVec.normalize()
      return {
        pole: [Number(bendVec.x.toFixed(3)), Number(bendVec.y.toFixed(3)), Number(bendVec.z.toFixed(3))],
        solver: bones.length >= 4 ? 'digitigrade' : 'two-bone-analytic'
      }
    }
  }
  return {
    pole: [0, 0, 1],
    solver: bones.length >= 4 ? 'digitigrade' : 'two-bone-analytic'
  }
}

/**
 * Priority 1: Universal Rig Intelligence.
 * Analyzes bone topology, 3D positions, bilateral symmetry, skin-mesh influence, and
 * rest bend constraints to understand humanoids, quadrupeds, dragons, avians, and
 * arbitrarily named skeletons without mutating the source skeleton.
 */
export class CharacterAnatomyAnalyzer {
  public static analyze (
    skeleton: Skeleton,
    registry: RigIdentityRegistry,
    skinnedMeshes: SkinnedMesh[] = []
  ): AnatomyAnalysisReport {
    const bones = skeleton.bones
    const boneSet = new Set<Bone>(bones)
    bones.forEach((b) => { b.updateMatrixWorld(true) })

    const meshStatsMap = compute_mesh_stats(skeleton, skinnedMeshes, registry)

    // Compute skeleton bounding box
    const min = new Vector3(Infinity, Infinity, Infinity)
    const max = new Vector3(-Infinity, -Infinity, -Infinity)
    const worldPosMap = new Map<Bone, Vector3>()
    for (const b of bones) {
      const p = b.getWorldPosition(new Vector3())
      worldPosMap.set(b, p)
      min.min(p)
      max.max(p)
    }
    if (!Number.isFinite(min.x)) {
      min.set(0, 0, 0)
      max.set(0, 1, 0)
    }
    const height = Math.max(0.1, max.y - min.y)
    const width = Math.max(0.1, max.x - min.x)
    const depth = Math.max(0.1, max.z - min.z)

    // 1. Identify root & pelvis candidate via topology + position (works even when unnamed)
    const rootBone = bones.find((b) => b.parent === null || !boneSet.has(b.parent as Bone)) ?? bones[0]
    let pelvisBone = rootBone
    let bestPelvisScore = -Infinity
    for (const b of bones) {
      const childCount = get_bone_children_in_skeleton(b, boneSet).length
      const p = worldPosMap.get(b)!
      const normY = (p.y - min.y) / height
      const centeredScore = Math.max(0, 1 - Math.abs(p.x) / (width * 0.5))
      const nameBonus = /pelvis|hips?|cog|body_root/i.test(b.name) ? 2.5 : 0
      const heightScore = 1 - Math.abs(normY - 0.48) * 1.5
      const score = childCount * 1.4 + centeredScore * 1.2 + heightScore + nameBonus
      if (score > bestPelvisScore) {
        bestPelvisScore = score
        pelvisBone = b
      }
    }

    const rootBoneId = rootBone !== undefined ? (registry.get_bone_id(rootBone) ?? rootBone.name) : ''
    const pelvisBoneId = pelvisBone !== undefined ? (registry.get_bone_id(pelvisBone) ?? pelvisBone.name) : ''

    // 2. Extract topological chains starting from branch points / pelvis / spine
    const rawChains: RawChain[] = []
    const visitedInChain = new Set<Bone>()

    const trace_chain_from = (startBone: Bone, parentBone: Bone | null): void => {
      if (visitedInChain.has(startBone)) return
      const chainBones: Bone[] = [startBone]
      visitedInChain.add(startBone)
      let curr = startBone
      let subBranches: Bone[][] = []
      let hasSubBranches = false

      while (true) {
        const children = get_bone_children_in_skeleton(curr, boneSet)
        if (children.length === 0) break
        if (children.length === 1) {
          const next = children[0]
          if (visitedInChain.has(next)) break
          chainBones.push(next)
          visitedInChain.add(next)
          curr = next
          continue
        }
        // Multiple children: check if this is a central hub (spine/chest/pelvis) or hand/wing fan
        hasSubBranches = true
        // Continue along the most collinear/central child if near center X, otherwise branch all
        const currPos = worldPosMap.get(curr)!
        if (Math.abs(currPos.x) < width * 0.14 && children.length >= 2) {
          // Hub: spawn separate chains for each child!
          for (const child of children) {
            trace_chain_from(child, curr)
          }
          break
        } else {
          // Peripheral branch (e.g. hand->fingers or wing wrist->wing digits)
          subBranches = children.map((c) => {
            const sub: Bone[] = [c]
            visitedInChain.add(c)
            let sc = c
            while (true) {
              const scKids = get_bone_children_in_skeleton(sc, boneSet)
              if (scKids.length !== 1 || visitedInChain.has(scKids[0])) break
              sub.push(scKids[0])
              visitedInChain.add(scKids[0])
              sc = scKids[0]
            }
            return sub
          })
          break
        }
      }

      const worldPositions = chainBones.map((b) => worldPosMap.get(b)!.clone())
      let len = 0
      for (let i = 0; i < worldPositions.length - 1; i++) {
        len += worldPositions[i].distanceTo(worldPositions[i + 1])
      }
      const sum = worldPositions.reduce((acc, p) => acc.add(p), new Vector3())
      const avg = sum.divideScalar(Math.max(1, worldPositions.length))
      const endPos = worldPositions[worldPositions.length - 1]
      const sideThreshold = Math.max(0.03, width * 0.05)
      const side: RawChain['side'] =
        endPos.x > sideThreshold || avg.x > sideThreshold
          ? 'left'
          : endPos.x < -sideThreshold || avg.x < -sideThreshold
            ? 'right'
            : 'center'

      rawChains.push({
        bones: chainBones,
        worldPositions,
        startPos: worldPositions[0],
        endPos,
        lengthMeters: len,
        side,
        avgX: avg.x,
        avgY: avg.y,
        avgZ: avg.z,
        hasSubBranches,
        subBranches,
        parentBone
      })
    }

    // Start tracing from pelvis's children, or root's children if pelvis === root
    const seedRoots = pelvisBone !== undefined
      ? get_bone_children_in_skeleton(pelvisBone, boneSet)
      : []
    for (const c of seedRoots) {
      trace_chain_from(c, pelvisBone)
    }
    // Catch any unvisited branches from root or orphan bones
    for (const b of bones) {
      if (!visitedInChain.has(b) && b !== rootBone && b !== pelvisBone) {
        trace_chain_from(b, (b.parent as Bone | null) ?? null)
      }
    }

    // 3. Bilateral symmetry pairing across X=0 (independent of bone names)
    const symmetricPairIndex = new Map<number, number>()
    for (let i = 0; i < rawChains.length; i++) {
      if (rawChains[i].side === 'center') continue
      let bestJ = -1
      let bestErr = Infinity
      for (let j = i + 1; j < rawChains.length; j++) {
        if (rawChains[j].side === 'center' || rawChains[j].side === rawChains[i].side) continue
        const a = rawChains[i]
        const b = rawChains[j]
        const mirrorDist = Math.hypot(a.endPos.x + b.endPos.x, a.endPos.y - b.endPos.y, a.endPos.z - b.endPos.z) +
          Math.hypot(a.startPos.x + b.startPos.x, a.startPos.y - b.startPos.y, a.startPos.z - b.startPos.z)
        const lenDiff = Math.abs(a.lengthMeters - b.lengthMeters)
        const countDiff = Math.abs(a.bones.length - b.bones.length) * 0.15
        const err = mirrorDist + lenDiff + countDiff
        if (err < Math.max(0.25, height * 0.3) && err < bestErr) {
          bestErr = err
          bestJ = j
        }
      }
      if (bestJ !== -1) {
        symmetricPairIndex.set(i, bestJ)
        symmetricPairIndex.set(bestJ, i)
      }
    }

    // Determine forward axis polarity: if head/jaw/toes point -Z or +Z
    const centerUpperZ = rawChains
      .filter((c) => c.side === 'center' && (c.endPos.y - min.y) / height > 0.65)
      .reduce((acc, c) => acc + c.endPos.z, 0)
    const forwardSign = centerUpperZ < -0.05 ? -1 : 1

    // 4. Score & classify each chain using topology + position + symmetry + mesh influence + name hints
    const analyzedChains: AnalyzedAnatomyChain[] = []
    const ambiguousJoints: AmbiguousJointFlag[] = []
    const proposedWings: ProposedWingStructure[] = []
    const proposedSecondaryChains: SecondaryChainDefinition[] = []
    const proposedAttachmentBoneIds: string[] = []

    rawChains.forEach((rc, idx) => {
      const evidence: AnatomyEvidenceTag[] = ['topology', 'position']
      const hasSymmetry = symmetricPairIndex.has(idx)
      if (hasSymmetry) evidence.push('symmetry')

      const boneIds = rc.bones.map((b) => registry.get_bone_id(b) ?? b.name)
      const boneNames = rc.bones.map((b) => b.name)
      const joinedNames = boneNames.join(' ').toLowerCase()

      const totalMeshVerts = boneIds.reduce((sum, id) => sum + (meshStatsMap.get(id)?.weightedVertexCount ?? 0), 0)
      if (totalMeshVerts > 0) evidence.push('mesh-influence')

      const startNormY = (rc.startPos.y - min.y) / height
      const endNormY = (rc.endPos.y - min.y) / height
      const deltaY = rc.endPos.y - rc.startPos.y
      const deltaZ = (rc.endPos.z - rc.startPos.z) * forwardSign
      const lateralSpan = Math.abs(rc.endPos.x - rc.startPos.x)
      const avgParentY = rc.parentBone !== null ? (worldPosMap.get(rc.parentBone)!.y - min.y) / height : startNormY

      const scores: Record<AnatomyRole, number> = {
        root: 0,
        pelvis: 0,
        spine: 0,
        neck: 0,
        head: 0,
        jaw: 0,
        'support-leg': 0,
        arm: 0,
        wing: 0,
        'wing-digit': 0,
        tail: 0,
        finger: 0,
        'attachment-point': 0,
        unknown: 0.1
      }

      // Topological + spatial heuristics (name-agnostic!)
      if (rc.side !== 'center') {
        // Lateral paired chains: leg vs arm vs wing
        const reachesFloor = endNormY <= 0.22 && deltaY < -height * 0.12
        const highAttachment = startNormY >= 0.45
        const wideLateral = lateralSpan > height * 0.35 || Math.abs(rc.endPos.x) > height * 0.45
        const dorsalPosterior = deltaZ < -0.05 && startNormY >= 0.5

        if (reachesFloor) {
          scores['support-leg'] += 0.72
          if (rc.bones.length >= 3) scores['support-leg'] += 0.15
          if (hasSymmetry) scores['support-leg'] += 0.1
        }
        if (highAttachment && wideLateral && !reachesFloor) {
          // Could be wing or arm
          if (rc.hasSubBranches && rc.subBranches.length >= 2 && (dorsalPosterior || lateralSpan > height * 0.55)) {
            scores.wing += 0.78
            scores.arm += 0.35
          } else if (dorsalPosterior && lateralSpan > height * 0.3) {
            scores.wing += 0.68
            scores.arm += 0.45
          } else {
            scores.arm += 0.7
            scores.wing += 0.25
          }
          if (hasSymmetry) {
            scores.wing += 0.08
            scores.arm += 0.08
          }
        } else if (!reachesFloor && startNormY >= 0.35) {
          scores.arm += 0.52
        }
      } else {
        // Center chains: spine, neck/head, jaw, or tail
        const goesUp = deltaY > height * 0.1
        const goesBack = deltaZ < -height * 0.12 && rc.bones.length >= 2
        const highHeadRegion = startNormY >= 0.7

        if (goesBack && startNormY <= 0.65) {
          scores.tail += 0.78
          if (rc.bones.length >= 3) scores.tail += 0.14
        }
        if (goesUp && !goesBack) {
          if (highHeadRegion) {
            scores.head += 0.65
            scores.neck += 0.55
          } else {
            scores.spine += 0.72
          }
        }
        if (highHeadRegion && rc.bones.length <= 2 && deltaZ > 0.02 && deltaY <= 0.05) {
          scores.jaw += 0.62
        }
      }

      // Soft name hints (never sole determinant; boosts confidence when present)
      let usedNameHint = false
      const applyHint = (role: AnatomyRole, boost: number) => {
        scores[role] += boost
        usedNameHint = true
      }
      if (/thigh|upleg|leg|calf|shin|foot|hind|foreleg/.test(joinedNames)) applyHint('support-leg', 0.25)
      if (/wing|pinion|feather|membrane/.test(joinedNames)) applyHint('wing', 0.35)
      if (/tail|caudal/.test(joinedNames)) applyHint('tail', 0.35)
      if (/spine|torso|chest|rib|abdomen/.test(joinedNames)) applyHint('spine', 0.3)
      if (/neck/.test(joinedNames)) applyHint('neck', 0.28)
      if (/head|skull|cranium/.test(joinedNames)) applyHint('head', 0.3)
      if (/jaw|mandible|snout/.test(joinedNames)) applyHint('jaw', 0.32)
      if (/arm|shoulder|clavicle|forearm|hand/.test(joinedNames) && !/wing/.test(joinedNames)) applyHint('arm', 0.25)
      if (/socket|attach|mount|grip/.test(joinedNames)) applyHint('attachment-point', 0.45)
      if (usedNameHint) evidence.push('name-hint')

      // Rank competing roles
      const ranked = (Object.entries(scores) as Array<[AnatomyRole, number]>)
        .filter(([, s]) => s > 0.12)
        .sort((a, b) => b[1] - a[1])

      const topRole = ranked[0]?.[0] ?? 'unknown'
      const rawTopScore = ranked[0]?.[1] ?? 0.1
      const secondScore = ranked[1]?.[1] ?? 0
      const margin = rawTopScore - secondScore
      const confidence = clamp01(Math.min(0.99, rawTopScore * 0.85 + Math.min(0.2, margin * 0.4)))
      const ambiguous = confidence < 0.72 || (ranked.length >= 2 && margin < 0.16)

      const bend = estimate_bend_pole(rc.bones)
      if (topRole === 'support-leg') {
        evidence.push('bend-constraint')
      }

      const suggestedSolver: AnalyzedAnatomyChain['suggestedSolver'] =
        topRole === 'support-leg'
          ? bend.solver
          : topRole === 'tail'
            ? 'secondary-chain'
            : topRole === 'wing'
              ? 'wing-rig'
              : 'none'

      const chainId = `anat_${topRole}_${rc.side}_${idx}`
      analyzedChains.push({
        chainId,
        role: topRole,
        side: rc.side,
        boneIds,
        boneNames,
        confidence: Number(confidence.toFixed(3)),
        evidence,
        ambiguous,
        alternativeRoles: ranked.slice(1, 3).map(([role, s]) => ({ role, confidence: Number(clamp01(s).toFixed(3)) })),
        suggestedSolver,
        poleDirection: bend.pole,
        notes: ambiguous
          ? `Ambiguous between ${topRole} and ${ranked[1]?.[0] ?? 'unknown'} (parentY=${avgParentY.toFixed(2)}, endY=${endNormY.toFixed(2)}).`
          : `Classified via ${evidence.join(', ')}.`
      })

      if (ambiguous && boneIds.length > 0) {
        ambiguousJoints.push({
          boneId: boneIds[0],
          boneName: boneNames[0],
          assignedRole: topRole,
          confidence: Number(confidence.toFixed(3)),
          competingRoles: ranked.slice(0, 3).map(([r]) => r),
          reason: `Competing anatomical signals (${ranked.slice(0, 2).map(([r, s]) => `${r}:${s.toFixed(2)}`).join(' vs ')}).`
        })
      }

      // Extract wing structure & digit sub-chains or hand fingers
      if (topRole === 'wing' && (rc.side === 'left' || rc.side === 'right')) {
        proposedWings.push({
          side: rc.side,
          mainChainBoneIds: boneIds,
          digitChainsBoneIds: rc.subBranches.map((sb) => sb.map((b) => registry.get_bone_id(b) ?? b.name)),
          spanMeters: Number(rc.lengthMeters.toFixed(3))
        })
      }

      if (topRole === 'arm' && rc.subBranches.length > 0) {
        for (let sIdx = 0; sIdx < rc.subBranches.length; sIdx++) {
          const sb = rc.subBranches[sIdx]
          analyzedChains.push({
            chainId: `anat_finger_${rc.side}_${idx}_${sIdx}`,
            role: 'finger',
            side: rc.side,
            boneIds: sb.map((b) => registry.get_bone_id(b) ?? b.name),
            boneNames: sb.map((b) => b.name),
            confidence: 0.82,
            evidence: ['topology', 'position'],
            ambiguous: false,
            alternativeRoles: [],
            suggestedSolver: 'none',
            poleDirection: [0, 1, 0],
            notes: 'Terminal digit chain attached to arm/hand.'
          })
        }
      } else if (topRole === 'wing' && rc.subBranches.length > 0) {
        for (let sIdx = 0; sIdx < rc.subBranches.length; sIdx++) {
          const sb = rc.subBranches[sIdx]
          analyzedChains.push({
            chainId: `anat_wingdigit_${rc.side}_${idx}_${sIdx}`,
            role: 'wing-digit',
            side: rc.side,
            boneIds: sb.map((b) => registry.get_bone_id(b) ?? b.name),
            boneNames: sb.map((b) => b.name),
            confidence: 0.85,
            evidence: ['topology', 'position'],
            ambiguous: false,
            alternativeRoles: [],
            suggestedSolver: 'wing-rig',
            poleDirection: [0, 1, 0],
            notes: 'Wing membrane phalanx / feather fan chain.'
          })
        }
      }

      if (topRole === 'tail' && boneIds.length >= 2) {
        proposedSecondaryChains.push({
          chainId: `sec_tail_${idx}`,
          label: `Analyzed Tail (${rc.bones.length} bones)`,
          boneIds,
          terminalBoneId: null,
          virtualEndOffset: [0, 0, -0.15],
          role: 'cosmetic',
          damping: 0.16,
          stiffness: 0.34,
          worldDamping: 0.12,
          drag: 0.25,
          gravity: [0, -0.35, 0],
          wind: [0, 0, 0],
          radiusMeters: 0.1,
          maxAngleRadians: Math.PI * 0.45,
          preserveSegmentLengths: true,
          colliders: [],
          resetOnTeleport: true,
          deliberateActionBlendDown: true
        })
      }

      if (topRole === 'arm' || topRole === 'jaw' || topRole === 'attachment-point') {
        const tipId = boneIds[boneIds.length - 1]
        if (tipId !== undefined) proposedAttachmentBoneIds.push(tipId)
      }
    })

    // 5. Determine overall creature archetype
    const legChains = analyzedChains.filter((c) => c.role === 'support-leg')
    const armChains = analyzedChains.filter((c) => c.role === 'arm')
    const wingChains = analyzedChains.filter((c) => c.role === 'wing')
    const tailChains = analyzedChains.filter((c) => c.role === 'tail')

    let archetype: AnatomyArchetype = 'custom'
    if (legChains.length >= 4 && wingChains.length >= 2) {
      archetype = 'dragon'
    } else if (legChains.length === 2 && wingChains.length >= 2) {
      archetype = 'avian'
    } else if (legChains.length >= 5) {
      archetype = 'multi-limbed'
    } else if (legChains.length === 4) {
      archetype = 'quadruped'
    } else if (legChains.length === 2 && armChains.length >= 1) {
      archetype = 'humanoid'
    } else if (legChains.length === 0 && (tailChains.length >= 1 || analyzedChains.some((c) => c.role === 'spine'))) {
      archetype = 'serpentine'
    }

    // 6. Propose a non-destructive RigCapabilityProfile from the topological analysis
    const supportLimbs: SupportLimb[] = legChains.map((c, limbIdx) => {
      const chainBones = c.boneIds.map((id) => registry.get_bone_by_id(id)).filter((b): b is Bone => b !== undefined)
      let totalReach = 0
      for (let i = 0; i < chainBones.length - 1; i++) {
        totalReach += chainBones[i].getWorldPosition(new Vector3()).distanceTo(chainBones[i + 1].getWorldPosition(new Vector3()))
      }
      const isFront = (worldPosMap.get(chainBones[0])?.z ?? 0) * forwardSign > 0.05 && legChains.length >= 4
      const sidePrefix = c.side === 'left' ? 'l' : c.side === 'right' ? 'r' : `c${limbIdx}`
      const alias = legChains.length >= 4
        ? (isFront ? `contact_f${sidePrefix}` : `contact_${sidePrefix}`)
        : `contact_${sidePrefix}`

      return {
        limbId: `limb_${c.side}_${limbIdx}`,
        label: `${isFront ? 'Front ' : legChains.length >= 4 ? 'Rear ' : ''}${c.side === 'left' ? 'Left' : c.side === 'right' ? 'Right' : 'Center'} Leg`,
        orderedBoneIds: c.boneIds,
        solverType: c.suggestedSolver === 'digitigrade' ? 'digitigrade' : 'two-bone-analytic',
        poleDirection: c.poleDirection,
        jointLimits: [],
        soleOffset: [0, -0.05, 0],
        heelOffset: [0, -0.05, -0.06],
        toeOffset: [0, -0.05, 0.1],
        maxReachMeters: Math.max(0.25, totalReach * 0.995),
        maxSlopeDegrees: 45,
        exportAlias: alias
      }
    })

    const proposedProfile: RigCapabilityProfile = {
      profileId: `prof_${registry.get_rig_id()}`,
      rigId: registry.get_rig_id(),
      rootBoneId,
      pelvisBoneId,
      supportLimbs,
      secondaryChainIds: proposedSecondaryChains.map((c) => c.chainId),
      attachmentAnchorIds: [],
      hurtboxIds: [],
      actionMappings: {},
      validation: { valid: true, supportedCapabilities: [], missingRequirements: [], diagnostics: [] }
    }
    proposedProfile.validation = RigCapabilityMapper.validate_profile(proposedProfile, registry)

    const avgConf = analyzedChains.length > 0
      ? analyzedChains.reduce((s, c) => s + c.confidence, 0) / analyzedChains.length
      : 0.5

    return {
      reportId: `anat_${Date.now().toString(36)}`,
      rigId: registry.get_rig_id(),
      archetype,
      overallConfidence: Number(avgConf.toFixed(3)),
      symmetryAxis: 'x',
      symmetryPlaneOffset: 0,
      characterBounds: {
        min: [Number(min.x.toFixed(3)), Number(min.y.toFixed(3)), Number(min.z.toFixed(3))],
        max: [Number(max.x.toFixed(3)), Number(max.y.toFixed(3)), Number(max.z.toFixed(3))],
        heightMeters: Number(height.toFixed(3)),
        widthMeters: Number(width.toFixed(3)),
        depthMeters: Number(depth.toFixed(3))
      },
      rootBoneId,
      pelvisBoneId,
      chains: analyzedChains,
      ambiguousJoints,
      meshStats: Array.from(meshStatsMap.values()),
      proposedProfile,
      proposedSecondaryChains,
      proposedWings,
      proposedAttachmentBoneIds
    }
  }
}
