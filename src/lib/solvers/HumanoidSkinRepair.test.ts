import { Bone, BufferGeometry, Float32BufferAttribute, MeshBasicMaterial, Skeleton, SkinnedMesh, Uint16BufferAttribute } from 'three'
import { describe, expect, it } from 'vitest'
import { repair_automatic_humanoid_skin } from './HumanoidSkinRepair.ts'

function mesh_with_finger (finger_surface_y: number): SkinnedMesh {
  const root = new Bone()
  const neck = new Bone()
  neck.name = 'neck_01'
  neck.position.y = 1.4
  const head = new Bone()
  head.name = 'head'
  head.position.y = 0.16
  root.add(neck)
  neck.add(head)
  const elbow = new Bone()
  elbow.name = 'lowerarm_l'
  const palm = new Bone()
  palm.name = 'hand_l'
  palm.position.x = 0.24
  const finger = new Bone()
  finger.name = 'index_01_l'
  finger.position.x = 0.08
  const tip = new Bone()
  tip.position.x = 0.04
  root.add(elbow)
  elbow.add(palm)
  palm.add(finger)
  finger.add(tip)

  const geometry = new BufferGeometry()
  const positions = [0, 1.55, 0]
  const indices = [1, 0, 0, 0]
  const weights = [1, 0, 0, 0]
  for (let vertex = 0; vertex < 12; vertex++) {
    positions.push(0.32 + vertex * 0.003, finger_surface_y, 0)
    indices.push(5, 0, 0, 0)
    weights.push(1, 0, 0, 0)
  }
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geometry.setAttribute('skinIndex', new Uint16BufferAttribute(indices, 4))
  geometry.setAttribute('skinWeight', new Float32BufferAttribute(weights, 4))
  geometry.addGroup(0, 1, 0)
  geometry.addGroup(1, 12, 1)
  const mesh = new SkinnedMesh(geometry, [
    new MeshBasicMaterial({ name: 'M11_TeethAndTongue' }), new MeshBasicMaterial({ name: 'glove' })
  ])
  mesh.add(root)
  mesh.updateMatrixWorld(true)
  mesh.bind(new Skeleton([root, neck, head, elbow, palm, finger, tip]))
  return mesh
}

describe('automatic humanoid skin repair', () => {
  it('keeps the teeth on the head and transfers unsupported finger weights to the wrist', () => {
    const mesh = mesh_with_finger(0.06)
    repair_automatic_humanoid_skin(mesh)
    const indices = mesh.geometry.getAttribute('skinIndex')
    expect(indices.getX(0)).toBe(2)
    expect(indices.getX(1)).toBe(4)
  })

  it('keeps finger articulation when the geometry follows the finger bones', () => {
    const mesh = mesh_with_finger(0.009)
    repair_automatic_humanoid_skin(mesh)
    expect(mesh.geometry.getAttribute('skinIndex').getX(1)).toBe(5)
  })
})
