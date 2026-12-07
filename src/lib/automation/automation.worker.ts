/// <reference lib="webworker" />
import { compute_content_hash } from './AutomationEngine.ts'
import {
  type WorkerColliderFitInput,
  type WorkerColliderFitOutput,
  type WorkerContactAnalysisInput,
  type WorkerContactAnalysisOutput,
  run_collider_fitting_kernel,
  run_contact_analysis_kernel
} from './WorkerKernels.ts'

export type WorkerAnalyzeRequest =
  | { jobId: string, type: 'hash-and-validate-project', payloadJson: string }
  | { jobId: string, type: 'analyze-contacts', input: WorkerContactAnalysisInput }
  | { jobId: string, type: 'fit-colliders', input: WorkerColliderFitInput }

export type WorkerAnalyzeResponse =
  | { jobId: string, ok: boolean, type: 'hash-and-validate-project', contentHash: string, error?: string }
  | { jobId: string, ok: boolean, type: 'analyze-contacts', result?: WorkerContactAnalysisOutput, error?: string }
  | { jobId: string, ok: boolean, type: 'fit-colliders', result?: WorkerColliderFitOutput, error?: string }

self.addEventListener('message', (event: MessageEvent<WorkerAnalyzeRequest>) => {
  const req = event.data
  try {
    if (req.type === 'analyze-contacts') {
      const result = run_contact_analysis_kernel(req.input)
      const resp: WorkerAnalyzeResponse = { jobId: req.jobId, ok: true, type: 'analyze-contacts', result }
      self.postMessage(resp)
      return
    }
    if (req.type === 'fit-colliders') {
      const result = run_collider_fitting_kernel(req.input)
      const resp: WorkerAnalyzeResponse = { jobId: req.jobId, ok: true, type: 'fit-colliders', result }
      self.postMessage(resp)
      return
    }

    const parsed = JSON.parse(req.payloadJson) as Record<string, unknown>
    const contentHash = compute_content_hash(JSON.stringify(parsed))
    const resp: WorkerAnalyzeResponse = { jobId: req.jobId, ok: true, type: 'hash-and-validate-project', contentHash }
    self.postMessage(resp)
  } catch (err) {
    const resp: WorkerAnalyzeResponse = {
      jobId: req.jobId,
      ok: false,
      type: req.type,
      contentHash: '',
      error: err instanceof Error ? err.message : String(err)
    } as WorkerAnalyzeResponse
    self.postMessage(resp)
  }
})
