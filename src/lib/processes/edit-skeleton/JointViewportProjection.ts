import { type PerspectiveCamera, Vector2, type Vector3 } from 'three'

/** Project a joint into the same client coordinates used by pointer events. */
export function project_joint_to_client (point: Vector3, camera: PerspectiveCamera, rect: DOMRect): Vector2 | null {
  if (rect.width <= 0 || rect.height <= 0) return null
  const projected = point.clone().project(camera)
  if (projected.z < -1 || projected.z > 1) return null
  return new Vector2(rect.left + (projected.x + 1) * rect.width / 2, rect.top + (1 - projected.y) * rect.height / 2)
}

export function joint_client_to_ndc (point: Vector2, rect: DOMRect): Vector2 {
  return new Vector2(2 * (point.x - rect.left) / rect.width - 1, 1 - 2 * (point.y - rect.top) / rect.height)
}
