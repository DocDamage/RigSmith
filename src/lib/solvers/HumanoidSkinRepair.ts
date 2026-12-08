import { MathUtils, Vector3, type SkinnedMesh } from 'three'
import { Utility } from '../Utilities.ts'

/** glTF puts mesh-node extras on the group when it splits a mesh into material primitives. */
export function inherit_automatic_skin_metadata (mesh: SkinnedMesh): void {
  for (let owner = mesh.parent; owner !== null; owner = owner.parent) {
    if (typeof owner.userData.geometry_index !== 'number') continue
    for (const key of ['geometry_index', 'rigsmith_manual_weights', 'rigsmith_skin_repaired']) {
      mesh.userData[key] ??= owner.userData[key]
    }
    return
  }
}

/** Keep face parts together and prevent unsupported finger joints from stretching a hand. */
export function repair_automatic_humanoid_skin (mesh: SkinnedMesh): void {
  if (mesh.userData.rigsmith_skin_repaired === true || mesh.userData.rigsmith_manual_weights === true) return

  const geometry = mesh.geometry
  const position = geometry.getAttribute('position')
  const joints = geometry.getAttribute('skinIndex')
  const weights = geometry.getAttribute('skinWeight')
  if (position === undefined || joints === undefined || weights === undefined) return

  const bones = mesh.skeleton.bones
  const bone_index = new Map(bones.map((bone, index) => [bone, index]))
  const named = new Map(bones.map((bone, index) => [bone.name, index]))
  const head = named.get('head')
  const neck = named.get('neck_01')
  if (head === undefined || neck === undefined) return

  const from_bind_space = mesh.bindMatrix.clone().invert()
  const bind_positions = mesh.skeleton.boneInverses.map(inverse =>
    new Vector3().setFromMatrixPosition(from_bind_space.clone().multiply(inverse.clone().invert())))
  const head_axis = bind_positions[head].clone().sub(bind_positions[neck])
  const head_length = head_axis.length()
  head_axis.normalize()
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
  const count = geometry.index?.count ?? position.count
  const groups = geometry.groups.length > 0 ? geometry.groups : [{ start: 0, count, materialIndex: 0 }]
  const vertex_at = (index: number): number => geometry.index?.getX(index) ?? index
  const point = new Vector3()
  let changed = false

  for (const group of groups) {
    const name = (materials[group.materialIndex ?? 0]?.name ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    const facial_part = /\b(?:eye(?:s|lash(?:es)?|lid(?:s)?)?|lash(?:es)?|teeth|tongue)\b/.test(name.replace(/_/g, ' '))
    const face = /\b(?:head|face)\b/.test(name.replace(/_/g, ' '))
    if (!facial_part && !face) continue
    for (let i = group.start; i < group.start + group.count; i++) {
      const vertex = vertex_at(i)
      const distance = point.fromBufferAttribute(position, vertex).sub(bind_positions[neck]).dot(head_axis)
      if (!facial_part && (head_length < 1e-5 || distance <= head_length * 0.35)) continue
      const head_weight = facial_part ? 1 : MathUtils.smoothstep(distance, head_length * 0.35, head_length * 0.65)
      joints.setXYZW(vertex, head, head_weight < 1 ? neck : 0, 0, 0)
      weights.setXYZW(vertex, head_weight, 1 - head_weight, 0, 0)
      changed = true
    }
  }

  const fingers = new Map<number, { hand: number, start: Vector3, direction: Vector3, length: number, radius: number }>()
  bones.forEach((bone, index) => {
    const side = /^(?:thumb|index|middle|ring|pinky)_0[1-3]_([lr])$/.exec(bone.name)?.[1]
    if (side === undefined) return
    const hand = named.get(`hand_${side}`)
    const elbow = named.get(`lowerarm_${side}`)
    const child = Utility.primary_child_bone(bone)
    const next = child === undefined ? undefined : bone_index.get(child)
    if (hand === undefined || elbow === undefined || next === undefined) return
    const start = bind_positions[index]
    const direction = bind_positions[next].clone().sub(start)
    const length = direction.length()
    if (length <= 1e-5) return
    const radius = bind_positions[hand].distanceTo(bind_positions[elbow]) * 0.10
    fingers.set(index, { hand, start, direction: direction.normalize(), length, radius })
  })

  const samples = new Map<number, { weighted: number, supported: number }>()
  const visited = new Uint8Array(position.count)
  const offset = new Vector3()
  for (let i = 0; i < count; i++) {
    const vertex = vertex_at(i)
    if (visited[vertex] !== 0) continue
    visited[vertex] = 1
    for (let slot = 0; slot < 4; slot++) {
      const finger = fingers.get(joints.getComponent(vertex, slot))
      const weight = weights.getComponent(vertex, slot)
      if (finger === undefined || weight <= 0) continue
      const sample = samples.get(finger.hand) ?? { weighted: 0, supported: 0 }
      sample.weighted += weight
      offset.fromBufferAttribute(position, vertex).sub(finger.start)
      const along = MathUtils.clamp(offset.dot(finger.direction), 0, finger.length)
      if (offset.addScaledVector(finger.direction, -along).lengthSq() <= finger.radius ** 2) sample.supported += weight
      samples.set(finger.hand, sample)
    }
  }

  const unsupported = new Set(Array.from(samples)
    .filter(([, sample]) => sample.weighted >= 8 && sample.supported < sample.weighted * 0.35)
    .map(([hand]) => hand))
  if (unsupported.size > 0) {
    const corrected_joints = [0, 0, 0, 0]
    const corrected_weights = [0, 0, 0, 0]
    for (let vertex = 0; vertex < visited.length; vertex++) {
      if (visited[vertex] === 0) continue
      let remapped = false
      corrected_joints.fill(0)
      corrected_weights.fill(0)
      for (let slot = 0; slot < 4; slot++) {
        const weight = weights.getComponent(vertex, slot)
        if (weight <= 0) continue
        const index = joints.getComponent(vertex, slot)
        const hand = fingers.get(index)?.hand
        const replacement = hand !== undefined && unsupported.has(hand) ? hand : index
        remapped ||= index !== replacement
        const existing = corrected_joints.indexOf(replacement)
        const dest = existing === -1 ? corrected_weights.indexOf(0) : existing
        corrected_joints[dest] = replacement
        corrected_weights[dest] += weight
      }
      if (!remapped) continue
      joints.setXYZW(vertex, corrected_joints[0], corrected_joints[1], corrected_joints[2], corrected_joints[3])
      weights.setXYZW(vertex, corrected_weights[0], corrected_weights[1], corrected_weights[2], corrected_weights[3])
      changed = true
    }
  }
  if (changed) {
    joints.needsUpdate = true
    weights.needsUpdate = true
  }
  mesh.userData.rigsmith_skin_repaired = true
}
