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

/**
 * Dispatches CPU-heavy contact analysis, collider fitting, and payload hashing to a
 * cancellable Web Worker in the browser, with an identical direct-kernel fallback in
 * headless/Vitest environments where Worker is undefined.
 */
export class AutomationWorkerClient {
  public static async hash_payload (payload: unknown, signal?: AbortSignal): Promise<string> {
    const json = JSON.stringify(payload)
    if (typeof Worker === 'undefined') {
      return compute_content_hash(json)
    }
    const resp = await this.dispatch_worker_job(
      { jobId: this.next_job_id(), type: 'hash-and-validate-project', payloadJson: json },
      signal
    )
    if (resp !== null && resp.ok && resp.type === 'hash-and-validate-project') {
      return resp.contentHash
    }
    return compute_content_hash(json)
  }

  public static async analyze_contacts (
    input: WorkerContactAnalysisInput,
    signal?: AbortSignal
  ): Promise<WorkerContactAnalysisOutput> {
    if (signal?.aborted) throw new Error('Contact analysis worker job cancelled.')
    if (typeof Worker === 'undefined') {
      return run_contact_analysis_kernel(input)
    }
    const resp = await this.dispatch_worker_job(
      { jobId: this.next_job_id(), type: 'analyze-contacts', input },
      signal
    )
    if (resp !== null && resp.ok && resp.type === 'analyze-contacts' && resp.result !== undefined) {
      return resp.result
    }
    if (signal?.aborted) throw new Error('Contact analysis worker job cancelled.')
    return run_contact_analysis_kernel(input)
  }

  public static async fit_colliders (
    input: WorkerColliderFitInput,
    signal?: AbortSignal
  ): Promise<WorkerColliderFitOutput> {
    if (signal?.aborted) throw new Error('Collider fitting worker job cancelled.')
    if (typeof Worker === 'undefined') {
      return run_collider_fitting_kernel(input)
    }
    const resp = await this.dispatch_worker_job(
      { jobId: this.next_job_id(), type: 'fit-colliders', input },
      signal
    )
    if (resp !== null && resp.ok && resp.type === 'fit-colliders' && resp.result !== undefined) {
      return resp.result
    }
    if (signal?.aborted) throw new Error('Collider fitting worker job cancelled.')
    return run_collider_fitting_kernel(input)
  }

  private static next_job_id (): string {
    return `w_${Math.random().toString(36).slice(2, 9)}`
  }

  private static async dispatch_worker_job (
    request: WorkerAnalyzeRequest,
    signal?: AbortSignal
  ): Promise<WorkerAnalyzeResponse | null> {
    return await new Promise<WorkerAnalyzeResponse | null>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Automation worker job cancelled.'))
        return
      }
      try {
        const worker = new Worker(new URL('./automation.worker.ts', import.meta.url), { type: 'module' })
        const cleanup = (): void => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        }
        const onAbort = (): void => {
          cleanup()
          worker.terminate()
          reject(new Error('Automation worker job cancelled.'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })

        const timer = setTimeout(() => {
          cleanup()
          worker.terminate()
          resolve(null)
        }, 10000)

        worker.addEventListener('message', (event: MessageEvent<WorkerAnalyzeResponse>) => {
          cleanup()
          worker.terminate()
          resolve(event.data)
        })
        worker.addEventListener('error', () => {
          cleanup()
          worker.terminate()
          resolve(null)
        })

        worker.postMessage(request)
      } catch {
        resolve(null)
      }
    })
  }
}
