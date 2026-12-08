import { type AnimationClip, AnimationMixer, type Bone, LoopOnce, Object3D, Quaternion, type SkinnedMesh, Vector3 } from 'three'

export interface SoleInfluence {
  name: string
  local_point: Vector3
  weight: number
}

export type SoleSamples = SoleInfluence[][]

export function sample_character_soles (meshes: SkinnedMesh[], floor_y: number, height: number): SoleSamples {
  const cells = new Map<string, { y: number, influences: SoleInfluence[] }>()
  const cell_size = Math.max(0.008, height / 80)
  const vertex = new Vector3()
  const world = new Vector3()
  const bind = new Vector3()
  for (const mesh of meshes) {
    const geometry = mesh.geometry
    const positions = geometry.getAttribute('position')
    const joints = geometry.getAttribute('skinIndex')
    const weights = geometry.getAttribute('skinWeight')
    if (positions === undefined || joints === undefined || weights === undefined) continue
    const foot_sides = mesh.skeleton.bones.map(bone => /^(?:foot|ball)_([lr])(?:$|_)/.exec(bone.name)?.[1])
    const visited = new Uint8Array(positions.count)
    const count = geometry.index?.count ?? positions.count
    for (let i = 0; i < count; i++) {
      const index = geometry.index?.getX(i) ?? i
      if (visited[index] !== 0) continue
      visited[index] = 1
      vertex.fromBufferAttribute(positions, index)
      world.copy(vertex).applyMatrix4(mesh.matrixWorld)
      if (world.y > floor_y + height * 0.04) continue
      const side = foot_sides[joints.getX(index)]
      if (side === undefined || weights.getX(index) <= 0) continue
      const key = `${side}:${Math.floor(world.x / cell_size)}:${Math.floor(world.z / cell_size)}`
      const previous = cells.get(key)
      if (previous !== undefined && previous.y <= world.y) continue
      bind.copy(vertex).applyMatrix4(mesh.bindMatrix)
      const influences: SoleInfluence[] = []
      for (let slot = 0; slot < 4; slot++) {
        const joint = joints.getComponent(index, slot)
        const weight = weights.getComponent(index, slot)
        if (weight <= 0 || mesh.skeleton.bones[joint] === undefined) continue
        influences.push({
          name: mesh.skeleton.bones[joint].name,
          local_point: bind.clone().applyMatrix4(mesh.skeleton.boneInverses[joint]),
          weight
        })
      }
      cells.set(key, { y: world.y, influences })
    }
  }
  return Array.from(cells.values(), cell => cell.influences)
}

/** Measures the sole height on a detached copy so sampling never moves the live rig. */
export class FootGrounding {
  private readonly rig = new Object3D()
  private readonly contacts: Array<Array<{ bone: Object3D, point: Vector3, weight: number }>> = []

  constructor (bones: Bone[], position_scale: number, private readonly floor_y: number, soles: SoleSamples = []) {
    const root = bones.find(bone => bone.name === 'root')
    if (root === undefined) return

    const copy = root.clone(true)
    this.rig.add(copy)
    const parent = root.parent
    if (parent !== null) {
      parent.updateWorldMatrix(true, false)
      parent.matrixWorld.decompose(this.rig.position, this.rig.quaternion, this.rig.scale)
    }
    for (const influences of soles) {
      const resolved = influences.flatMap(influence => {
        const bone = copy.getObjectByName(influence.name)
        return bone === undefined ? [] : [{ bone, point: influence.local_point, weight: influence.weight }]
      })
      if (resolved.length === influences.length && resolved.length > 0) this.contacts.push(resolved)
    }
    if (this.contacts.length === 0) {
      for (const name of ['foot_l', 'ball_l', 'ball_leaf_l', 'foot_r', 'ball_r', 'ball_leaf_r']) {
        const bone = copy.getObjectByName(name)
        if (bone === undefined) continue
        const sole = bone.getWorldPosition(new Vector3())
        sole.y = floor_y
        this.contacts.push([{ bone, point: bone.worldToLocal(sole).multiplyScalar(position_scale), weight: 1 }])
      }
    }
    copy.traverse(bone => { bone.position.multiplyScalar(position_scale) })
  }

  public lowest_sole (clip: AnimationClip): number {
    if (this.contacts.length === 0) return 0
    const mixer = new AnimationMixer(this.rig)
    const action = mixer.clipAction(clip)
    action.setLoop(LoopOnce, 1)
    action.clampWhenFinished = true
    action.play()

    const samples = Math.max(1, Math.ceil(clip.duration * 30))
    const point = new Vector3()
    let lowest = Infinity
    try {
      for (let sample = 0; sample <= samples; sample++) {
        mixer.setTime(clip.duration * sample / samples)
        this.rig.updateMatrixWorld(true)
        for (const contact of this.contacts) {
          let height = 0
          for (const { bone, point: local, weight } of contact) height += point.copy(local).applyMatrix4(bone.matrixWorld).y * weight
          lowest = Math.min(lowest, height - this.floor_y)
        }
      }
    } finally {
      mixer.stopAllAction()
      mixer.uncacheRoot(this.rig)
    }
    return lowest
  }

  public static offset_height (values: Float32Array, offset: number, parent_rotation: Quaternion): void {
    const local_offset = new Vector3(0, offset, 0).applyQuaternion(parent_rotation.clone().invert())
    for (let i = 0; i < values.length; i += 3) {
      values[i] += local_offset.x
      values[i + 1] += local_offset.y
      values[i + 2] += local_offset.z
    }
  }
}
