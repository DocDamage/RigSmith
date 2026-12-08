import { Bone, BufferAttribute, BufferGeometry, type InterleavedBufferAttribute, Object3D } from 'three'
import { type SkeletonType } from '../enums/SkeletonType.ts'
import SkinningAlgorithm from './SkinningAlgorithm.ts'

/*
 * Everything the automatic skin-weight solver needs, in a form that can cross into a Web
 * Worker (structured clone, typed arrays transferred), plus the kernel that rebuilds the
 * three.js objects on the other side and runs the unchanged SkinningAlgorithm.
 *
 * The rebuilt hierarchy reproduces the source exactly — same node order, same non-bone
 * children, same ancestor chain and per-node transforms — so world matrices come out
 * bit-for-bit identical and the worker returns the same weights as the main thread would.
 */

export interface SerializedNode {
  name: string
  is_bone: boolean
  /** Index of the parent in the node list; -1 for the topmost ancestor. */
  parent: number
  matrix_auto_update: boolean
  position: [number, number, number]
  quaternion: [number, number, number, number]
  scale: [number, number, number]
  matrix: number[]
}

export interface SerializedGeometry {
  position: Float64Array
  normal: Float64Array | null
  index: Uint32Array | null
}

export interface SkinWeightJobInput {
  skeleton_type: SkeletonType
  use_head_weight_correction: boolean
  preview_plane_height: number
  /** Ancestors of the root bone (top first), then the root bone's subtree in traverse order. */
  nodes: SerializedNode[]
  /** Index in `nodes` of the bone the solver treats as the hierarchy root. */
  root_index: number
  geometries: SerializedGeometry[]
}

export interface SkinWeightResult {
  skin_indices: number[]
  skin_weights: number[]
}

function serialize_node (node: Object3D, parent: number): SerializedNode {
  return {
    name: node.name,
    is_bone: (node as Bone).isBone === true,
    parent,
    matrix_auto_update: node.matrixAutoUpdate,
    position: [node.position.x, node.position.y, node.position.z],
    quaternion: [node.quaternion.x, node.quaternion.y, node.quaternion.z, node.quaternion.w],
    scale: [node.scale.x, node.scale.y, node.scale.z],
    matrix: node.matrix.toArray()
  }
}

/** Serializes the root bone, its whole subtree, and the chain of ancestors above it. */
export function serialize_hierarchy (root_bone: Object3D): { nodes: SerializedNode[], root_index: number } {
  const ancestors: Object3D[] = []
  for (let parent = root_bone.parent; parent !== null; parent = parent.parent) {
    ancestors.unshift(parent)
  }

  const nodes: SerializedNode[] = []
  const index_of = new Map<Object3D, number>()
  ancestors.forEach((ancestor, i) => {
    index_of.set(ancestor, i)
    nodes.push(serialize_node(ancestor, i - 1))
  })

  root_bone.traverse((node) => {
    const parent = node.parent !== null ? (index_of.get(node.parent) ?? -1) : -1
    index_of.set(node, nodes.length)
    nodes.push(serialize_node(node, parent))
  })

  return { nodes, root_index: ancestors.length }
}

/**
 * Copies an attribute the way the solver reads it (getX/getY/getZ, so normalized and
 * interleaved attributes come out as the same numbers). Float64 keeps those numbers exact.
 */
function attribute_to_float64 (attribute: BufferAttribute | InterleavedBufferAttribute): Float64Array {
  const out = new Float64Array(attribute.count * 3)
  for (let i = 0; i < attribute.count; i++) {
    out[i * 3] = attribute.getX(i)
    out[i * 3 + 1] = attribute.getY(i)
    out[i * 3 + 2] = attribute.getZ(i)
  }
  return out
}

export function serialize_geometry (geometry: BufferGeometry): SerializedGeometry {
  const position = geometry.getAttribute('position')
  const normal = geometry.getAttribute('normal') as typeof position | undefined
  return {
    position: attribute_to_float64(position),
    normal: normal !== undefined ? attribute_to_float64(normal) : null,
    index: geometry.index !== null ? Uint32Array.from(geometry.index.array as ArrayLike<number>) : null
  }
}

function rebuild_hierarchy (nodes: SerializedNode[]): Object3D[] {
  const objects: Object3D[] = []
  for (const data of nodes) {
    const node = data.is_bone ? new Bone() : new Object3D()
    node.name = data.name
    node.matrixAutoUpdate = data.matrix_auto_update
    node.position.fromArray(data.position)
    node.quaternion.fromArray(data.quaternion)
    node.scale.fromArray(data.scale)
    node.matrix.fromArray(data.matrix)
    if (data.parent >= 0) objects[data.parent].add(node)
    objects.push(node)
  }
  return objects
}

function rebuild_geometry (data: SerializedGeometry): BufferGeometry {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(data.position, 3))
  if (data.normal !== null) geometry.setAttribute('normal', new BufferAttribute(data.normal, 3))
  if (data.index !== null) geometry.setIndex(new BufferAttribute(data.index, 1))
  return geometry
}

/** Runs the automatic weight solver for every geometry. Pure: safe in a worker or on the main thread. */
export function run_skin_weight_job (input: SkinWeightJobInput): SkinWeightResult[] {
  const objects = rebuild_hierarchy(input.nodes)
  const algorithm = new SkinningAlgorithm(objects[input.root_index], input.skeleton_type)
  algorithm.set_head_weight_correction_enabled(input.use_head_weight_correction)
  algorithm.set_preview_plane_height(input.preview_plane_height)

  return input.geometries.map((geometry_data) => {
    algorithm.set_geometry(rebuild_geometry(geometry_data))
    const [skin_indices, skin_weights] = algorithm.calculate_indexes_and_weights()
    return { skin_indices, skin_weights }
  })
}
