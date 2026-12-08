import { type BufferAttribute, type InterleavedBufferAttribute, type Mesh, type Object3D } from 'three'

/** Vertex data of every mesh in a model, in `traverse()` order. */
export type ModelGeometrySnapshot = Array<{ position: Float32Array, normal: Float32Array | null }>

function mesh_children (root: Object3D): Mesh[] {
  // same filter as StepLoadModel.models_geometry_list(), which skinning reads from
  const meshes: Mesh[] = []
  root.traverse((child) => {
    if (child.type === 'Mesh') meshes.push(child as Mesh)
  })
  return meshes
}

function read_vec3_attribute (attribute: BufferAttribute | InterleavedBufferAttribute): Float32Array {
  // getX/Y/Z also handles interleaved and normalized attributes
  const values = new Float32Array(attribute.count * 3)
  for (let i = 0; i < attribute.count; i++) {
    values[i * 3] = attribute.getX(i)
    values[i * 3 + 1] = attribute.getY(i)
    values[i * 3 + 2] = attribute.getZ(i)
  }
  return values
}

function write_vec3_attribute (attribute: BufferAttribute | InterleavedBufferAttribute, values: Float32Array): void {
  for (let i = 0; i < attribute.count; i++) {
    attribute.setXYZ(i, values[i * 3], values[i * 3 + 1], values[i * 3 + 2])
  }
  attribute.needsUpdate = true
}

export function capture_model_geometry (root: Object3D): ModelGeometrySnapshot {
  return mesh_children(root).map((mesh) => {
    const normal = mesh.geometry.getAttribute('normal')
    return {
      position: read_vec3_attribute(mesh.geometry.getAttribute('position')),
      normal: normal === undefined ? null : read_vec3_attribute(normal)
    }
  })
}

/**
 * Puts saved vertex data back onto a freshly loaded copy of the same model. Returns false
 * (changing nothing) when the meshes don't line up, e.g. if the file was edited since.
 */
export function apply_model_geometry (root: Object3D, saved: ModelGeometrySnapshot): boolean {
  const meshes = mesh_children(root)
  const lines_up = meshes.length === saved.length && meshes.every((mesh, i) =>
    mesh.geometry.getAttribute('position').count * 3 === saved[i].position.length)
  if (!lines_up) return false

  meshes.forEach((mesh, i) => {
    write_vec3_attribute(mesh.geometry.getAttribute('position'), saved[i].position)
    const normal = mesh.geometry.getAttribute('normal')
    const saved_normal = saved[i].normal
    if (normal !== undefined && saved_normal !== null && saved_normal.length === normal.count * 3) {
      write_vec3_attribute(normal, saved_normal)
    }
    mesh.geometry.computeBoundingBox()
    mesh.geometry.computeBoundingSphere()
  })
  return true
}
