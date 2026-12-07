import { Quaternion, Vector3 } from 'three'
import { type TestScenarioObstacle } from '../project/ProjectSchema.ts'
import {
  type CharacterMoveResult,
  type RaycastHit,
  type SphereSweepHit,
  WorldCollisionBackend,
  type WorldQueryProvider
} from './WorldCollisionBackend.ts'

/**
 * Adapter around `@dimforge/rapier3d-compat` implementing WorldQueryProvider.
 *
 * Known Rapier constraints accounted for by this adapter and the combat layer:
 * - Rapier's `castShape` moves linearly; rotating weapon swings MUST be subdivided
 *   by the caller (`MeleeTraceEvaluator`) into multiple short linear substeps.
 * - Rapier's `KinematicCharacterController` resolves translational movement, not
 *   rotational character sweeps.
 * - Falls back cleanly to `WorldCollisionBackend` if WASM has not been initialized.
 */
export class RapierWorldAdapter implements WorldQueryProvider {
  private readonly fallback: WorldCollisionBackend
  private rapierModule: typeof import('@dimforge/rapier3d-compat') | null = null
  private rapierWorld: import('@dimforge/rapier3d-compat').World | null = null
  private readonly colliderToObstacleId = new Map<number, string>()
  private readonly obstacleBodies = new Map<string, {
    body: import('@dimforge/rapier3d-compat').RigidBody
    obstacle: TestScenarioObstacle
  }>()

  constructor (obstacles: TestScenarioObstacle[] = []) {
    this.fallback = new WorldCollisionBackend(obstacles)
  }

  public is_rapier_active (): boolean {
    return this.rapierModule !== null && this.rapierWorld !== null
  }

  public async initialize_rapier (): Promise<boolean> {
    try {
      const RAPIER = await import('@dimforge/rapier3d-compat')
      await RAPIER.init()
      this.rapierModule = RAPIER
      this.rebuild_rapier_world()
      return true
    } catch {
      this.rapierModule = null
      this.rapierWorld = null
      return false
    }
  }

  public set_obstacles (obstacles: TestScenarioObstacle[]): void {
    this.fallback.set_obstacles(obstacles)
    if (this.rapierModule !== null) {
      this.rebuild_rapier_world()
    }
  }

  public reset_obstacles (): void {
    this.fallback.reset_obstacles()
    if (this.rapierModule !== null) {
      this.rebuild_rapier_world()
    }
  }

  public step (dt: number): void {
    this.fallback.step(dt)
    if (this.rapierWorld !== null) {
      for (const { body, obstacle } of this.obstacleBodies.values()) {
        const t = this.fallback.get_obstacle_transform(obstacle.obstacleId)
        if (t !== null) {
          body.setNextKinematicTranslation({ x: t.position.x, y: t.position.y, z: t.position.z })
        }
      }
      this.rapierWorld.timestep = dt
      this.rapierWorld.step()
    }
  }

  public get_obstacle_transform (obstacleId: string): { position: Vector3, rotation: Quaternion } | null {
    return this.fallback.get_obstacle_transform(obstacleId)
  }

  public raycast (origin: Vector3, direction: Vector3, maxDistance: number): RaycastHit {
    if (this.rapierModule === null || this.rapierWorld === null) {
      return this.fallback.raycast(origin, direction, maxDistance)
    }
    const dir = direction.clone().normalize()
    const ray = new this.rapierModule.Ray(
      { x: origin.x, y: origin.y, z: origin.z },
      { x: dir.x, y: dir.y, z: dir.z }
    )
    const hit = this.rapierWorld.castRayAndGetNormal(ray, maxDistance, true)
    if (hit === null) {
      return {
        hit: false,
        distance: maxDistance,
        point: origin.clone().addScaledVector(dir, maxDistance),
        normal: new Vector3(0, 1, 0),
        obstacleId: null
      }
    }
    const point = origin.clone().addScaledVector(dir, hit.timeOfImpact)
    return {
      hit: true,
      distance: hit.timeOfImpact,
      point,
      normal: new Vector3(hit.normal.x, hit.normal.y, hit.normal.z).normalize(),
      obstacleId: this.colliderToObstacleId.get(hit.collider.handle) ?? null
    }
  }

  public sweep_sphere (start: Vector3, end: Vector3, radius: number): SphereSweepHit {
    if (this.rapierModule === null || this.rapierWorld === null) {
      return this.fallback.sweep_sphere(start, end, radius)
    }
    const delta = new Vector3().subVectors(end, start)
    const len = delta.length()
    if (len < 1e-8) {
      return this.fallback.sweep_sphere(start, end, radius)
    }
    const dir = delta.clone().divideScalar(len)
    const shape = new this.rapierModule.Ball(radius)
    const hit = this.rapierWorld.castShape(
      { x: start.x, y: start.y, z: start.z },
      { x: 0, y: 0, z: 0, w: 1 },
      { x: dir.x, y: dir.y, z: dir.z },
      shape,
      0,
      len,
      true
    )
    if (hit === null) {
      return { hit: false, toi: 1, point: end.clone(), normal: new Vector3(0, 1, 0), obstacleId: null }
    }
    return {
      hit: true,
      toi: Math.max(0, Math.min(1, hit.time_of_impact / len)),
      point: new Vector3(hit.witness1.x, hit.witness1.y, hit.witness1.z),
      normal: new Vector3(hit.normal1.x, hit.normal1.y, hit.normal1.z).normalize(),
      obstacleId: this.colliderToObstacleId.get(hit.collider.handle) ?? null
    }
  }

  public move_character (
    position: Vector3,
    desiredDelta: Vector3,
    radius: number,
    height: number,
    stepHeight: number
  ): CharacterMoveResult {
    return this.fallback.move_character(position, desiredDelta, radius, height, stepHeight)
  }

  private rebuild_rapier_world (): void {
    const RAPIER = this.rapierModule
    if (RAPIER === null) return

    this.rapierWorld = new RAPIER.World({ x: 0, y: -9.81, z: 0 })
    this.colliderToObstacleId.clear()
    this.obstacleBodies.clear()

    for (const obsState of this.fallback.get_obstacles()) {
      const def = obsState.definition
      const isMoving = def.movingVelocity !== undefined &&
        (def.movingVelocity[0] !== 0 || def.movingVelocity[1] !== 0 || def.movingVelocity[2] !== 0)

      const rbDesc = isMoving
        ? RAPIER.RigidBodyDesc.kinematicPositionBased()
        : RAPIER.RigidBodyDesc.fixed()

      rbDesc.setTranslation(obsState.currentPosition.x, obsState.currentPosition.y, obsState.currentPosition.z)
      rbDesc.setRotation({
        x: obsState.rotationQuat.x,
        y: obsState.rotationQuat.y,
        z: obsState.rotationQuat.z,
        w: obsState.rotationQuat.w
      })

      const body = this.rapierWorld.createRigidBody(rbDesc)
      const colDesc = RAPIER.ColliderDesc.cuboid(
        obsState.halfExtents.x,
        obsState.halfExtents.y,
        obsState.halfExtents.z
      )
      const collider = this.rapierWorld.createCollider(colDesc, body)
      this.colliderToObstacleId.set(collider.handle, def.obstacleId)
      this.obstacleBodies.set(def.obstacleId, { body, obstacle: def })
    }
  }
}
