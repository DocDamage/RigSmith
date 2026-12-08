import { type Bone, Vector3 } from 'three'

export function collider_outline (bone: Bone, start: Vector3, end: Vector3 | undefined, radius: number): Vector3[][] {
  const direction = end === undefined ? new Vector3(0, 1, 0) : end.clone().sub(start).normalize()
  if (direction.lengthSq() < 1e-6) direction.set(0, 1, 0)
  const a = Math.abs(direction.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 0, 1)
  a.addScaledVector(direction, -a.dot(direction)).normalize()
  const b = new Vector3().crossVectors(direction, a).normalize()
  const ring = (center: Vector3, u: Vector3, v: Vector3): Vector3[] =>
    Array.from({ length: 17 }, (_, index) => {
      const angle = 2 * Math.PI * index / 16
      return bone.localToWorld(center.clone().addScaledVector(u, Math.cos(angle) * radius)
        .addScaledVector(v, Math.sin(angle) * radius))
    })
  if (end === undefined) return [ring(start, a, b), ring(start, a, direction), ring(start, b, direction)]
  const sides = [a, b, a.clone().negate(), b.clone().negate()].map((axis) => [
    bone.localToWorld(start.clone().addScaledVector(axis, radius)), bone.localToWorld(end.clone().addScaledVector(axis, radius))
  ])
  return [ring(start, a, b), ring(end, a, b), ...sides]
}
