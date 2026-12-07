import { Group, Mesh, MeshBasicMaterial, SphereGeometry } from 'three'

export interface DiagnosticTraceSampleInput {
  center: [number, number, number]
  radius: number
  hit: boolean
}

export interface DiagnosticAnchorInput {
  position: [number, number, number]
}

/**
 * Reuses pooled Three.js Mesh instances with a single shared SphereGeometry and
 * shared materials so diagnostic updates allocate zero GPU buffers or shaders per frame.
 */
export class DiagnosticOverlayPool {
  public readonly group = new Group()
  private readonly sharedUnitSphere = new SphereGeometry(1, 10, 10)
  private readonly traceIdleMaterial = new MeshBasicMaterial({ color: 0x3b82f6, wireframe: true })
  private readonly traceHitMaterial = new MeshBasicMaterial({ color: 0xef4444, wireframe: true })
  private readonly anchorMaterial = new MeshBasicMaterial({ color: 0x22c55e })

  private readonly tracePool: Mesh[] = []
  private readonly anchorPool: Mesh[] = []
  private disposed: boolean = false

  constructor (name: string = 'M2M Diagnostic Overlays') {
    this.group.name = name
  }

  public update (
    traceSamples: DiagnosticTraceSampleInput[],
    plantedAnchors: DiagnosticAnchorInput[]
  ): void {
    if (this.disposed) return

    // Grow trace pool on demand; hide unused pooled meshes
    for (let i = 0; i < traceSamples.length; i++) {
      let mesh = this.tracePool[i]
      if (mesh === undefined) {
        mesh = new Mesh(this.sharedUnitSphere, this.traceIdleMaterial)
        mesh.frustumCulled = false
        this.tracePool.push(mesh)
        this.group.add(mesh)
      }
      const s = traceSamples[i]
      mesh.visible = true
      mesh.position.set(s.center[0], s.center[1], s.center[2])
      mesh.scale.setScalar(Math.max(0.01, s.radius))
      mesh.material = s.hit ? this.traceHitMaterial : this.traceIdleMaterial
    }
    for (let i = traceSamples.length; i < this.tracePool.length; i++) {
      this.tracePool[i].visible = false
    }

    // Grow anchor pool on demand; hide unused pooled meshes
    for (let i = 0; i < plantedAnchors.length; i++) {
      let mesh = this.anchorPool[i]
      if (mesh === undefined) {
        mesh = new Mesh(this.sharedUnitSphere, this.anchorMaterial)
        mesh.scale.setScalar(0.05)
        mesh.frustumCulled = false
        this.anchorPool.push(mesh)
        this.group.add(mesh)
      }
      const a = plantedAnchors[i]
      mesh.visible = true
      mesh.position.set(a.position[0], a.position[1], a.position[2])
    }
    for (let i = plantedAnchors.length; i < this.anchorPool.length; i++) {
      this.anchorPool[i].visible = false
    }
  }

  public get_pool_counts (): { traceMeshes: number, anchorMeshes: number } {
    return { traceMeshes: this.tracePool.length, anchorMeshes: this.anchorPool.length }
  }

  public dispose (): void {
    if (this.disposed) return
    this.disposed = true
    this.group.clear()
    this.tracePool.length = 0
    this.anchorPool.length = 0
    this.sharedUnitSphere.dispose()
    this.traceIdleMaterial.dispose()
    this.traceHitMaterial.dispose()
    this.anchorMaterial.dispose()
  }
}
