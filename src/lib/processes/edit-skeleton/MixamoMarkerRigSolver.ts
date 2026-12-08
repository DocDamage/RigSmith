import { Box3, MathUtils, type Mesh, type Object3D, Quaternion, Vector3, type Bone, type Skeleton } from 'three'

export interface MixamoMarkers {
  chin: Vector3
  groin: Vector3
  wrist_l: Vector3
  wrist_r: Vector3
  elbow_l: Vector3
  elbow_r: Vector3
  knee_l: Vector3
  knee_r: Vector3
  ankle_l: Vector3
  ankle_r: Vector3
}

/**
 * Fits Mesh2Motion's Human skeleton to the placed landmarks in world space
 * and aligns bone rotations to match the character's pose.
 */
export class MixamoMarkerRigSolver {
  /** Recover the landmarks from the fitted joints when returning from the 3D editor. */
  public static landmarks_from_torso (neck: Vector3, pelvis: Vector3, bounds: Box3): Pick<MixamoMarkers, 'chin' | 'groin'> {
    const height = Math.max(bounds.max.y - bounds.min.y, 0.25)
    const torso = Math.max((neck.y - pelvis.y) / 0.85, height * 0.18)
    return {
      chin: new Vector3(neck.x, neck.y + torso * 0.03, 2 * neck.z - pelvis.z),
      groin: new Vector3(pelvis.x, pelvis.y - torso * 0.12, pelvis.z)
    }
  }

  /**
   * Computes sensible initial marker positions in world space from the
   * character mesh's bounding box (assumed upright on Y, facing +Z).
   */
  public static default_markers_from_bounds (bounds: Box3): MixamoMarkers {
    const size = bounds.getSize(new Vector3())
    const center = bounds.getCenter(new Vector3())
    const h = Math.max(size.y, 0.2)
    const w = Math.max(size.x, 0.2)
    const min_y = bounds.min.y

    const arm_half_span = Math.max(w * 0.41, h * 0.34)
    const elbow_half_span = Math.max(w * 0.26, h * 0.20)
    const knee_x = Math.max(w * 0.085, h * 0.065)
    const ankle_y = min_y + h * 0.045

    return {
      chin: new Vector3(center.x, min_y + h * 0.83, center.z + size.z * 0.06),
      groin: new Vector3(center.x, min_y + h * 0.48, center.z),
      wrist_l: new Vector3(center.x + arm_half_span, min_y + h * 0.77, center.z),
      wrist_r: new Vector3(center.x - arm_half_span, min_y + h * 0.77, center.z),
      elbow_l: new Vector3(center.x + elbow_half_span, min_y + h * 0.78, center.z - size.z * 0.02),
      elbow_r: new Vector3(center.x - elbow_half_span, min_y + h * 0.78, center.z - size.z * 0.02),
      knee_l: new Vector3(center.x + knee_x, min_y + h * 0.27, center.z + size.z * 0.03),
      knee_r: new Vector3(center.x - knee_x, min_y + h * 0.27, center.z + size.z * 0.03),
      ankle_l: new Vector3(center.x + knee_x, ankle_y, center.z),
      ankle_r: new Vector3(center.x - knee_x, ankle_y, center.z)
    }
  }

  /** Snap automatic arm seeds to the centers of the mesh cross-sections they lie on. */
  public static refine_default_arm_markers (root: Object3D, bounds: Box3, markers: MixamoMarkers): void {
    const height = bounds.max.y - bounds.min.y
    if (height <= 0 || bounds.max.x - bounds.min.x < height * 0.72) return
    const samples = [markers.wrist_l, markers.wrist_r, markers.elbow_l, markers.elbow_r]
      .map(marker => ({ marker, y: [] as number[], z: [] as number[] }))
    const position = new Vector3()
    root.traverse(node => {
      if (!(node as Mesh).isMesh) return
      const positions = (node as Mesh).geometry.getAttribute('position')
      if (positions === undefined) return
      for (let i = 0; i < positions.count; i++) {
        position.fromBufferAttribute(positions, i).applyMatrix4(node.matrixWorld)
        for (const { marker, y, z } of samples) {
          if (Math.abs(marker.x - position.x) > height * 0.012 ||
              Math.abs(marker.y - position.y) > height * 0.12) continue
          y.push(position.y)
          z.push(position.z)
        }
      }
    })
    for (const { marker, y, z } of samples) {
      if (y.length < 12) continue
      const low = Math.floor(y.length * 0.15)
      const high = y.length - low - 1
      y.sort((a, b) => a - b)
      z.sort((a, b) => a - b)
      marker.y = (y[low] + y[high]) * 0.5
      marker.z = (z[low] + z[high]) * 0.5
    }
  }

  /**
   * Estimates an ArmExtensionControl offset (-25..25) when wrists hang very
   * tight against the torso in an A-pose so T-pose animations avoid hip clipping.
   */
  public static estimate_arm_extension_offset (markers: MixamoMarkers, bounds: Box3): number {
    const h = Math.max(bounds.max.y - bounds.min.y, 0.25)
    const torso_h = Math.max(markers.chin.y - markers.groin.y, h * 0.18)
    const shoulder_y = markers.chin.y - torso_h * 0.14
    const avg_wrist_y = (markers.wrist_l.y + markers.wrist_r.y) * 0.5
    const avg_wrist_span = Math.abs(markers.wrist_l.x - markers.wrist_r.x) * 0.5

    // If arms hang steep downward (wrists well below shoulder) and tight to hips,
    // apply a mild outward spread; otherwise keep 0.
    const drop_ratio = (shoulder_y - avg_wrist_y) / h
    if (drop_ratio > 0.22 && avg_wrist_span < h * 0.28) {
      return Math.min(18, Math.round((drop_ratio - 0.15) * 45))
    }
    return 0
  }

  /**
   * Repositions and re-orients the Human skeleton bones in place so that the
   * rig matches the placed Mixamo markers and mesh bounding box.
   */
  public static apply_markers_to_skeleton (
    skeleton: Skeleton,
    markers: MixamoMarkers,
    mesh_bounds: Box3
  ): void {
    if (skeleton.bones.length === 0) {
      return
    }

    skeleton.bones[0].updateWorldMatrix(true, true)

    const bone_map = new Map<string, Bone>()
    const rest_world_pos = new Map<string, Vector3>()
    const rest_world_rot = new Map<string, Quaternion>()

    for (const bone of skeleton.bones) {
      bone_map.set(bone.name, bone)
      const wp = new Vector3()
      const wq = new Quaternion()
      bone.getWorldPosition(wp)
      bone.getWorldQuaternion(wq)
      rest_world_pos.set(bone.name, wp)
      rest_world_rot.set(bone.name, wq)
    }

    const targets = this.compute_target_world_positions(markers, mesh_bounds, rest_world_pos)

    // Precompute rest child direction for every bone so we can re-orient parent bones
    // after translating joints (similar to IndependentBoneMovement).
    const rest_child_dir = new Map<string, Vector3>()
    for (const bone of skeleton.bones) {
      const dir = this.average_bone_child_direction(bone, (b) => rest_world_pos.get(b.name))
      if (dir !== null) {
        rest_child_dir.set(bone.name, dir)
      }
    }

    // Walk top-down in hierarchy order so parent rotations/positions are finalized cleanly.
    const root_bones = skeleton.bones.filter(b => b.parent === null || !(b.parent as Bone).isBone)
    const ordered_bones: Bone[] = []
    const visit = (bone: Bone): void => {
      ordered_bones.push(bone)
      bone.children.forEach((child) => {
        if ((child as Bone).isBone) {
          visit(child as Bone)
        }
      })
    }
    root_bones.forEach(visit)

    // Pass 1: Move every bone with a target world position into place
    for (const bone of ordered_bones) {
      const target_pos = targets.get(bone.name)
      if (target_pos === undefined || bone.parent === null) {
        continue
      }
      const local_pos = target_pos.clone()
      bone.parent.worldToLocal(local_pos)
      bone.position.copy(local_pos)
      bone.updateWorldMatrix(true, true)
    }

    // Pass 2: Aim each non-finger bone toward its new child direction while keeping
    // its children pinned at their computed target world positions.
    const is_finger_bone = (name: string): boolean => {
      return /(thumb|index|middle|ring|pinky)_/i.test(name)
    }

    for (const bone of ordered_bones) {
      if (bone.name === 'root' || is_finger_bone(bone.name)) {
        continue
      }

      const old_dir = rest_child_dir.get(bone.name)
      const orig_rot = rest_world_rot.get(bone.name)
      if (old_dir === undefined || orig_rot === undefined) {
        continue
      }

      // Use the exact target world positions of direct bone children so ancestor
      // rotations never drift grandchild targets down the chain.
      const child_world_positions = new Map<string, Vector3>()
      bone.children.forEach((child) => {
        if ((child as Bone).isBone) {
          const target = targets.get(child.name)
          if (target !== undefined) {
            child_world_positions.set(child.name, target.clone())
          } else {
            const wp = new Vector3()
            child.getWorldPosition(wp)
            child_world_positions.set(child.name, wp)
          }
        }
      })

      const new_dir = this.average_bone_child_direction(bone, (b) => {
        return child_world_positions.get(b.name)
      })
      if (new_dir === null) {
        continue
      }

      const delta = new Quaternion().setFromUnitVectors(old_dir, new_dir)
      const target_world_rot = delta.multiply(orig_rot.clone())

      const parent_world_rot = new Quaternion()
      if (bone.parent !== null && 'getWorldQuaternion' in bone.parent) {
        bone.parent.getWorldQuaternion(parent_world_rot)
      }
      bone.quaternion.copy(parent_world_rot.invert().multiply(target_world_rot))
      bone.updateWorldMatrix(true, true)

      // Re-pin direct children to their target world positions
      bone.children.forEach((child) => {
        if (!(child as Bone).isBone) return
        const child_target = child_world_positions.get(child.name)
        if (child_target === undefined) return
        const local_pos = child_target.clone()
        bone.worldToLocal(local_pos)
        child.position.copy(local_pos)
        child.updateWorldMatrix(true, true)
      })
    }

    // Pass 3: Position finger bones relative to the new hand bone position & forearm direction
    this.fit_fingers_to_hand(bone_map, rest_world_pos, markers, mesh_bounds, 'l')
    this.fit_fingers_to_hand(bone_map, rest_world_pos, markers, mesh_bounds, 'r')

    skeleton.bones[0].updateWorldMatrix(true, true)
  }

  private static compute_target_world_positions (
    markers: MixamoMarkers,
    mesh_bounds: Box3,
    rest_world_pos: Map<string, Vector3>
  ): Map<string, Vector3> {
    const targets = new Map<string, Vector3>()
    const char_height = Math.max(mesh_bounds.max.y - mesh_bounds.min.y, 0.25)
    const torso_height = Math.max(markers.chin.y - markers.groin.y, char_height * 0.18)
    const head_height = Math.max(mesh_bounds.max.y - markers.chin.y, char_height * 0.08)

    const pelvis_pos = new Vector3(
      markers.groin.x,
      markers.groin.y + torso_height * 0.12,
      markers.groin.z
    )
    const chest_top_y = markers.chin.y - torso_height * 0.14
    const chest_top = new Vector3(
      markers.chin.x,
      chest_top_y,
      (markers.groin.z + markers.chin.z) * 0.5
    )

    targets.set('pelvis', pelvis_pos)
    targets.set('spine_01', pelvis_pos.clone().lerp(chest_top, 0.24))
    targets.set('spine_02', pelvis_pos.clone().lerp(chest_top, 0.54))
    targets.set('spine_03', pelvis_pos.clone().lerp(chest_top, 0.84))

    const neck_pos = new Vector3(
      markers.chin.x,
      markers.chin.y - torso_height * 0.03,
      (markers.groin.z + markers.chin.z) * 0.5
    )
    const head_pos = new Vector3(
      markers.chin.x,
      markers.chin.y + head_height * 0.35,
      markers.chin.z * 0.5 + markers.groin.z * 0.5
    )
    const head_leaf_pos = new Vector3(
      markers.chin.x,
      mesh_bounds.max.y - head_height * 0.04,
      head_pos.z
    )

    targets.set('neck_01', neck_pos)
    targets.set('head', head_pos)
    targets.set('head_leaf', head_leaf_pos)

    // Arms (left = +X, right = -X)
    const apply_arm = (side: 'l' | 'r', elbow: Vector3, wrist: Vector3): void => {
      const sign = side === 'l' ? 1 : -1
      const dx_to_elbow = Math.abs(elbow.x - chest_top.x)
      const shoulder_x = chest_top.x + sign * Math.max(char_height * 0.075, Math.min(dx_to_elbow * 0.45, char_height * 0.16))
      const shoulder_y = chest_top.y
      const shoulder_z = chest_top.z * 0.6 + elbow.z * 0.4
      const upperarm_pos = new Vector3(shoulder_x, shoulder_y, shoulder_z)
      const clavicle_pos = chest_top.clone().lerp(upperarm_pos, 0.32)

      targets.set(`clavicle_${side}`, clavicle_pos)
      targets.set(`upperarm_${side}`, upperarm_pos)
      targets.set(`lowerarm_${side}`, elbow.clone())
      targets.set(`hand_${side}`, wrist.clone())
    }

    apply_arm('l', markers.elbow_l, markers.wrist_l)
    apply_arm('r', markers.elbow_r, markers.wrist_r)

    // Legs
    const rest_foot_z = rest_world_pos.get('foot_l')?.z ?? 0
    const rest_ball_z = rest_world_pos.get('ball_l')?.z ?? 0.14
    const rest_ball_leaf_z = rest_world_pos.get('ball_leaf_l')?.z ?? 0.22
    const rest_height = Math.max((rest_world_pos.get('head_leaf')?.y ?? 1.7) - (rest_world_pos.get('ball_l')?.y ?? 0), 0.2)
    const foot_len_scale = char_height / rest_height

    const apply_leg = (side: 'l' | 'r', knee: Vector3, ankle: Vector3): void => {
      const sign = side === 'l' ? 1 : -1
      const hip_offset_x = Math.max(Math.abs(knee.x - pelvis_pos.x) * 0.88, char_height * 0.045)
      const thigh_pos = new Vector3(
        pelvis_pos.x + sign * hip_offset_x,
        pelvis_pos.y - torso_height * 0.04,
        pelvis_pos.z
      )
      const ball_y = ankle.y - char_height * 0.035
      const ball_z_offset = (rest_ball_z - rest_foot_z) * foot_len_scale
      const leaf_z_offset = (rest_ball_leaf_z - rest_ball_z) * foot_len_scale

      const ball_pos = new Vector3(ankle.x, ball_y, ankle.z + Math.max(ball_z_offset, char_height * 0.06))
      const ball_leaf_pos = new Vector3(ankle.x, ball_y, ball_pos.z + Math.max(leaf_z_offset, char_height * 0.04))

      targets.set(`thigh_${side}`, thigh_pos)
      targets.set(`calf_${side}`, knee.clone())
      targets.set(`foot_${side}`, ankle.clone())
      targets.set(`ball_${side}`, ball_pos)
      targets.set(`ball_leaf_${side}`, ball_leaf_pos)
    }

    apply_leg('l', markers.knee_l, markers.ankle_l)
    apply_leg('r', markers.knee_r, markers.ankle_r)

    return targets
  }

  private static fit_fingers_to_hand (
    bone_map: Map<string, Bone>,
    rest_world_pos: Map<string, Vector3>,
    markers: MixamoMarkers,
    mesh_bounds: Box3,
    side: 'l' | 'r'
  ): void {
    const hand_bone = bone_map.get(`hand_${side}`)
    const lowerarm_bone = bone_map.get(`lowerarm_${side}`)
    if (hand_bone === undefined || lowerarm_bone === undefined) {
      return
    }

    const rest_hand = rest_world_pos.get(`hand_${side}`)
    const rest_lowerarm = rest_world_pos.get(`lowerarm_${side}`)
    if (rest_hand === undefined || rest_lowerarm === undefined) {
      return
    }

    const rest_forearm_len = Math.max(rest_hand.distanceTo(rest_lowerarm), 0.05)
    const wrist = side === 'l' ? markers.wrist_l : markers.wrist_r
    const elbow = side === 'l' ? markers.elbow_l : markers.elbow_r
    const new_forearm_len = Math.max(wrist.distanceTo(elbow), 0.03)
    const char_height = Math.max(mesh_bounds.max.y - mesh_bounds.min.y, 0.25)
    let hand_scale = MathUtils.clamp(new_forearm_len / rest_forearm_len, char_height * 0.15, char_height * 2.5)

    // Orient hand to align its local child finger axis with the forearm direction
    const rest_dir = rest_hand.clone().sub(rest_lowerarm).normalize()
    const new_dir = wrist.clone().sub(elbow).normalize()
    const finger_rot = new Quaternion().setFromUnitVectors(rest_dir, new_dir)

    const finger_prefixes = ['thumb_', 'index_', 'middle_', 'ring_', 'pinky_']
    const finger_bones: Bone[] = []
    hand_bone.traverse((obj) => {
      if (obj !== hand_bone && (obj as Bone).isBone && finger_prefixes.some(p => obj.name.startsWith(p))) {
        finger_bones.push(obj as Bone)
      }
    })

    const horizontal = Math.abs(new_dir.x)
    if (horizontal > 0.8) {
      const tip_x = side === 'l' ? mesh_bounds.max.x : mesh_bounds.min.x
      const reach = (tip_x - wrist.x) / new_dir.x
      const template_reach = Math.max(0, ...finger_bones.map(bone => {
        const rest = rest_world_pos.get(bone.name)
        return rest?.clone().sub(rest_hand).dot(rest_dir) ?? 0
      }))
      if (template_reach > 1e-4 && reach > 0) {
        hand_scale = MathUtils.clamp(reach / template_reach, hand_scale * 0.65, hand_scale * 1.3)
      }
    }

    // Compute world target for each finger bone, then apply top-down
    const finger_targets = new Map<string, Vector3>()
    for (const fb of finger_bones) {
      const rest_fb = rest_world_pos.get(fb.name)
      if (rest_fb === undefined) continue
      const offset = rest_fb.clone().sub(rest_hand).multiplyScalar(hand_scale).applyQuaternion(finger_rot)
      finger_targets.set(fb.name, wrist.clone().add(offset))
    }

    for (const fb of finger_bones) {
      const target_pos = finger_targets.get(fb.name)
      if (target_pos === undefined || fb.parent === null) continue
      const local_pos = target_pos.clone()
      fb.parent.worldToLocal(local_pos)
      fb.position.copy(local_pos)
      fb.updateWorldMatrix(true, true)
    }
  }

  private static average_bone_child_direction (
    bone: Bone,
    get_world_pos: (b: Bone) => Vector3 | undefined
  ): Vector3 | null {
    const bone_pos = get_world_pos(bone) ?? new Vector3().setFromMatrixPosition(bone.matrixWorld)
    const avg = new Vector3()
    let count = 0

    bone.children.forEach((child) => {
      if (!(child as Bone).isBone) return
      const child_pos = get_world_pos(child as Bone)
      if (child_pos === undefined) return
      const diff = child_pos.clone().sub(bone_pos)
      if (diff.lengthSq() < 1e-8) return
      avg.add(diff.normalize())
      count++
    })

    if (count === 0 || avg.lengthSq() < 1e-8) {
      return null
    }
    return avg.normalize()
  }
}
