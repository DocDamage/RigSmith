import { Box3, Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { type TestScenarioObstacle } from '../project/ProjectSchema.ts'

export interface RaycastHit {
  hit: boolean
  distance: number
  point: Vector3
  normal: Vector3
  obstacleId: string | null
}

export interface SphereSweepHit {
  hit: boolean
  toi: number
  point: Vector3
  normal: Vector3
  obstacleId: string | null
}

export interface CharacterMoveResult {
  position: Vector3
  grounded: boolean
  groundNormal: Vector3
  supportObstacleId: string | null
  collided: boolean
}

export interface WorldObstacleState {
  definition: TestScenarioObstacle
  currentPosition: Vector3
  rotationQuat: Quaternion
  invMatrix: Matrix4
  worldMatrix: Matrix4
  halfExtents: Vector3
}

export interface WorldQueryProvider {
  step (dt: number): void
  reset_obstacles (): void
  raycast (origin: Vector3, direction: Vector3, maxDistance: number): RaycastHit
  sweep_sphere (start: Vector3, end: Vector3, radius: number): SphereSweepHit
  move_character (
    position: Vector3,
    desiredDelta: Vector3,
    radius: number,
    height: number,
    stepHeight: number
  ): CharacterMoveResult
  get_obstacle_transform (obstacleId: string): { position: Vector3, rotation: Quaternion } | null
}

/**
 * Deterministic local 3D world collision and spatial query backend supporting
 * ground planes, ramps, steps, boxes, and moving support platforms.
 */
export class WorldCollisionBackend implements WorldQueryProvider {
  private obstacles: WorldObstacleState[] = []
  private initialObstacles: TestScenarioObstacle[] = []

  constructor (obstacles: TestScenarioObstacle[] = []) {
    this.set_obstacles(obstacles)
  }

  public set_obstacles (obstacles: TestScenarioObstacle[]): void {
    this.initialObstacles = obstacles.map((o) => ({
      ...o,
      position: [...o.position],
      size: [...o.size],
      rotationEulerRad: [...o.rotationEulerRad],
      movingVelocity: o.movingVelocity !== undefined ? [...o.movingVelocity] : undefined
    }))
    this.reset_obstacles()
  }

  public reset_obstacles (): void {
    this.obstacles = this.initialObstacles.map((def) => {
      const pos = new Vector3(def.position[0], def.position[1], def.position[2])
      const quat = new Quaternion().setFromEuler(
        new Euler(def.rotationEulerRad[0], def.rotationEulerRad[1], def.rotationEulerRad[2], 'XYZ')
      )
      const worldMatrix = new Matrix4().compose(pos, quat, new Vector3(1, 1, 1))
      const invMatrix = new Matrix4().copy(worldMatrix).invert()
      const halfExtents = new Vector3(
        Math.max(0.01, def.size[0] * 0.5),
        Math.max(0.005, def.size[1] * 0.5),
        Math.max(0.01, def.size[2] * 0.5)
      )
      return {
        definition: def,
        currentPosition: pos,
        rotationQuat: quat,
        worldMatrix,
        invMatrix,
        halfExtents
      }
    })
  }

  public step (dt: number): void {
    if (dt <= 0) return
    for (const obs of this.obstacles) {
      const vel = obs.definition.movingVelocity
      if (vel !== undefined && (vel[0] !== 0 || vel[1] !== 0 || vel[2] !== 0)) {
        obs.currentPosition.x += vel[0] * dt
        obs.currentPosition.y += vel[1] * dt
        obs.currentPosition.z += vel[2] * dt
        obs.worldMatrix.compose(obs.currentPosition, obs.rotationQuat, new Vector3(1, 1, 1))
        obs.invMatrix.copy(obs.worldMatrix).invert()
      }
    }
  }

  public get_obstacle_transform (obstacleId: string): { position: Vector3, rotation: Quaternion } | null {
    const found = this.obstacles.find((o) => o.definition.obstacleId === obstacleId)
    if (found === undefined) return null
    return { position: found.currentPosition.clone(), rotation: found.rotationQuat.clone() }
  }

  public get_obstacles (): WorldObstacleState[] {
    return this.obstacles
  }

  public raycast (origin: Vector3, direction: Vector3, maxDistance: number): RaycastHit {
    const dirNorm = direction.clone()
    if (dirNorm.lengthSq() < 1e-12) {
      return { hit: false, distance: maxDistance, point: origin.clone(), normal: new Vector3(0, 1, 0), obstacleId: null }
    }
    dirNorm.normalize()

    let bestDist = maxDistance
    let bestHit: RaycastHit = {
      hit: false,
      distance: maxDistance,
      point: origin.clone().addScaledVector(dirNorm, maxDistance),
      normal: new Vector3(0, 1, 0),
      obstacleId: null
    }

    for (const obs of this.obstacles) {
      const hit = this.raycast_obstacle(obs, origin, dirNorm, bestDist)
      if (hit !== null && hit.distance < bestDist) {
        bestDist = hit.distance
        bestHit = hit
      }
    }

    return bestHit
  }

  public sweep_sphere (start: Vector3, end: Vector3, radius: number): SphereSweepHit {
    const delta = new Vector3().subVectors(end, start)
    const length = delta.length()
    if (length < 1e-8) {
      for (const obs of this.obstacles) {
        const localCenter = start.clone().applyMatrix4(obs.invMatrix)
        const clamped = localCenter.clone().clamp(obs.halfExtents.clone().negate(), obs.halfExtents)
        if (localCenter.distanceToSquared(clamped) <= radius * radius) {
          const localNormal = localCenter.clone().sub(clamped)
          if (localNormal.lengthSq() < 1e-8) localNormal.set(0, 1, 0)
          else localNormal.normalize()
          const worldNormal = localNormal.transformDirection(obs.worldMatrix)
          return {
            hit: true,
            toi: 0,
            point: clamped.applyMatrix4(obs.worldMatrix),
            normal: worldNormal,
            obstacleId: obs.definition.obstacleId
          }
        }
      }
      return { hit: false, toi: 1, point: end.clone(), normal: new Vector3(0, 1, 0), obstacleId: null }
    }

    const dir = delta.clone().divideScalar(length)
    let bestToi = 1.0001
    let bestHit: SphereSweepHit = {
      hit: false,
      toi: 1,
      point: end.clone(),
      normal: new Vector3(0, 1, 0),
      obstacleId: null
    }

    // Expanded AABB slab raycast in each obstacle's local frame (exact for axis-aligned faces, fast conservative for corners)
    for (const obs of this.obstacles) {
      const localOrigin = start.clone().applyMatrix4(obs.invMatrix)
      const localDir = dir.clone().transformDirection(obs.invMatrix).normalize()
      const expanded = obs.halfExtents.clone().addScalar(radius)
      const slab = this.intersect_local_box(localOrigin, localDir, expanded, length)
      if (slab !== null) {
        const toi = slab.distance / length
        if (toi <= 1 && toi < bestToi) {
          bestToi = toi
          const worldNormal = slab.normal.clone().transformDirection(obs.worldMatrix).normalize()
          const hitCenter = start.clone().addScaledVector(delta, toi)
          const contactPoint = hitCenter.clone().addScaledVector(worldNormal, -radius)
          bestHit = {
            hit: true,
            toi,
            point: contactPoint,
            normal: worldNormal,
            obstacleId: obs.definition.obstacleId
          }
        }
      }
    }

    return bestHit
  }

  public move_character (
    position: Vector3,
    desiredDelta: Vector3,
    radius: number,
    height: number,
    stepHeight: number
  ): CharacterMoveResult {
    const nextPos = position.clone()
    let collided = false

    // 1. Horizontal movement + wall / step resolution
    const horizDelta = new Vector3(desiredDelta.x, 0, desiredDelta.z)
    if (horizDelta.lengthSq() > 1e-10) {
      const targetHoriz = nextPos.clone().add(horizDelta)
      // Probe waist-level obstacles; if blocked at foot height but clear at stepHeight, allow step-up
      const waistOrigin = new Vector3(nextPos.x, nextPos.y + Math.min(height * 0.5, stepHeight + radius + 0.05), nextPos.z)
      const sweepWaist = this.sweep_sphere(
        waistOrigin,
        new Vector3(targetHoriz.x, waistOrigin.y, targetHoriz.z),
        radius
      )

      if (sweepWaist.hit && Math.abs(sweepWaist.normal.y) < 0.45) {
        collided = true
        // Slide along wall normal
        const intoWall = horizDelta.dot(sweepWaist.normal)
        if (intoWall < 0) {
          horizDelta.addScaledVector(sweepWaist.normal, -intoWall)
        }
      }
      nextPos.x += horizDelta.x
      nextPos.z += horizDelta.z
    }

    // 2. Vertical movement & ground snap within stepHeight
    nextPos.y += desiredDelta.y
    const probeOrigin = new Vector3(nextPos.x, nextPos.y + stepHeight + 0.35, nextPos.z)
    const groundRay = this.raycast(probeOrigin, new Vector3(0, -1, 0), stepHeight + 2.0)

    if (groundRay.hit && groundRay.normal.y >= 0.45) {
      const groundY = groundRay.point.y
      if (nextPos.y <= groundY + 0.05 && nextPos.y >= groundY - stepHeight - 0.1) {
        nextPos.y = groundY
        return {
          position: nextPos,
          grounded: true,
          groundNormal: groundRay.normal,
          supportObstacleId: groundRay.obstacleId,
          collided
        }
      }
      if (nextPos.y < groundY) {
        nextPos.y = groundY
        return {
          position: nextPos,
          grounded: true,
          groundNormal: groundRay.normal,
          supportObstacleId: groundRay.obstacleId,
          collided: true
        }
      }
    }

    return {
      position: nextPos,
      grounded: false,
      groundNormal: new Vector3(0, 1, 0),
      supportObstacleId: null,
      collided
    }
  }

  private raycast_obstacle (
    obs: WorldObstacleState,
    worldOrigin: Vector3,
    worldDir: Vector3,
    maxDistance: number
  ): RaycastHit | null {
    const localOrigin = worldOrigin.clone().applyMatrix4(obs.invMatrix)
    const localDir = worldDir.clone().transformDirection(obs.invMatrix).normalize()
    const hit = this.intersect_local_box(localOrigin, localDir, obs.halfExtents, maxDistance)
    if (hit === null) return null

    const worldPoint = hit.point.clone().applyMatrix4(obs.worldMatrix)
    const worldNormal = hit.normal.clone().transformDirection(obs.worldMatrix).normalize()
    const worldDist = worldOrigin.distanceTo(worldPoint)
    if (worldDist > maxDistance) return null

    return {
      hit: true,
      distance: worldDist,
      point: worldPoint,
      normal: worldNormal,
      obstacleId: obs.definition.obstacleId
    }
  }

  private intersect_local_box (
    origin: Vector3,
    dir: Vector3,
    half: Vector3,
    maxDistance: number
  ): { distance: number, point: Vector3, normal: Vector3 } | null {
    const box = new Box3(half.clone().negate(), half)
    if (box.containsPoint(origin)) {
      return {
        distance: 0,
        point: origin.clone(),
        normal: new Vector3(0, 1, 0)
      }
    }

    let tmin = 0
    let tmax = maxDistance
    const hitNormal = new Vector3(0, 1, 0)

    const axes: Array<'x' | 'y' | 'z'> = ['x', 'y', 'z']
    for (const axis of axes) {
      const invD = Math.abs(dir[axis]) > 1e-10 ? 1 / dir[axis] : Infinity
      const minB = -half[axis]
      const maxB = half[axis]

      if (!Number.isFinite(invD)) {
        if (origin[axis] < minB || origin[axis] > maxB) {
          return null
        }
        continue
      }

      let t1 = (minB - origin[axis]) * invD
      let t2 = (maxB - origin[axis]) * invD
      let sign = -1
      if (t1 > t2) {
        const tmp = t1
        t1 = t2
        t2 = tmp
        sign = 1
      }

      if (t1 > tmin) {
        tmin = t1
        hitNormal.set(
          axis === 'x' ? sign : 0,
          axis === 'y' ? sign : 0,
          axis === 'z' ? sign : 0
        )
      }
      if (t2 < tmax) {
        tmax = t2
      }
      if (tmin > tmax) {
        return null
      }
    }

    if (tmin < 0 || tmin > maxDistance) {
      return null
    }

    return {
      distance: tmin,
      point: origin.clone().addScaledVector(dir, tmin),
      normal: hitNormal
    }
  }
}
