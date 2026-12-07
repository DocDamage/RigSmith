import { describe, expect, it, vi } from 'vitest'
import { DiagnosticOverlayPool } from '../playtest/DiagnosticOverlayPool.ts'
import { AutomationWorkerClient, WorkerExecutionError } from './AutomationWorkerClient.ts'

describe('DiagnosticOverlayPool and AutomationWorkerClient explicit failure handling', () => {
  it('reuses pooled meshes across diagnostic updates without allocating extra geometries', () => {
    const pool = new DiagnosticOverlayPool()
    pool.update(
      [{ center: [0, 1, 0], radius: 0.2, hit: false }, { center: [0, 1, 0.5], radius: 0.2, hit: true }],
      [{ position: [0.1, 0, 0] }]
    )
    const counts1 = pool.get_pool_counts()
    expect(counts1).toEqual({ traceMeshes: 2, anchorMeshes: 1 })

    // Second update with fewer samples hides unused pooled meshes instead of reallocating
    pool.update([{ center: [0, 1, 0.2], radius: 0.15, hit: true }], [])
    const counts2 = pool.get_pool_counts()
    expect(counts2).toEqual({ traceMeshes: 2, anchorMeshes: 1 })
    expect(pool.group.children.filter((c) => c.visible)).toHaveLength(1)

    pool.dispose()
    expect(pool.group.children).toHaveLength(0)
  })

  it('rejects with WorkerExecutionError on Worker failure/timeout unless allowMainThreadFallback is explicitly true', async () => {
    const sampleInput = {
      clipId: 'c1',
      clipName: 'Walk',
      duration: 0.5,
      loop: true,
      interpretation: 'stationary' as const,
      suggestedTravelSpeedMps: 0,
      settings: {
        entryHeightMeters: 0.08,
        releaseHeightMeters: 0.14,
        entrySpeedMps: 0.45,
        releaseSpeedMps: 0.85,
        minDurationSeconds: 0.08,
        mergeGapSeconds: 0.05,
        groundReferenceY: 0,
        expectedTravelSpeedMps: 0,
        expectedTravelDirection: [0, 0, 1] as [number, number, number]
      },
      sourceHash: 'abc',
      limbs: []
    }

    // Without Worker in Node/jsdom, explicit allowMainThreadFallback: false throws WorkerExecutionError
    await expect(
      AutomationWorkerClient.analyze_contacts(sampleInput, { allowMainThreadFallback: false })
    ).rejects.toBeInstanceOf(WorkerExecutionError)

    // Mock a failing browser Worker to prove it does NOT silently block the main thread
    const origWorker = globalThis.Worker
    class FailingWorker {
      private readonly listeners = new Map<string, Array<(ev: unknown) => void>>()
      addEventListener (type: string, cb: (ev: unknown) => void): void {
        const arr = this.listeners.get(type) ?? []
        arr.push(cb)
        this.listeners.set(type, arr)
      }
      postMessage (): void {
        setTimeout(() => {
          for (const cb of this.listeners.get('error') ?? []) {
            cb({ message: 'Simulated worker crash' })
          }
        }, 5)
      }
      terminate (): void {}
    }
    vi.stubGlobal('Worker', FailingWorker)
    try {
      await expect(
        AutomationWorkerClient.analyze_contacts(sampleInput)
      ).rejects.toMatchObject({ name: 'WorkerExecutionError', reason: 'worker-error' })

      // Only succeeds when caller explicitly opts into allowMainThreadFallback: true
      const res = await AutomationWorkerClient.analyze_contacts(sampleInput, { allowMainThreadFallback: true })
      expect(res.clipId).toBe('c1')
    } finally {
      vi.stubGlobal('Worker', origWorker)
    }
  })
})
