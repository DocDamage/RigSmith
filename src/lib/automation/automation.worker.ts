/// <reference lib="webworker" />
import { compute_content_hash } from './AutomationEngine.ts'

export interface WorkerAnalyzeRequest {
  jobId: string
  type: 'hash-and-validate-project'
  payloadJson: string
}

export interface WorkerAnalyzeResponse {
  jobId: string
  ok: boolean
  contentHash: string
  error?: string
}

self.addEventListener('message', (event: MessageEvent<WorkerAnalyzeRequest>) => {
  const req = event.data
  try {
    const parsed = JSON.parse(req.payloadJson) as Record<string, unknown>
    const contentHash = compute_content_hash(JSON.stringify(parsed))
    const resp: WorkerAnalyzeResponse = {
      jobId: req.jobId,
      ok: true,
      contentHash
    }
    self.postMessage(resp)
  } catch (err) {
    const resp: WorkerAnalyzeResponse = {
      jobId: req.jobId,
      ok: false,
      contentHash: '',
      error: err instanceof Error ? err.message : String(err)
    }
    self.postMessage(resp)
  }
})
