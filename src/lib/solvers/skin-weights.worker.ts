/// <reference lib="webworker" />
import { run_skin_weight_job, type SkinWeightJobInput, type SkinWeightResult } from './SkinWeightJob.ts'

export interface SkinWeightWorkerRequest {
  job_id: number
  input: SkinWeightJobInput
}

export type SkinWeightWorkerResponse =
  | { job_id: number, ok: true, results: SkinWeightResult[] }
  | { job_id: number, ok: false, error: string }

self.addEventListener('message', (event: MessageEvent<SkinWeightWorkerRequest>) => {
  const { job_id, input } = event.data
  let response: SkinWeightWorkerResponse
  try {
    response = { job_id, ok: true, results: run_skin_weight_job(input) }
  } catch (error) {
    response = { job_id, ok: false, error: error instanceof Error ? (error.stack ?? error.message) : String(error) }
  }
  self.postMessage(response)
})
