import { BufferAttribute, BufferGeometry, Float32BufferAttribute } from 'three'
import { SimplifyModifier } from 'three/addons/modifiers/SimplifyModifier.js'
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js'

export interface MeshRepairAttribute {
  name: string
  itemSize: number
  values: Float32Array
}
export interface MeshRepairRequest {
  id: string
  targetTriangles: number
  indices: Uint32Array | null
  attributes: MeshRepairAttribute[]
}
export interface MeshRepairResponse {
  id: string
  indices: Uint32Array
  attributes: MeshRepairAttribute[]
  triangleCount: number
}

/**
 * Serializable geometry job, safe to execute inside a Web Worker.
 * All attributes travel together so UVs, colors, normals and tangents stay
 * attached to the same vertices after simplification.
 */
export async function run_mesh_repair_kernel (request: MeshRepairRequest): Promise<MeshRepairResponse> {
  const geometry = new BufferGeometry()
  for (const attr of request.attributes) {
    geometry.setAttribute(attr.name, new Float32BufferAttribute(attr.values, attr.itemSize))
  }
  if (request.indices !== null) {
    geometry.setIndex(new BufferAttribute(request.indices, 1))
  }
  // Non-indexed Meshy geometry often repeats every vertex per face. Weld it first
  // so removal targets refer to true distinct vertices, not expanded triangles.
  const input = geometry.getIndex() === null ? mergeVertices(geometry) : geometry
  const position = input.getAttribute('position')
  if (position === undefined) throw new Error('Mesh repair requires position data.')
  const triangleCount = Math.floor((input.getIndex()?.count ?? position.count) / 3)
  const requested = Math.max(256, Math.min(triangleCount, Math.floor(request.targetTriangles)))
  const removedVertices = Math.max(0, Math.floor(position.count * (1 - requested / Math.max(1, triangleCount))))

  const simplified = requested < triangleCount
    ? await new SimplifyModifier().modify(input, removedVertices)
    : input
  const resultIndex = simplified.getIndex()
  if (resultIndex === null || resultIndex.count < 3) {
    throw new Error('Mesh simplification returned no triangles.')
  }
  const resultAttributes = Object.entries(simplified.attributes).map(([name, attr]) => {
    const values = new Float32Array(attr.count * attr.itemSize)
    for (let i = 0; i < attr.count; i++) {
      for (let component = 0; component < attr.itemSize; component++) {
        values[i * attr.itemSize + component] = attr.getComponent(i, component)
      }
    }
    return { name, itemSize: attr.itemSize, values }
  })
  return {
    id: request.id,
    indices: Uint32Array.from(resultIndex.array),
    attributes: resultAttributes,
    triangleCount: Math.floor(resultIndex.count / 3)
  }
}
