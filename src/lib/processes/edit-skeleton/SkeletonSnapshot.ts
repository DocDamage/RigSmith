import { type Skeleton } from 'three'
import { type MixamoMarkers } from './MixamoMarkerRigSolver.ts'

export type Vec3Tuple = [number, number, number]
export type QuatTuple = [number, number, number, number]

/** A bone's local transform as plain data (storable, comparable as JSON). */
export interface BoneTransformSnapshot {
  name: string
  position: Vec3Tuple
  quaternion: QuatTuple
  scale: Vec3Tuple
}

export function capture_bone_transforms (skeleton: Skeleton): BoneTransformSnapshot[] {
  return skeleton.bones.map((bone) => ({
    name: bone.name,
    position: bone.position.toArray() as Vec3Tuple,
    quaternion: bone.quaternion.toArray() as QuatTuple,
    scale: bone.scale.toArray() as Vec3Tuple
  }))
}

/** Applies saved transforms by bone name; bones that aren't in the snapshot are left alone. */
export function apply_bone_transforms (skeleton: Skeleton, transforms: BoneTransformSnapshot[]): void {
  const bones_by_name = new Map(skeleton.bones.map((bone) => [bone.name, bone]))
  for (const saved of transforms) {
    const bone = bones_by_name.get(saved.name)
    if (bone === undefined) continue
    bone.position.fromArray(saved.position)
    bone.quaternion.fromArray(saved.quaternion)
    bone.scale.fromArray(saved.scale)
  }
  skeleton.bones[0]?.updateWorldMatrix(true, true)
}

export function capture_marker_positions (markers: MixamoMarkers | null): Record<string, Vec3Tuple> | null {
  if (markers === null) return null
  return Object.fromEntries(Object.entries(markers).map(([key, value]) => [key, value.toArray() as Vec3Tuple]))
}
