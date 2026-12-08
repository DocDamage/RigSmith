import { describe, expect, it } from 'vitest'
import {
  BoxGeometry, Float32BufferAttribute, Group, Mesh, MeshStandardMaterial,
  PlaneGeometry, Skeleton, SkinnedMesh, Bone
} from 'three'
import { MeshAutoOptimizer } from './MeshAutoOptimizer.ts'
import { ModelCleanupUtility } from './ModelCleanupUtility.ts'

describe('dense Meshy import preparation', () => {
  it('counts indexed triangle faces correctly instead of dividing vertex count by 3', () => {
    const indexed = new PlaneGeometry(1, 1, 2, 2)
    const nonIndexed = indexed.toNonIndexed()
    const a = ModelCleanupUtility.calculate_mesh_metrics([indexed])
    const b = ModelCleanupUtility.calculate_mesh_metrics([nonIndexed])
    expect(a.triangle_count).toBe(8)
    expect(b.triangle_count).toBe(8)
    expect(a.vertex_count).toBe(9)
    expect(b.vertex_count).toBe(24)
  })

  it('simplifies a dense unrigged textured geometry without discarding its UVs or normals', async () => {
    const geo = new PlaneGeometry(10, 10, 64, 64)
    const mat = new MeshStandardMaterial()
    const mesh = new Mesh(geo, mat)
    mesh.name = 'MeshyBody'
    const root = new Group()
    root.add(mesh)
    const originalTriangles = Math.floor(geo.getIndex()!.count / 3)

    const report = await MeshAutoOptimizer.optimize_scene(root, {
      autoThresholdTriangles: 1000,
      targetTriangles: 1500
    })

    expect(report.beforeTriangles).toBe(originalTriangles)
    expect(report.afterTriangles).toBeLessThan(originalTriangles)
    expect(report.optimizedMeshes).toBe(1)
    expect(mesh.material).toBe(mat)
    expect(mesh.geometry.getAttribute('uv')).toBeDefined()
    expect(mesh.geometry.getAttribute('normal')).toBeDefined()
    expect(mesh.geometry.getIndex()?.count).toBe(report.afterTriangles * 3)
    expect(geo.getIndex()?.count).toBe(originalTriangles * 3)
  })

  it('handles nonindexed dense triangles without over-removing welded vertices', async () => {
    const geometry = new PlaneGeometry(10, 10, 48, 48).toNonIndexed()
    const originalFaceCount = Math.floor(geometry.getAttribute('position').count / 3)
    const mesh = new Mesh(geometry, new MeshStandardMaterial())
    mesh.name = 'MeshyNonIndexed'
    const root = new Group()
    root.add(mesh)
    const result = await MeshAutoOptimizer.optimize_scene(root, {
      autoThresholdTriangles: 1000, targetTriangles: 1200
    })
    expect(result.beforeTriangles).toBe(originalFaceCount)
    expect(result.afterTriangles).toBeLessThan(originalFaceCount)
    expect(mesh.geometry.getAttribute('uv')).toBeDefined()
    expect(mesh.geometry.getIndex()).not.toBeNull()
  })

  it('does not auto-reduce skinned or multi-material objects', async () => {
    const rig = new Bone()
    rig.name = 'root'
    const skel = new Skeleton([rig])
    const skinGeo = new BoxGeometry(1, 1, 1)
    skinGeo.setAttribute('skinIndex', new Float32BufferAttribute(
      Array.from({ length: skinGeo.getAttribute('position').count * 4 }, () => 0), 4
    ))
    const weights = new Float32Array(skinGeo.getAttribute('position').count * 4)
    for (let i = 0; i < weights.length; i += 4) weights[i] = 1
    skinGeo.setAttribute('skinWeight', new Float32BufferAttribute(weights, 4))
    const skinned = new SkinnedMesh(skinGeo, new MeshStandardMaterial())
    skinned.bind(skel)
    const multiGeo = new PlaneGeometry(2, 2, 64, 64)
    const multi = new Mesh(multiGeo, [new MeshStandardMaterial(), new MeshStandardMaterial()])
    const root = new Group()
    root.add(skinned, multi)
    const oldSkinned = skinned.geometry
    const oldMulti = multi.geometry

    const report = await MeshAutoOptimizer.optimize_scene(root, {
      autoThresholdTriangles: 1, targetTriangles: 1000
    })
    expect(report.optimizedMeshes).toBe(0)
    expect(skinned.geometry).toBe(oldSkinned)
    expect(multi.geometry).toBe(oldMulti)
    expect(report.skipped.length).toBeGreaterThan(0)
  })
})
