/// <reference lib="webworker" />
import { run_mesh_repair_kernel, type MeshRepairRequest, type MeshRepairResponse } from './MeshRepairKernel.ts'

export type MeshRepairWorkerMessage =
  | { id: string, ok: true, result: MeshRepairResponse }
  | { id: string, ok: false, error: string }

self.addEventListener('message', (event: MessageEvent<MeshRepairRequest>) => {
  const job = event.data
  void run_mesh_repair_kernel(job)
    .then((result) => {
      const response: MeshRepairWorkerMessage = { id: job.id, ok: true, result }
      self.postMessage(response)
    })
    .catch((err: unknown) => {
      const response: MeshRepairWorkerMessage = {
        id: job.id, ok: false, error: err instanceof Error ? err.message : String(err)
      }
      self.postMessage(response)
    })
})
