import { compute_content_hash } from './AutomationEngine.ts'
import {
  type WorkerColliderFitInput,
  type WorkerColliderFitOutput,
  type WorkerContactAnalysisInput,
  type WorkerContactAnalysisOutput,
  run_collider_fitting_kernel,
  run_contact_analysis_kernel
} from './WorkerKernels.ts'
import { type WorkerAnalyzeRequest, type WorkerAnalyzeResponse } from './automation.worker.ts'

export type WorkerFailureReason = 'worker-error' | 'worker-timeout' | 'worker-unavailable' | 'cancelled'

export class WorkerExecutionError extends Error {
  public readonly reason: WorkerFailureReason
  constructor (reason: WorkerFailureReason, message: string) {
    super(message)
    this.name = 'WorkerExecutionError'
    this.reason = reason
  }
}

export interface WorkerDispatchOptions {
  signal?: AbortSignal
  allowMainThreadFallback?: boolean
  timeoutMs?: number
}

function normalize_options (
  signalOrOptions?: AbortSignal | WorkerDispatchOptions
): WorkerDispatchOptions {
  if (signalOrOptions === undefined) return {}
  if (typeof AbortSignal !== 'undefined' && signalOrOptions instanceof AbortSignal) {
    return { signal: signalOrOptions }
  }
  return signalOrOptions as WorkerDispatchOptions
}

/**
 * Dispatches CPU-heavy contact analysis, collider fitting, and payload hashing to a
 * cancellable Web Worker in the browser. When a browser Worker fails or times out,
 * rejects with `WorkerExecutionError` unless `allowMainThreadFallback: true` is explicitly set.
 */
export class AutomationWorkerClient {
  public static async hash_payload (
    payload: unknown,
    signalOrOptions?: AbortSignal | WorkerDispatchOptions
  ): Promise<string> {
    const opts = normalize_options(signalOrOptions)
    const json = JSON.stringify(payload)
    if (typeof Worker === 'undefined') {
      return compute_content_hash(json)
    }
    try {
      const resp = await this.dispatch_worker_job(
        { jobId: this.next_job_id(), type: 'hash-and-validate-project', payloadJson: json },
        opts
      )
      if (resp.ok && resp.type === 'hash-and-validate-project') {
        return resp.contentHash
      }
      throw new WorkerExecutionError('worker-error', resp.error ?? 'Worker hashing failed.')
    } catch (err) {
      if (opts.allowMainThreadFallback) {
        return compute_content_hash(json)
      }
      throw err
    }
  }

  public static async analyze_contacts (
    input: WorkerContactAnalysisInput,
    signalOrOptions?: AbortSignal | WorkerDispatchOptions
  ): Promise<WorkerContactAnalysisOutput> {
    const opts = normalize_options(signalOrOptions)
    if (opts.signal?.aborted) {
      throw new WorkerExecutionError('cancelled', 'Contact analysis worker job cancelled.')
    }

    if (typeof Worker === 'undefined') {
      if (opts.allowMainThreadFallback === false) {
        throw new WorkerExecutionError('worker-unavailable', 'Web Worker API is unavailable in this environment.')
      }
      return run_contact_analysis_kernel(input)
    }

    try {
      const resp = await this.dispatch_worker_job(
        { jobId: this.next_job_id(), type: 'analyze-contacts', input },
        opts
      )
      if (!resp.ok || resp.type !== 'analyze-contacts' || resp.result === undefined) {
        throw new WorkerExecutionError('worker-error', resp.error ?? 'Worker contact analysis failed.')
      }
      return resp.result
    } catch (err) {
      if (err instanceof WorkerExecutionError && err.reason === 'cancelled') {
        throw err
      }
      if (opts.allowMainThreadFallback === true) {
        return run_contact_analysis_kernel(input)
      }
      throw err instanceof WorkerExecutionError
        ? err
        : new WorkerExecutionError('worker-error', err instanceof Error ? err.message : String(err))
    }
  }

  public static async fit_colliders (
    input: WorkerColliderFitInput,
    signalOrOptions?: AbortSignal | WorkerDispatchOptions
  ): Promise<WorkerColliderFitOutput> {
    const opts = normalize_options(signalOrOptions)
    if (opts.signal?.aborted) {
      throw new WorkerExecutionError('cancelled', 'Collider fitting worker job cancelled.')
    }

    if (typeof Worker === 'undefined') {
      if (opts.allowMainThreadFallback === false) {
        throw new WorkerExecutionError('worker-unavailable', 'Web Worker API is unavailable in this environment.')
      }
      return run_collider_fitting_kernel(input)
    }

    try {
      const resp = await this.dispatch_worker_job(
        { jobId: this.next_job_id(), type: 'fit-colliders', input },
        opts
      )
      if (!resp.ok || resp.type !== 'fit-colliders' || resp.result === undefined) {
        throw new WorkerExecutionError('worker-error', resp.error ?? 'Worker collider fitting failed.')
      }
      return resp.result
    } catch (err) {
      if (err instanceof WorkerExecutionError && err.reason === 'cancelled') {
        throw err
      }
      if (opts.allowMainThreadFallback === true) {
        return run_collider_fitting_kernel(input)
      }
      throw err instanceof WorkerExecutionError
        ? err
        : new WorkerExecutionError('worker-error', err instanceof Error ? err.message : String(err))
    }
  }

  private static next_job_id (): string {
    return `w_${Math.random().toString(36).slice(2, 9)}`
  }

  private static async dispatch_worker_job (
    request: WorkerAnalyzeRequest,
    opts: WorkerDispatchOptions
  ): Promise<WorkerAnalyzeResponse> {
    const timeoutMs = opts.timeoutMs ?? 15000
    return await new Promise<WorkerAnalyzeResponse>((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new WorkerExecutionError('cancelled', 'Automation worker job cancelled.'))
        return
      }

      let worker: Worker
      try {
        worker = new Worker(new URL('./automation.worker.ts', import.meta.url), { type: 'module' })
      } catch (err) {
        reject(new WorkerExecutionError('worker-unavailable', err instanceof Error ? err.message : 'Failed to create Web Worker.'))
        return
      }

      const cleanup = (): void => {
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        cleanup()
        worker.terminate()
        reject(new WorkerExecutionError('cancelled', 'Automation worker job cancelled.'))
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        cleanup()
        worker.terminate()
        reject(new WorkerExecutionError('worker-timeout', `Web Worker timed out after ${timeoutMs}ms.`))
      }, timeoutMs)

      worker.addEventListener('message', (event: MessageEvent<WorkerAnalyzeResponse>) => {
        cleanup()
        worker.terminate()
        resolve(event.data)
      })
      worker.addEventListener('error', (event) => {
        cleanup()
        worker.terminate()
        reject(new WorkerExecutionError('worker-error', event.message || 'Web Worker execution error.'))
      })

      worker.postMessage(request)
    })
  }
}
