import {
  BufferAttribute, BufferGeometry, Float32BufferAttribute, Vector3, type Mesh, type Object3D, type SkinnedMesh
} from 'three'
import {
  run_mesh_repair_kernel, type MeshRepairRequest, type MeshRepairResponse
} from './MeshRepairKernel.ts'
import { type MeshRepairWorkerMessage } from './MeshRepairWorker.ts'

export interface MeshAutoOptimizationOptions {
  /** Do not touch models beneath this total triangle count. */
  autoThresholdTriangles?: number
  /** Soft target for the entire eligible (unrigged) scene. */
  targetTriangles?: number
  signal?: AbortSignal
  onProgress?: (completed: number, total: number) => void
}
export interface MeshAutoOptimizationReport {
  beforeTriangles: number
  afterTriangles: number
  optimizedMeshes: number
  skipped: string[]
  usedWorker: boolean
}

function count_triangles (geometry: BufferGeometry): number {
  return Math.floor((geometry.getIndex()?.count ?? geometry.getAttribute('position')?.count ?? 0) / 3)
}

function eligible_reason (mesh: Mesh): string | null {
  const geo = mesh.geometry
  if ((mesh as SkinnedMesh).isSkinnedMesh || geo.getAttribute('skinIndex') !== undefined ||
    geo.getAttribute('skinWeight') !== undefined) return 'existing skin / skeleton'
  if (Object.values(geo.morphAttributes).some((attrs) => attrs.length > 0)) return 'morph targets / shape keys'
  if (geo.groups.length > 1 || (Array.isArray(mesh.material) && mesh.material.length > 1)) {
    return 'multiple material groups (requires group-aware optimization)'
  }
  if (geo.getAttribute('position') === undefined) return 'missing positions'
  if (Object.values(geo.attributes).some((attr) => attr.normalized || attr.itemSize < 1 || attr.itemSize > 4)) {
    return 'normalized or unsupported vertex attributes'
  }
  return null
}

function serialize (geometry: BufferGeometry, id: string, targetTriangles: number): MeshRepairRequest {
  const attrs = Object.entries(geometry.attributes).map(([name, attr]) => {
    const values = new Float32Array(attr.count * attr.itemSize)
    for (let i = 0; i < attr.count; i++) {
      for (let k = 0; k < attr.itemSize; k++) {
        values[i * attr.itemSize + k] = attr.getComponent(i, k)
      }
    }
    return { name, itemSize: attr.itemSize, values }
  })
  return {
    id,
    targetTriangles,
    indices: geometry.index === null ? null : Uint32Array.from(geometry.index.array),
    attributes: attrs
  }
}

async function calculate_in_worker (job: MeshRepairRequest, signal?: AbortSignal): Promise<MeshRepairResponse> {
  if (signal?.aborted) throw new Error('Mesh repair cancelled.')
  if (typeof Worker === 'undefined') return await run_mesh_repair_kernel(job)
  return await new Promise<MeshRepairResponse>((resolve, reject) => {
    const worker = new Worker(new URL('./MeshRepairWorker.ts', import.meta.url), { type: 'module' })
    const onAbort = (): void => {
      cleanup()
      worker.terminate()
      reject(new Error('Mesh repair cancelled.'))
    }
    const cleanup = (): void => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
    }
    const timeout = setTimeout(() => {
      cleanup()
      worker.terminate()
      reject(new Error('Mesh repair worker timed out.'))
    }, 120_000)
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.addEventListener('error', (e) => {
      cleanup()
      worker.terminate()
      reject(new Error(e.message || 'Mesh repair worker failed.'))
    })
    worker.addEventListener('message', (e: MessageEvent<MeshRepairWorkerMessage>) => {
      if (e.data.id !== job.id) return
      cleanup()
      worker.terminate()
      if (e.data.ok) resolve(e.data.result)
      else reject(new Error(e.data.error))
    })
    worker.postMessage(job)
  })
}

function make_geometry (old: BufferGeometry, result: MeshRepairResponse): BufferGeometry {
  const next = new BufferGeometry()
  next.name = old.name
  for (const attr of result.attributes) {
    next.setAttribute(attr.name, new Float32BufferAttribute(attr.values, attr.itemSize))
  }
  next.setIndex(new BufferAttribute(result.indices, 1))
  if (old.groups.length === 1) next.addGroup(0, result.indices.length, old.groups[0].materialIndex)
  next.computeBoundingBox()
  next.computeBoundingSphere()
  return next
}

function preserves_bounds (original: BufferGeometry, optimized: BufferGeometry): boolean {
  original.computeBoundingBox()
  optimized.computeBoundingBox()
  const a = original.boundingBox
  const b = optimized.boundingBox
  if (a === null || b === null) return false
  const aSize = a.getSize(new Vector3())
  const bSize = b.getSize(new Vector3())
  for (const axis of ['x', 'y', 'z'] as const) {
    if (aSize[axis] > 1e-5 && Math.abs(aSize[axis] - bSize[axis]) / aSize[axis] > 0.035) return false
  }
  return true
}

/**
 * First-stage automatic reducer for dense unrigged imported meshes.
 * Never changes source geometry, existing rigs, morphs, or multi-material topology;
 * apply only when the result passes structure and silhouette checks.
 */
export class MeshAutoOptimizer {
  public static async optimize_scene (
    root: Object3D,
    options: MeshAutoOptimizationOptions = {}
  ): Promise<MeshAutoOptimizationReport> {
    const meshes: Mesh[] = []
    root.traverse((child) => {
      if ((child as Mesh).isMesh) meshes.push(child as Mesh)
    })
    const beforeTriangles = meshes.reduce((sum, mesh) => sum + count_triangles(mesh.geometry), 0)
    const report: MeshAutoOptimizationReport = {
      beforeTriangles, afterTriangles: beforeTriangles, optimizedMeshes: 0,
      skipped: [], usedWorker: typeof Worker !== 'undefined'
    }
    if (beforeTriangles < (options.autoThresholdTriangles ?? 75_000)) return report
    const eligible = meshes.filter((mesh) => eligible_reason(mesh) === null)
    for (const mesh of meshes) {
      const reason = eligible_reason(mesh)
      if (reason !== null && count_triangles(mesh.geometry) > 1000) {
        report.skipped.push((mesh.name || 'mesh' + meshes.indexOf(mesh)) + ': ' + reason)
      }
    }
    const eligibleTriangles = eligible.reduce((n, mesh) => n + count_triangles(mesh.geometry), 0)
    const target = Math.max(1000, options.targetTriangles ?? 40_000)
    const replacements = new Map<BufferGeometry, BufferGeometry>()
    let completed = 0

    for (const mesh of eligible) {
      if (options.signal?.aborted) break
      const original = mesh.geometry
      if (replacements.has(original)) {
        mesh.geometry = replacements.get(original)!
        report.optimizedMeshes++
        completed++
        options.onProgress?.(completed, eligible.length)
        continue
      }
      const before = count_triangles(original)
      const assigned = Math.max(256, Math.floor(before * target / Math.max(1, eligibleTriangles)))
      if (before <= assigned || before < 1500) {
        completed++
        options.onProgress?.(completed, eligible.length)
        continue
      }
      try {
        const job = serialize(original, 'mesh_' + completed, assigned)
        const result = await calculate_in_worker(job, options.signal)
        const next = make_geometry(original, result)
        const names = Object.keys(original.attributes).sort()
        const preserved = names.length === Object.keys(next.attributes).length &&
          names.every((name) => next.getAttribute(name)?.itemSize === original.getAttribute(name).itemSize)
        if (!preserved || !preserves_bounds(original, next) ||
            result.triangleCount > before * 0.9 || result.triangleCount < 1) {
          report.skipped.push((mesh.name || 'mesh') + ': no safe reduction was possible')
          next.dispose()
        } else {
          replacements.set(original, next)
          mesh.geometry = next
          report.optimizedMeshes++
        }
      } catch (err) {
        report.skipped.push((mesh.name || 'mesh') + ': ' +
          (err instanceof Error ? err.message : String(err)))
      }
      completed++
      options.onProgress?.(completed, eligible.length)
    }
    report.afterTriangles = meshes.reduce((sum, mesh) => sum + count_triangles(mesh.geometry), 0)
    return report
  }
}
