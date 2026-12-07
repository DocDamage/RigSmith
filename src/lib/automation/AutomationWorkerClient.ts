import { compute_content_hash } from './AutomationEngine.ts'
import { type WorkerAnalyzeResponse } from './automation.worker.ts'

/**
 * Dispatches heavy serialization/hashing jobs to a Web Worker when available,
 * with a clean synchronous fallback for headless/Vitest environments.
 */
export class AutomationWorkerClient {
  public static async hash_payload (payload: unknown): Promise<string> {
    const json = JSON.stringify(payload)
    if (typeof Worker === 'undefined') {
      return compute_content_hash(json)
    }

    return await new Promise<string>((resolve) => {
      try {
        const worker = new Worker(new URL('./automation.worker.ts', import.meta.url), { type: 'module' })
        const jobId = `w_${Math.random().toString(36).slice(2, 9)}`
        const timer = setTimeout(() => {
          worker.terminate()
          resolve(compute_content_hash(json))
        }, 2500)

        worker.addEventListener('message', (event: MessageEvent<WorkerAnalyzeResponse>) => {
          clearTimeout(timer)
          worker.terminate()
          if (event.data.ok) {
            resolve(event.data.contentHash)
          } else {
            resolve(compute_content_hash(json))
          }
        })
        worker.addEventListener('error', () => {
          clearTimeout(timer)
          worker.terminate()
          resolve(compute_content_hash(json))
        })
        worker.postMessage({ jobId, type: 'hash-and-validate-project', payloadJson: json })
      } catch {
        resolve(compute_content_hash(json))
      }
    })
  }
}
