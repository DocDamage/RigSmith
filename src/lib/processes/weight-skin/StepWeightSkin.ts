import { UI } from '../../UI.ts'
import { run_skin_weight_job, serialize_geometry, serialize_hierarchy, type SkinWeightJobInput, type SkinWeightResult } from '../../solvers/SkinWeightJob.ts'
import { SkinWeightWorkerClient } from '../../solvers/SkinWeightWorkerClient.ts'
import { Utility } from '../../Utilities.ts'
import { WeightPaintManager } from '../weight-painting/WeightPaintManager.ts'
import { repair_automatic_humanoid_skin } from '../../solvers/HumanoidSkinRepair.ts'
import { type ManualWeightOverrides } from '../weight-painting/interfaces/ManualWeightOverrides'

import { Generators } from '../../Generators.ts'

import { type BufferGeometry, type Material, type Object3D, type Skeleton, SkinnedMesh, Group, Uint16BufferAttribute, Float32BufferAttribute } from 'three'
import { SkeletonType } from '../../enums/SkeletonType.ts'

// Note: EventTarget is a built-ininterface and do not need to import it
export class StepWeightSkin extends EventTarget {
  private readonly ui: UI = UI.getInstance()
  private skinning_armature: Object3D | undefined
  private skeleton_type: SkeletonType | undefined
  private use_head_weight_correction: boolean = false
  private preview_plane_height: number = 1.4
  private readonly weight_worker = new SkinWeightWorkerClient()
  private binding_skeleton: Skeleton | undefined
  private skinned_meshes: SkinnedMesh[] = []
  private manual_weight_overrides: ManualWeightOverrides | null = null

  // stores the geometry data for meshes we will skin
  private all_mesh_geometry: BufferGeometry[] = []
  private all_mesh_materials: Material[] = []

  // weight painted mesh actually has multiple meshes that will go in a group
  private readonly weight_painted_mesh_preview: Group = new Group()

  constructor () {
    super()
    this.weight_painted_mesh_preview.name = 'Weight Painted Mesh Preview'

    // helps skeleton mesh render on top of this
    this.weight_painted_mesh_preview.renderOrder = -1
  }

  public begin (): void { }

  public create_bone_formula_object (editable_armature: Object3D, skeleton_type: SkeletonType): void {
    this.skinning_armature = editable_armature.clone()
    this.skinning_armature.name = 'Armature for skinning'
    this.skeleton_type = skeleton_type
  }

  public skeleton (): Skeleton | undefined {
    // gets bone hierarchy from the armature
    return this.binding_skeleton
  }

  /**
   * @param geometry Add in all mesh geometry data to be skinned.
   */
  public add_to_geometry_data_to_skin (geometry: BufferGeometry): void {
    // add name to the geometry
    geometry.name = 'Mesh ' + this.all_mesh_geometry.length
    this.all_mesh_geometry.push(geometry)
  }

  public get_geometry_data_to_skin (): BufferGeometry[] {
    return this.all_mesh_geometry
  }

  public create_binding_skeleton (): void {
    if (this.skinning_armature === undefined) {
      console.warn('Tried to create_binding_skeleton() but skinning_armature has no children!')
      return
    }

    // when we copy over the armature with the bind, we will lose the reference in the variable
    this.binding_skeleton = Generators.create_skeleton(this.skinning_armature.children[0])
  }

  /**
   * We might need to do the skinnning process multiple times
   * so we need to clear out the data from the previous
   * skinned mesh process
   */
  public reset_all_skin_process_data (): void {
    this.skinned_meshes = []
    this.all_mesh_materials = []
    this.all_mesh_geometry = []

    // https://github.com/Mesh2Motion/mesh2motion-app/issues/82
    // Properly dispose of all children in the weight painted mesh preview to prevent memory leaks
    // It didn't seem to make much of a difference for Scott, but maybe it helps others
    this.weight_painted_mesh_preview.children.forEach((child) => {
      if (child instanceof SkinnedMesh || 'geometry' in child) {
        const mesh = child as any
        if (mesh.geometry) {
          mesh.geometry.dispose()
        }
        if (mesh.material) {
          if (Array.isArray(mesh.material)) {
            mesh.material.forEach((mat: Material) => mat.dispose())
          } else {
            mesh.material.dispose()
          }
        }
      }
    })

    this.weight_painted_mesh_preview.clear()
  }

  public add_mesh_material (material: Material): void {
    this.all_mesh_materials.push(material)
  }

  private create_skinned_mesh (geometry: BufferGeometry, material: Material, idx: number): SkinnedMesh {
    if (this.binding_skeleton === undefined) {
      throw new Error('binding_skeleton must be initialized before creating skinned meshes. Call create_binding_skeleton() first.')
    }

    const skinned_mesh: SkinnedMesh = new SkinnedMesh(geometry, material)
    skinned_mesh.name = 'Skinned Mesh ' + idx.toString()
    skinned_mesh.userData.geometry_index = idx
    skinned_mesh.castShadow = true // skinned mesh won't update right if this is false

    // do the binding for the mesh to the skeleton
    skinned_mesh.add(this.binding_skeleton.bones[0])
    skinned_mesh.bind(this.binding_skeleton)

    return skinned_mesh
  }

  public final_skinned_meshes (): SkinnedMesh[] {
    return this.skinned_meshes
  }

  public weight_painted_mesh_group (): Group {
    return this.weight_painted_mesh_preview
  }

  /**
   * Configure head weight correction settings for the solver
   * @param enabled Whether head weight correction is enabled
   * @param height The preview plane height threshold
   */
  public set_head_weight_correction_settings (enabled: boolean, height: number): void {
    this.use_head_weight_correction = enabled
    this.preview_plane_height = height
  }

  /**
   * Manual weights painted in the edit skeleton step. They override the
   * automatic solver result for the vertices that were painted.
   */
  public set_manual_weight_overrides (overrides: ManualWeightOverrides | null): void {
    this.manual_weight_overrides = overrides
  }

  /**
   * Snapshot of everything the solver needs for these geometries, taken now so later edits
   * to the armature can't leak into a job that is still running.
   */
  public build_weight_job (geometries: BufferGeometry[] = this.all_mesh_geometry): SkinWeightJobInput | null {
    if (this.skinning_armature === undefined || this.skeleton_type === undefined) return null
    const root_bone = this.skinning_armature.children[0]
    if (root_bone === undefined) return null
    const { nodes, root_index } = serialize_hierarchy(root_bone)
    return {
      skeleton_type: this.skeleton_type,
      use_head_weight_correction: this.use_head_weight_correction,
      preview_plane_height: this.preview_plane_height,
      nodes,
      root_index,
      geometries: geometries.map(serialize_geometry)
    }
  }

  /**
   * Runs the automatic weight solver in a Web Worker. Starting another job cancels this one,
   * which then rejects with SkinWeightJobSuperseded.
   */
  public async compute_weights (job: SkinWeightJobInput): Promise<SkinWeightResult[]> {
    return await this.weight_worker.compute(job)
  }

  public cancel_pending_weights (): void {
    this.weight_worker.cancel_pending()
  }

  /**
   * Turns solver results into skinned meshes (and the weight-painted preview). Expects the
   * geometries, materials and binding skeleton to be set up, in the same order as the job.
   */
  public apply_weights_for_all_mesh_data (results: SkinWeightResult[], regenerate_weight_painted_mesh: boolean = false): void {
    if (results.length !== this.all_mesh_geometry.length) {
      console.warn(`Skin weight results (${results.length}) do not match the geometry count (${this.all_mesh_geometry.length}).`)
      return
    }

    this.all_mesh_geometry.forEach((geometry_data: BufferGeometry, idx: number) => {
      const { skin_indices: final_skin_indices, skin_weights: final_skin_weights } = results[idx]

      // Painted weights replace the automatic result for the affected vertices.
      if (this.manual_weight_overrides !== null && this.skinning_armature !== undefined) {
        const bones = Utility.bone_list_from_hierarchy(this.skinning_armature.children[0])
        WeightPaintManager.apply_overrides(this.manual_weight_overrides, idx, bones,
          final_skin_indices, final_skin_weights)
      }

      geometry_data.setAttribute('skinIndex', new Uint16BufferAttribute(final_skin_indices, 4))
      geometry_data.setAttribute('skinWeight', new Float32BufferAttribute(final_skin_weights, 4))

      const associated_material: Material = this.all_mesh_materials[idx]

      // create skined mesh from the geometry and material
      const temp_skinned_mesh: SkinnedMesh = this.create_skinned_mesh(geometry_data, associated_material, idx)
      if (this.skeleton_type === SkeletonType.Human) {
        temp_skinned_mesh.userData.rigsmith_manual_weights = (this.manual_weight_overrides?.get(idx)?.size ?? 0) > 0
        repair_automatic_humanoid_skin(temp_skinned_mesh)
      }
      this.skinned_meshes.push(temp_skinned_mesh) // add to skinned meshes references

      // re-generate the weight painted mesh display if needed
      if (regenerate_weight_painted_mesh) {
        const weight_painted_mesh = Generators.create_weight_painted_mesh(Array.from(geometry_data.getAttribute('skinIndex').array), geometry_data)
        weight_painted_mesh.userData.geometry_index = idx
        weight_painted_mesh.userData.weight_painted = true
        weight_painted_mesh.name = `Weight Painted Mesh ${idx}`
        const wireframe_mesh = Generators.create_wireframe_mesh_from_geometry(geometry_data)
        this.weight_painted_mesh_preview.add(weight_painted_mesh, wireframe_mesh)
      }
    })
  }

  /** Synchronous version of compute + apply, on the calling thread. */
  public calculate_weights_for_all_mesh_data (regenerate_weight_painted_mesh: boolean = false): void {
    if (this.all_mesh_geometry.length === 0) {
      console.warn('Tried to calculate_weights_for_all_mesh_data() but all_mesh_geometry is empty!')
      return
    }
    const job = this.build_weight_job()
    if (job === null) return
    this.apply_weights_for_all_mesh_data(run_skin_weight_job(job), regenerate_weight_painted_mesh)
  }
}
