/**
 * Mesh2Motion TypeScript Secondary-Motion Chain Solver (kawaii-ts/1.0.0)
 *
 * Inspired by and credited to KawaiiPhysics by pafuhana1213 (MIT License):
 * https://github.com/pafuhana1213/KawaiiPhysics (pinned commit 82fd57ec0efd761f38218260de58007f2690206b)
 *
 * Implemented independently in TypeScript for standalone browser simulation, replay,
 * and deterministic baking in declared world meters/seconds.
 */
import { type Bone, type Matrix4, Quaternion, type Skeleton, Vector3 } from 'three'
import { update_skeleton_world_matrices } from '../motion-runtime/PoseBuffer.ts'
import {
  type SecondaryChainDefinition,
  type SecondaryColliderShape
} from '../project/ProjectSchema.ts'
import { type RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'

export const KAWAII_SOLVER_VERSION = 'kawaii-ts/1.0.0'

interface ChainRuntimeState {
  chainId: string
  particles: Vector3[]
  prevParticles: Vector3[]
  segmentLengths: number[]
  prevRootWorld: Vector3 | null
}

export class KawaiiChainSolver {
  private readonly states = new Map<string, ChainRuntimeState>()

  public reset (chainId?: string): void {
    if (chainId !== undefined) {
      this.states.delete(chainId)
      return
    }
    this.states.clear()
  }

  public export_state (): Record<string, { particles: [number, number, number][], prevParticles: [number, number, number][] }> {
    const out: Record<string, { particles: [number, number, number][], prevParticles: [number, number, number][] }> = {}
    for (const [id, st] of this.states.entries()) {
      out[id] = {
        particles: st.particles.map((p) => [p.x, p.y, p.z]),
        prevParticles: st.prevParticles.map((p) => [p.x, p.y, p.z])
      }
    }
    return out
  }

  public import_state (
    snapshot: Record<string, { particles: [number, number, number][], prevParticles: [number, number, number][] }>
  ): void {
    this.states.clear()
    for (const [id, s] of Object.entries(snapshot)) {
      const particles = s.particles.map((p) => new Vector3(p[0], p[1], p[2]))
      const prevParticles = s.prevParticles.map((p) => new Vector3(p[0], p[1], p[2]))
      const segmentLengths: number[] = []
      for (let i = 0; i < particles.length - 1; i++) {
        segmentLengths.push(Math.max(0.01, particles[i].distanceTo(particles[i + 1])))
      }
      this.states.set(id, {
        chainId: id,
        particles,
        prevParticles,
        segmentLengths,
        prevRootWorld: particles[0]?.clone() ?? null
      })
    }
  }

  /**
   * Advances and applies secondary motion for all chains matching `roleFilter`.
   * `actionBlendOverride` (0..1) allows deliberate combat actions to suppress decorative sway.
   */
  public step_chains (options: {
    chains: SecondaryChainDefinition[]
    roleFilter: 'cosmetic' | 'authoritative'
    skeleton: Skeleton
    registry: RigIdentityRegistry
    dt: number
    enabled: boolean
    deliberateActionActive: boolean
    actorRootMatrix?: Matrix4
  }): void {
    if (!options.enabled || options.dt <= 0) {
      return
    }

    update_skeleton_world_matrices(options.skeleton, options.actorRootMatrix)

    for (const chain of options.chains) {
      if (chain.role !== options.roleFilter) {
        continue
      }
      const influence = options.deliberateActionActive && chain.deliberateActionBlendDown ? 0 : 1
      this.step_single_chain(chain, options.registry, options.dt, influence)
    }
  }

  private step_single_chain (
    chain: SecondaryChainDefinition,
    registry: RigIdentityRegistry,
    dt: number,
    influence: number
  ): void {
    const bones = chain.boneIds
      .map((id) => registry.get_bone_by_id(id))
      .filter((b): b is Bone => b !== undefined)

    if (bones.length === 0) {
      return
    }

    // Build target pose world positions for every particle (chain bones + terminal/virtual tip)
    const targetPositions: Vector3[] = bones.map((b) => b.getWorldPosition(new Vector3()))
    const lastBone = bones[bones.length - 1]
    if (chain.terminalBoneId !== null) {
      const termBone = registry.get_bone_by_id(chain.terminalBoneId)
      if (termBone !== undefined) {
        targetPositions.push(termBone.getWorldPosition(new Vector3()))
      }
    } else if (chain.virtualEndOffset !== null) {
      const vOff = new Vector3(...chain.virtualEndOffset)
      targetPositions.push(vOff.applyMatrix4(lastBone.matrixWorld))
    }

    if (targetPositions.length < 2) {
      return
    }

    let state = this.states.get(chain.chainId)
    if (state === undefined || state.particles.length !== targetPositions.length) {
      const segLens: number[] = []
      for (let i = 0; i < targetPositions.length - 1; i++) {
        segLens.push(Math.max(0.01, targetPositions[i].distanceTo(targetPositions[i + 1])))
      }
      state = {
        chainId: chain.chainId,
        particles: targetPositions.map((p) => p.clone()),
        prevParticles: targetPositions.map((p) => p.clone()),
        segmentLengths: segLens,
        prevRootWorld: targetPositions[0].clone()
      }
      this.states.set(chain.chainId, state)
      return
    }

    // Root displacement & teleport guard
    const rootNow = targetPositions[0]
    const rootDelta = state.prevRootWorld !== null
      ? new Vector3().subVectors(rootNow, state.prevRootWorld)
      : new Vector3()
    if (chain.resetOnTeleport && rootDelta.length() > 1.5) {
      state.particles.forEach((p, idx) => p.copy(targetPositions[idx]))
      state.prevParticles.forEach((p, idx) => p.copy(targetPositions[idx]))
      state.prevRootWorld = rootNow.clone()
      return
    }

    // Pin particle 0 to root bone
    state.particles[0].copy(rootNow)
    state.prevParticles[0].copy(rootNow)
    state.prevRootWorld = rootNow.clone()

    const dampingFactor = Math.max(0, Math.min(0.99, 1 - chain.damping))
    const stiffness = Math.max(0, Math.min(1, chain.stiffness))
    const gravityForce = new Vector3(...chain.gravity).add(new Vector3(...chain.wind))
    const dtSq = dt * dt

    // Integrate particles 1..N-1 (Verlet + pose-matching stiffness)
    for (let i = 1; i < state.particles.length; i++) {
      const curr = state.particles[i]
      const prev = state.prevParticles[i]

      const velocity = new Vector3().subVectors(curr, prev).multiplyScalar(dampingFactor)
      // World-damping carries part of root translation so high-speed runs don't stretch endlessly
      const carriedRoot = rootDelta.clone().multiplyScalar(chain.worldDamping)

      const next = curr.clone()
        .add(velocity)
        .add(carriedRoot)
        .addScaledVector(gravityForce, dtSq)

      // Pose-matching spring toward authored target pose
      next.lerp(targetPositions[i], stiffness)

      prev.copy(curr)
      curr.copy(next)
    }

    // Enforce bone-length constraints, max cone angle, and colliders
    for (let iter = 0; iter < 3; iter++) {
      for (let i = 1; i < state.particles.length; i++) {
        const parentPos = state.particles[i - 1]
        const currPos = state.particles[i]
        const restLen = state.segmentLengths[i - 1]

        // Max angle cone against target segment vector
        if (chain.maxAngleRadians < Math.PI - 1e-3) {
          const targetDir = new Vector3().subVectors(targetPositions[i], targetPositions[i - 1]).normalize()
          const curDir = new Vector3().subVectors(currPos, parentPos)
          const curLen = curDir.length()
          if (curLen > 1e-6 && targetDir.lengthSq() > 1e-6) {
            curDir.divideScalar(curLen)
            const dot = Math.max(-1, Math.min(1, curDir.dot(targetDir)))
            const angle = Math.acos(dot)
            if (angle > chain.maxAngleRadians) {
              const axis = new Vector3().crossVectors(targetDir, curDir)
              if (axis.lengthSq() > 1e-8) {
                axis.normalize()
                const clampedDir = targetDir.clone().applyAxisAngle(axis, chain.maxAngleRadians)
                currPos.copy(parentPos).addScaledVector(clampedDir, curLen)
              }
            }
          }
        }

        // Preserve segment length
        if (chain.preserveSegmentLengths) {
          const dir = new Vector3().subVectors(currPos, parentPos)
          const d = dir.length()
          if (d > 1e-6) {
            currPos.copy(parentPos).addScaledVector(dir, restLen / d)
          } else {
            currPos.copy(targetPositions[i])
          }
        }

        // Push outside configured sphere/capsule/plane colliders
        for (const collider of chain.colliders) {
          this.resolve_collider(currPos, chain.radiusMeters, collider, registry)
        }
      }
    }

    // Write solved directions back to bones (blended by `influence` for deliberate attack takeover)
    if (influence <= 1e-4) {
      return
    }

    for (let i = 0; i < bones.length && i + 1 < state.particles.length; i++) {
      const bone = bones[i]
      const targetDir = new Vector3().subVectors(targetPositions[i + 1], targetPositions[i])
      const solvedDir = new Vector3().subVectors(state.particles[i + 1], state.particles[i])
      if (targetDir.lengthSq() < 1e-8 || solvedDir.lengthSq() < 1e-8) {
        continue
      }

      targetDir.normalize()
      solvedDir.normalize()
      const blendedDir = targetDir.clone().lerp(solvedDir, influence).normalize()
      const deltaWorld = new Quaternion().setFromUnitVectors(targetDir, blendedDir)
      const currentWorld = bone.getWorldQuaternion(new Quaternion())
      const desiredWorld = deltaWorld.multiply(currentWorld)
      const parentWorld = bone.parent !== null
        ? bone.parent.getWorldQuaternion(new Quaternion())
        : new Quaternion()
      bone.quaternion.copy(parentWorld.invert().multiply(desiredWorld)).normalize()
      bone.updateMatrixWorld(true)
    }
  }

  private resolve_collider (
    particle: Vector3,
    particleRadius: number,
    collider: SecondaryColliderShape,
    registry: RigIdentityRegistry
  ): void {
    const bone = registry.get_bone_by_id(collider.boneId)
    if (bone === undefined) return
    bone.updateMatrixWorld(true)

    const cStart = new Vector3(...collider.localOffset).applyMatrix4(bone.matrixWorld)
    const minDist = collider.radius + particleRadius

    if (collider.shape === 'sphere') {
      const delta = new Vector3().subVectors(particle, cStart)
      const dist = delta.length()
      if (dist < minDist) {
        if (dist > 1e-6) delta.divideScalar(dist)
        else delta.set(0, 1, 0)
        particle.copy(cStart).addScaledVector(delta, minDist)
      }
      return
    }

    if (collider.shape === 'capsule') {
      const cEnd = new Vector3(...(collider.localEndOffset ?? collider.localOffset)).applyMatrix4(bone.matrixWorld)
      const ab = new Vector3().subVectors(cEnd, cStart)
      const lenSq = ab.lengthSq()
      const t = lenSq > 1e-8 ? Math.max(0, Math.min(1, new Vector3().subVectors(particle, cStart).dot(ab) / lenSq)) : 0
      const closest = cStart.clone().addScaledVector(ab, t)
      const delta = new Vector3().subVectors(particle, closest)
      const dist = delta.length()
      if (dist < minDist) {
        if (dist > 1e-6) delta.divideScalar(dist)
        else delta.set(0, 1, 0)
        particle.copy(closest).addScaledVector(delta, minDist)
      }
      return
    }

    if (collider.shape === 'plane') {
      const nLocal = new Vector3(...(collider.planeNormal ?? [0, 1, 0])).normalize()
      const nWorld = nLocal.transformDirection(bone.matrixWorld).normalize()
      const signedDist = new Vector3().subVectors(particle, cStart).dot(nWorld)
      if (signedDist < particleRadius) {
        particle.addScaledVector(nWorld, particleRadius - signedDist)
      }
    }
  }
}
