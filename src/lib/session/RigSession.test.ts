import { describe, expect, it, vi } from 'vitest'
import { BufferGeometry, Float32BufferAttribute, Mesh, Scene } from 'three'
import { SkeletonType } from '../enums/SkeletonType.ts'
import { ProcessStep } from '../enums/ProcessStep.ts'
import { type ManualWeightOverrides } from '../processes/weight-painting/interfaces/ManualWeightOverrides.ts'
import {
  MemoryRigSessionBackend,
  RIG_SESSION_MAX_AGE_MS,
  RIG_SESSION_VERSION,
  type RigSessionRigState,
  RigSessionStore
} from './RigSessionStore.ts'
import { type LiveModelSource, RigSessionAutosave, type RigSessionHost } from './RigSessionAutosave.ts'
import { apply_model_geometry, capture_model_geometry } from '../processes/load-model/ModelGeometrySnapshot.ts'
import { describe_elapsed, RestoreSessionBanner } from './RestoreSessionBanner.ts'

function fake_file (name: string, bytes: number[], delay_ms = 0): File {
  const buffer = new Uint8Array(bytes).buffer
  return {
    name,
    type: 'model/gltf-binary',
    arrayBuffer: async () => {
      if (delay_ms > 0) await new Promise((resolve) => setTimeout(resolve, delay_ms))
      return buffer
    }
  } as unknown as File
}

function rig_state (x = 0): RigSessionRigState {
  return {
    skeleton_type: SkeletonType.Human,
    hand_skeleton_type: 'all-fingers',
    skeleton_scale: 1,
    bones: [{ name: 'pelvis', position: [x, 1, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] }],
    markers: { chin: [0, 1.6, 0] }
  }
}

class FakeHost implements RigSessionHost {
  public source: LiveModelSource | null = null
  public rig: RigSessionRigState | null = null
  public capture_rig_calls = 0
  public weight_revision = 0
  public weights: ManualWeightOverrides = new Map()
  get_weight_revision = (): number => this.weight_revision
  get_weight_overrides = (): ManualWeightOverrides => this.weights
  get_model_source = (): LiveModelSource | null => this.source
  get_display_name = (): string => 'hero'
  capture_geometry = (): Array<{ position: Float32Array, normal: Float32Array | null }> =>
    [{ position: new Float32Array([1, 2, 3]), normal: null }]

  capture_rig = (): RigSessionRigState | null => {
    this.capture_rig_calls++
    return this.rig
  }
}

function setup (): { backend: MemoryRigSessionBackend, store: RigSessionStore, host: FakeHost, autosave: RigSessionAutosave } {
  const backend = new MemoryRigSessionBackend()
  const store = new RigSessionStore(backend)
  const host = new FakeHost()
  let next_id = 1
  const autosave = new RigSessionAutosave(store, host, {
    now: () => 1_000_000,
    generate_session_id: () => `session-${next_id++}`
  })
  return { backend, store, host, autosave }
}

describe('RigSessionAutosave + RigSessionStore', () => {
  it('stores the source file, geometry and bones of one session and loads them back', async () => {
    const { store, host, autosave } = setup()
    host.source = { kind: 'file', file: fake_file('hero.glb', [7, 8, 9]) }
    autosave.model_loaded()
    host.rig = rig_state(0.25)
    autosave.editing_started()
    await autosave.flush()

    const draft = await store.load(1_000_000)
    expect(draft).not.toBeNull()
    expect(draft?.session_id).toBe('session-1')
    expect(draft?.display_name).toBe('hero')
    expect(draft?.source.kind).toBe('file')
    if (draft?.source.kind === 'file') {
      expect(draft.source.name).toBe('hero.glb')
      expect([...new Uint8Array(draft.source.buffer)]).toEqual([7, 8, 9])
    }
    expect(Array.from(draft?.geometry?.meshes[0].position ?? [])).toEqual([1, 2, 3])
    expect(draft?.rig?.bones[0].position).toEqual([0.25, 1, 0])
    expect(draft?.rig?.markers).toEqual({ chin: [0, 1.6, 0] })
  })

  it('only rewrites the rig when a bone actually moved', async () => {
    const { backend, host, autosave } = setup()
    host.source = { kind: 'reference', path: 'models/hero.glb' }
    autosave.model_loaded()
    host.rig = rig_state(0)
    const put = vi.spyOn(backend, 'put')

    autosave.save_rig_if_changed()
    autosave.save_rig_if_changed()
    autosave.save_rig_if_changed()
    await autosave.flush()
    expect(put.mock.calls.filter(([key]) => key === 'rig')).toHaveLength(1)

    host.rig = rig_state(0.5)
    autosave.save_rig_if_changed()
    await autosave.flush()
    expect(put.mock.calls.filter(([key]) => key === 'rig')).toHaveLength(2)
  })

  it('saves painted weights and the painting step even when the skeleton stayed still', async () => {
    const { store, host, autosave } = setup()
    host.source = { kind: 'reference', path: 'models/hero.glb' }
    autosave.model_loaded()
    host.rig = { ...rig_state(), step: ProcessStep.WeightPainting }
    autosave.editing_started()

    const influences = [{ bone_name: 'pelvis', weight: 1 }]
    host.weights.set(0, new Map([[2, influences]]))
    host.weight_revision++
    autosave.save_rig_if_changed()
    host.weights.clear() // a queued save already captured the stroke
    await autosave.flush()

    const { rig } = (await store.load(1_000_000))!
    expect(rig?.step).toBe(ProcessStep.WeightPainting)
    expect(rig?.weight_overrides?.get(0)?.get(2)).toEqual(influences)
  })

  it('never pairs a model with bones saved for an earlier model', async () => {
    const { store, host, autosave } = setup()
    host.source = { kind: 'reference', path: 'models/a.glb' }
    autosave.model_loaded()
    host.rig = rig_state(1)
    autosave.editing_started()

    host.source = { kind: 'reference', path: 'models/b.glb' }
    autosave.model_loaded() // new model, no bones placed on it yet
    await autosave.flush()

    const draft = await store.load(1_000_000)
    expect(draft?.source).toEqual({ kind: 'reference', path: 'models/b.glb' })
    expect(draft?.rig).toBeNull()
    expect(draft?.geometry).toBeNull()
  })

  it('resumes from Orient after returning from skeleton editing', async () => {
    const { store, host, autosave } = setup()
    host.source = { kind: 'reference', path: 'models/hero.glb' }
    autosave.model_loaded()
    host.rig = rig_state()
    autosave.editing_started()
    host.rig = null
    autosave.orientation_changed([1, 0, 0])
    await autosave.flush()

    const draft = await store.load(1_000_000)
    expect(draft?.geometry?.model_position).toEqual([1, 0, 0])
    expect(draft?.rig).toBeNull()
  })

  it('does not let a slow earlier file read overwrite a newer model', async () => {
    const { store, host, autosave } = setup()
    host.source = { kind: 'file', file: fake_file('slow.glb', [1], 30) }
    autosave.model_loaded()
    host.source = { kind: 'file', file: fake_file('fast.glb', [2]) }
    autosave.model_loaded()
    await autosave.flush()

    const draft = await store.load(1_000_000)
    expect(draft?.session_id).toBe('session-2')
    expect(draft?.source.kind === 'file' ? draft.source.name : null).toBe('fast.glb')
  })

  it('writes nothing while suspended, and an adopted session keeps its stored model', async () => {
    const { backend, store, host, autosave } = setup()
    host.source = { kind: 'reference', path: 'models/a.glb' }
    autosave.model_loaded()
    await autosave.flush()
    const put = vi.spyOn(backend, 'put')

    autosave.suspend()
    autosave.adopt_session('session-1')
    autosave.model_loaded() // the restore reloading the stored model
    host.rig = rig_state(2)
    autosave.editing_started()
    autosave.save_rig_if_changed()
    await autosave.flush()
    expect(put).not.toHaveBeenCalled()
    expect(autosave.current_session_id()).toBe('session-1')

    autosave.resume()
    autosave.editing_started()
    await autosave.flush()
    expect((await store.load(1_000_000))?.rig?.bones[0].position).toEqual([2, 1, 0])
  })

  it('clear() forgets the draft and stops saving until the next model', async () => {
    const { store, host, autosave } = setup()
    host.source = { kind: 'reference', path: 'models/a.glb' }
    autosave.model_loaded()
    host.rig = rig_state(1)
    autosave.editing_started()
    await autosave.clear()
    autosave.save_rig_if_changed()
    await autosave.flush()
    expect(await store.load(1_000_000)).toBeNull()
  })

  it('drops expired drafts and records from another format version', async () => {
    const { backend, store, host, autosave } = setup()
    host.source = { kind: 'reference', path: 'models/a.glb' }
    autosave.model_loaded()
    await autosave.flush()

    expect(await store.load(1_000_000 + RIG_SESSION_MAX_AGE_MS + 1)).toBeNull()
    expect(backend.records.size).toBe(0) // expired drafts are deleted

    await backend.put('model', { version: RIG_SESSION_VERSION + 1, session_id: 'x', saved_at: 1_000_000, display_name: 'old', source: { kind: 'reference', path: 'a' } })
    expect(await store.load(1_000_000)).toBeNull()
  })

  it('treats a store without IndexedDB as unavailable', async () => {
    const store = new RigSessionStore()
    expect(store.is_available()).toBe(typeof indexedDB !== 'undefined')
    if (!store.is_available()) expect(await store.load()).toBeNull()
  })
})

describe('model geometry snapshot', () => {
  function build_model (): Scene {
    const scene = new Scene()
    for (let m = 0; m < 2; m++) {
      const geometry = new BufferGeometry()
      geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, m], 3))
      geometry.computeVertexNormals()
      scene.add(new Mesh(geometry))
    }
    return scene
  }

  it('puts rotated and moved vertices back onto a freshly loaded copy', () => {
    const edited = build_model()
    edited.children.forEach((child) => {
      const geometry = (child as Mesh).geometry
      geometry.rotateX(Math.PI / 2)
      geometry.translate(0.5, 0, -2)
    })
    const snapshot = capture_model_geometry(edited)

    const reloaded = build_model()
    expect(apply_model_geometry(reloaded, snapshot)).toBe(true)
    reloaded.children.forEach((child, i) => {
      const expected = (edited.children[i] as Mesh).geometry
      const actual = (child as Mesh).geometry
      expect(Array.from(actual.getAttribute('position').array)).toEqual(Array.from(expected.getAttribute('position').array))
      expect(Array.from(actual.getAttribute('normal').array)).toEqual(Array.from(expected.getAttribute('normal').array))
      expect(actual.boundingBox?.equals(expected.boundingBox ?? actual.boundingBox)).toBe(true)
    })
  })

  it('leaves a model alone when the saved meshes do not line up with it', () => {
    const snapshot = capture_model_geometry(build_model())
    const different = build_model()
    different.remove(different.children[1])
    const before = Array.from((different.children[0] as Mesh).geometry.getAttribute('position').array)
    expect(apply_model_geometry(different, snapshot)).toBe(false)
    expect(Array.from((different.children[0] as Mesh).geometry.getAttribute('position').array)).toEqual(before)
  })
})

describe('RestoreSessionBanner', () => {
  it('describes how long ago a session was saved', () => {
    expect(describe_elapsed(10_000)).toBe('just now')
    expect(describe_elapsed(60_000)).toBe('1 minute ago')
    expect(describe_elapsed(5 * 60_000)).toBe('5 minutes ago')
    expect(describe_elapsed(3 * 3_600_000)).toBe('3 hours ago')
    expect(describe_elapsed(2 * 86_400_000)).toBe('2 days ago')
  })

  it('resumes and removes itself, or explains a failed restore', async () => {
    const parent = document.createElement('div')
    const on_resume = vi.fn(async () => {})
    const banner = new RestoreSessionBanner({
      display_name: 'hero', saved_at: 0, now: 5 * 60_000, has_rig: true, on_resume, on_discard: () => {}
    })
    banner.mount(parent)
    expect(parent.textContent).toContain('hero (with its skeleton), saved 5 minutes ago.')
    parent.querySelector<HTMLButtonElement>('.m2m-restore-banner-resume')?.click()
    await vi.waitFor(() => { expect(parent.children).toHaveLength(0) })
    expect(on_resume).toHaveBeenCalledTimes(1)

    const failing = new RestoreSessionBanner({
      display_name: 'hero',
      saved_at: 0,
      has_rig: false,
      on_resume: async () => { throw new Error('boom') },
      on_discard: () => {}
    })
    const error_spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    failing.mount(parent)
    parent.querySelector<HTMLButtonElement>('.m2m-restore-banner-resume')?.click()
    await vi.waitFor(() => { expect(parent.textContent).toContain('Could not restore this session') })
    expect(parent.querySelector<HTMLButtonElement>('.m2m-restore-banner-discard')?.disabled).toBe(false)
    error_spy.mockRestore()
  })

  it('discard removes the banner and reports it', () => {
    const parent = document.createElement('div')
    const on_discard = vi.fn()
    new RestoreSessionBanner({
      display_name: 'hero', saved_at: 0, has_rig: true, on_resume: async () => {}, on_discard
    }).mount(parent)
    parent.querySelector<HTMLButtonElement>('.m2m-restore-banner-discard')?.click()
    expect(on_discard).toHaveBeenCalledTimes(1)
    expect(parent.children).toHaveLength(0)
  })
})
