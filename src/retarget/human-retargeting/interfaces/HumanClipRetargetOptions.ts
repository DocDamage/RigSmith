import { type Bone, type Object3D, type Vector3 } from 'three'

export type RetargetContact = Array<{ bone: Bone, sole: Vector3, weight: number }>

export interface PelvisGroundReference {
  source_floor_y: number
  target_floor_y: number
  scale: number
  source_contacts: RetargetContact[]
  target_contacts: RetargetContact[]
  contact_tolerance: number
}

export interface HumanClipRetargetOptions {
  // name for the baked clip. Defaults to the source clip name
  clip_name?: string
  // corrective X-axis rotation (degrees) applied to the whole target rig. See Retargeter.set_root_correction_x
  root_correction_x_degrees?: number
  // 30 fps for input animations is usually sufficient for now
  fps?: number
  pelvis_ground_reference?: PelvisGroundReference
  source_root?: Object3D
}
