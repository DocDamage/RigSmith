import { run_skin_weight_job, type SkinWeightJobInput, type SkinWeightResult } from './SkinWeightJob.ts'
import { type SkinWeightWorkerRequest, type SkinWeightWorkerResponse } from './skin-weights.worker.ts'

/** Thrown when a newer job replaced this one before it finished. Callers should just drop it. */
export class SkinWeightJobSuperseded extends Error {
  constructor () {
    super('Skin weight job was superseded by a newer one.')
    this.name = 'SkinWeightJobSuperseded'
  }
}

type WorkerFactory = () => Worker

const default_worker_factory: WorkerFactory = () =>
  new Worker(new URL('./skin-weights.worker.ts', import.meta.url), { type: 'module' })

/**
 * Runs the automatic skin-weight solver off the main thread so the page stays responsive
 * while dense meshes are weighted.
 *
 * - One worker is kept alive between jobs (spinning one up re-parses three.js).
 * - Only the newest job matters: starting a job terminates any job still running and
 *   rejects it with {@link SkinWeightJobSuperseded}. Re-weighting after every bone drag
 *   therefore never queues up stale work.
 * - Where Web Workers don't exist (tests, very old browsers) or the worker can't start,
 *   the same kernel runs on the main thread, so results are identical either way.
 */
export class SkinWeightWorkerClient {
  private worker: Worker | null = null
  private job_id = 0
  private pending: { job_id: number, reject: (error: Error) => void } | null = null
  private worker_unavailable = false
  private readonly create_worker: WorkerFactory

  constructor (create_worker: WorkerFactory = default_worker_factory) {
    this.create_worker = create_worker
  }

  public async compute (input: SkinWeightJobInput): Promise<SkinWeightResult[]> {
    this.cancel_pending()
    const job_id = this.job_id

    const worker = this.ensure_worker()
    if (worker === null) {
      // yield once so callers get the same async shape as the worker path
      await Promise.resolve()
      if (job_id !== this.job_id) throw new SkinWeightJobSuperseded()
      return run_skin_weight_job(input)
    }

    return await new Promise<SkinWeightResult[]>((resolve, reject) => {
      this.pending = { job_id, reject }

      const on_message = (event: MessageEvent<SkinWeightWorkerResponse>): void => {
        if (event.data.job_id !== job_id) return
        cleanup()
        if (event.data.ok) {
          resolve(event.data.results)
        } else {
          reject(new Error(`Skin weight worker failed: ${event.data.error}`))
        }
      }
      const on_error = (event: ErrorEvent): void => {
        cleanup()
        this.discard_worker()
        // a worker that dies before answering (e.g. module failed to load): fall back once
        console.warn('Skin weight worker failed, computing on the main thread instead.', event.message)
        this.worker_unavailable = true
        try {
          resolve(run_skin_weight_job(input))
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      }
      const cleanup = (): void => {
        worker.removeEventListener('message', on_message)
        worker.removeEventListener('error', on_error)
        if (this.pending?.job_id === job_id) this.pending = null
      }

      worker.addEventListener('message', on_message)
      worker.addEventListener('error', on_error)
      // copied, not transferred: the main-thread fallback above may still need `input`
      const request: SkinWeightWorkerRequest = { job_id, input }
      try {
        worker.postMessage(request)
      } catch (error) {
        cleanup()
        reject(error)
      }
    })
  }

  /** Stops any running job (its promise rejects with {@link SkinWeightJobSuperseded}). */
  public cancel_pending (): void {
    this.job_id++
    if (this.pending === null) return
    const { reject } = this.pending
    this.pending = null
    // terminating is the only way to stop a busy worker; the next job starts a fresh one
    this.discard_worker()
    reject(new SkinWeightJobSuperseded())
  }

  public dispose (): void {
    this.cancel_pending()
    this.discard_worker()
  }

  private ensure_worker (): Worker | null {
    if (this.worker !== null) return this.worker
    if (this.worker_unavailable || typeof Worker === 'undefined') return null
    try {
      this.worker = this.create_worker()
    } catch (error) {
      console.warn('Could not start the skin weight worker; computing on the main thread.', error)
      this.worker_unavailable = true
      return null
    }
    return this.worker
  }

  private discard_worker (): void {
    this.worker?.terminate()
    this.worker = null
  }
}
