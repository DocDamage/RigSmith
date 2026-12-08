import { describe, expect, it, vi } from 'vitest'
import { Bone, BufferGeometry, CylinderGeometry, Float32BufferAttribute, Group, Mesh, Object3D, Vector3 } from 'three'
import { SkeletonType } from '../enums/SkeletonType.ts'
import SkinningAlgorithm from './SkinningAlgorithm.ts'
import { run_skin_weight_job, serialize_geometry, serialize_hierarchy, type SkinWeightJobInput } from './SkinWeightJob.ts'
import { SkinWeightJobSuperseded, SkinWeightWorkerClient } from './SkinWeightWorkerClient.ts'
import { WeightCalculator } from './WeightCalculator.ts'
import { WeightSmoother } from './WeightSmoother.ts'

/** A small humanoid-ish armature under a transformed parent, plus a non-bone child, like a real edit armature. */
function create_armature (): { armature: Object3D, root: Bone } {
  const armature = new Group()
  armature.name = 'Armature for skinning'
  armature.position.set(0.1, 0, -0.2)
  armature.rotation.set(0, 0.3, 0)
  armature.scale.setScalar(1.1)

  const make = (name: string, x: number, y: number, z: number, parent?: Object3D): Bone => {
    const bone = new Bone()
    bone.name = name
    bone.position.set(x, y, z)
    parent?.add(bone)
    return bone
  }
  const root = make('root', 0, 0, 0)
  armature.add(root)
  const pelvis = make('pelvis', 0, 1.0, 0, root)
  const spine = make('spine_01', 0, 0.25, 0, pelvis)
  const neck = make('neck_01', 0, 0.35, 0, spine)
  make('head', 0, 0.15, 0.02, neck)
  const upper_l = make('upperarm_l', 0.2, 0.3, 0, spine)
  const lower_l = make('lowerarm_l', 0.28, 0, 0, upper_l)
  make('hand_l', 0.25, 0, 0, lower_l)
  const thigh_l = make('thigh_l', 0.12, -0.05, 0, pelvis)
  const calf_l = make('calf_l', 0, -0.45, 0, thigh_l)
  make('foot_l', 0, -0.45, 0.05, calf_l)

  // non-bone helper under a bone: affects is_leaf_bone(), so the copy must keep it
  const helper = new Object3D()
  helper.name = 'helper'
  lower_l.add(helper)

  armature.updateMatrixWorld(true)
  return { armature, root }
}

function create_body_geometry (): BufferGeometry {
  const body = new CylinderGeometry(0.25, 0.2, 1.8, 24, 24)
  body.translate(0, 0.9, 0)
  return body
}

function create_job (geometries: BufferGeometry[]): { job: SkinWeightJobInput, root: Bone } {
  const { root } = create_armature()
  const { nodes, root_index } = serialize_hierarchy(root)
  return {
    root,
    job: {
      skeleton_type: SkeletonType.Human,
      use_head_weight_correction: true,
      preview_plane_height: 1.5,
      nodes,
      root_index,
      geometries: geometries.map(serialize_geometry)
    }
  }
}

describe('SkinWeightJob', () => {
  it('keeps the belt and lower leg assigned and blends both thighs at the inseam', () => {
    const { root } = create_armature()
    const pelvis = root.getObjectByName('pelvis') as Bone
    const left = root.getObjectByName('thigh_l') as Bone
    const right = left.clone()
    right.name = 'thigh_r'
    right.position.x *= -1
    pelvis.add(right)
    const belt = pelvis.getWorldPosition(pelvis.position.clone())
    const shin = root.getObjectByName('calf_l')!.getWorldPosition(belt.clone())
    const left_seam = root.localToWorld(new Vector3(0.004, 0.88, 0))
    const right_seam = root.localToWorld(new Vector3(-0.004, 0.88, 0))
    const geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute([
      ...belt.toArray(), ...shin.toArray(), ...left_seam.toArray(), ...right_seam.toArray()
    ], 3))
    const bones = [root, pelvis, left, right, root.getObjectByName('spine_01') as Bone]
    const solver = new WeightCalculator(bones, geometry, SkeletonType.Human)
    solver.initialize_caches()
    const indices: number[] = []
    const weights: number[] = []
    solver.calculate_median_bone_weights(indices, weights)
    expect(bones[indices[0]]).toBe(pelvis)
    expect(weights[0]).toBe(1)
    expect(bones[indices[4]]).toBe(left)
    expect(weights[4]).toBe(1)

    const influence = (vertex: number, bone: Bone): number => {
      const start = vertex * 4
      const slot = indices.slice(start, start + 4).findIndex(index => bones[index] === bone)
      return slot === -1 ? 0 : weights[start + slot]
    }
    for (const bone of [pelvis, left, right]) {
      const left_weight = influence(2, bone)
      const right_weight = influence(3, bone)
      expect(left_weight).toBeGreaterThan(0)
      expect(right_weight).toBeGreaterThan(0)
      expect(Math.abs(left_weight - right_weight)).toBeLessThan(0.1)
    }
  })

  it('smooths torso weights across shared corners in an unindexed mesh', () => {
    const { root } = create_armature()
    const pelvis = root.getObjectByName('pelvis') as Bone
    const spine = root.getObjectByName('spine_01') as Bone
    const geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute([
      0, 0, 0, 0, 1, 0, 1, 0, 0,
      1, 0, 0, 1, -1, 0, 2, -1, 0
    ], 3))
    const indices = [1, 2, 1, 1, 1, 1].flatMap(bone => [bone, 0, 0, 0])
    const weights = [1, 1, 1, 1, 1, 1].flatMap(weight => [weight, 0, 0, 0])
    new WeightSmoother(geometry, [root, pelvis, spine]).smooth_bone_weight_boundaries(indices, weights)

    expect(weights.slice(8, 12)).toEqual([0.5, 0.5, 0, 0])
    expect(weights.slice(12, 16)).toEqual(weights.slice(8, 12))
    expect(weights.slice(16, 20)).toEqual([0.75, 0.25, 0, 0])
  })

  it('serializes the ancestor chain and the full subtree, keeping traverse order', () => {
    const { root } = create_armature()
    const { nodes, root_index } = serialize_hierarchy(root)
    expect(root_index).toBe(1) // one ancestor: the armature group
    expect(nodes[0].parent).toBe(-1)
    expect(nodes[root_index].name).toBe('root')
    const names: string[] = []
    root.traverse((node) => names.push(node.name))
    expect(nodes.slice(root_index).map((n) => n.name)).toEqual(names)
    expect(nodes.find((n) => n.name === 'helper')?.is_bone).toBe(false)
  })

  it('produces exactly the weights the solver computes on the original objects', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'time').mockImplementation(() => {})
    vi.spyOn(console, 'timeEnd').mockImplementation(() => {})

    const geometry = create_body_geometry()
    const { job, root } = create_job([geometry])

    const direct = new SkinningAlgorithm(root, SkeletonType.Human)
    direct.set_head_weight_correction_enabled(true)
    direct.set_preview_plane_height(1.5)
    direct.set_geometry(geometry)
    const [expected_indices, expected_weights] = direct.calculate_indexes_and_weights()

    // structured clone is what postMessage does to the job on its way into the worker
    const [result] = run_skin_weight_job(structuredClone(job))

    expect(result.skin_indices).toEqual(expected_indices)
    expect(result.skin_weights).toEqual(expected_weights)
    expect(result.skin_indices.length).toBe(geometry.getAttribute('position').count * 4)
  })

  it('handles several geometries in one job', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { job } = create_job([create_body_geometry(), new Mesh(create_body_geometry()).geometry.clone().scale(0.5, 0.5, 0.5)])
    const results = run_skin_weight_job(job)
    expect(results).toHaveLength(2)
    expect(results[1].skin_weights.length).toBe(job.geometries[1].position.length / 3 * 4)
  })
})

describe('SkinWeightWorkerClient', () => {
  it('computes on the main thread when Web Workers are unavailable', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { job } = create_job([create_body_geometry()])
    const client = new SkinWeightWorkerClient()
    const results = await client.compute(job)
    expect(results).toEqual(run_skin_weight_job(job))
  })

  it('rejects an older job as superseded when a newer one starts', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { job } = create_job([create_body_geometry()])
    const client = new SkinWeightWorkerClient()
    const first = client.compute(job)
    const second = client.compute(job)
    await expect(first).rejects.toBeInstanceOf(SkinWeightJobSuperseded)
    await expect(second).resolves.toHaveLength(1)
  })

  it('cancels the fallback before it starts when called explicitly', async () => {
    const { job } = create_job([create_body_geometry()])
    const client = new SkinWeightWorkerClient()
    const result = client.compute(job)
    client.cancel_pending()
    await expect(result).rejects.toBeInstanceOf(SkinWeightJobSuperseded)
  })

  it('uses the worker when available and terminates a busy one on supersede', async () => {
    const posted: unknown[] = []
    const terminate = vi.fn()
    const listeners = new Map<string, (event: unknown) => void>()
    const fake_worker = {
      postMessage: (message: { job_id: number }) => { posted.push(message) },
      addEventListener: (type: string, fn: (event: unknown) => void) => { listeners.set(type, fn) },
      removeEventListener: (type: string) => { listeners.delete(type) },
      terminate
    }
    const original_worker = globalThis.Worker
    globalThis.Worker = class {} as unknown as typeof Worker
    try {
      const client = new SkinWeightWorkerClient(() => fake_worker as unknown as Worker)
      const { job } = create_job([create_body_geometry()])

      const first = client.compute(job)
      expect(posted).toHaveLength(1)
      const second = client.compute(job) // supersedes: busy worker is terminated
      await expect(first).rejects.toBeInstanceOf(SkinWeightJobSuperseded)
      expect(terminate).toHaveBeenCalledTimes(1)

      const fake_results = [{ skin_indices: [0, 0, 0, 0], skin_weights: [1, 0, 0, 0] }]
      listeners.get('message')?.({ data: { job_id: (posted[1] as { job_id: number }).job_id, ok: true, results: fake_results } })
      await expect(second).resolves.toEqual(fake_results)
    } finally {
      globalThis.Worker = original_worker
    }
  })
})
