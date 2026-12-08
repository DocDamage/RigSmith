import { AnimationClip, type AnimationClipJSON, Bone, Group, type Object3D, PropertyBinding, Quaternion, QuaternionKeyframeTrack, VectorKeyframeTrack } from 'three'

interface RigNode {
  name: string
  uuid: string
  parent: number
  bone: boolean
  position: [number, number, number]
  rotation: [number, number, number, number]
  scale: [number, number, number]
}

export interface ImportedMotionSource {
  rig: RigNode[]
  clip: AnimationClipJSON
}

/** Keep the bind hierarchy and motion without retaining character meshes, textures, or props. */
export function capture_imported_rig (scene: Object3D): RigNode[] {
  const required = new Set<Object3D>()
  scene.traverse(node => {
    if (!(node instanceof Bone)) return
    for (let current: Object3D | null = node; current !== null; current = current.parent) {
      required.add(current)
      if (current === scene) break
    }
  })

  const rig: RigNode[] = []
  const indices = new Map<Object3D, number>()
  scene.traverse(node => {
    if (!required.has(node)) return
    indices.set(node, rig.length)
    rig.push({
      name: node.name,
      uuid: node.uuid,
      parent: node.parent === null ? -1 : indices.get(node.parent) ?? -1,
      bone: node instanceof Bone,
      position: node.position.toArray(),
      rotation: node.quaternion.toArray(),
      scale: node.scale.toArray()
    })
  })
  return rig
}

export function restore_imported_rig (rig: RigNode[]): Object3D {
  const nodes: Object3D[] = []
  for (const data of rig) {
    const node = data.bone ? new Bone() : new Group()
    node.name = data.name
    node.uuid = data.uuid
    node.position.fromArray(data.position)
    node.quaternion.fromArray(data.rotation)
    node.scale.fromArray(data.scale)
    if (data.parent !== -1) nodes[data.parent].add(node)
    nodes.push(node)
  }
  return nodes[0]
}

export function prepare_imported_motion (clip: AnimationClip, rig: RigNode[]): AnimationClip {
  const bindings = new Map<string, RigNode>()
  for (const node of rig) {
    if (node.name !== '' && !bindings.has(node.name)) bindings.set(node.name, node)
    bindings.set(node.uuid, node)
  }
  const rotation = new Quaternion()
  const tracks = clip.tracks.flatMap(track => {
    let binding: ReturnType<typeof PropertyBinding.parseTrackName>
    try {
      binding = PropertyBinding.parseTrackName(track.name)
    } catch {
      return []
    }
    const property = binding.propertyName
    const node = binding.objectName === 'bones'
      ? bindings.get(binding.objectIndex)
      : (binding.nodeName === undefined ? rig[0] : bindings.get(binding.nodeName))
    const size = property === 'quaternion' ? 4 : 3
    if (node === undefined || !['position', 'quaternion', 'scale'].includes(property)) return []
    // glTF cubic spline tracks store an in-tangent and an out-tangent beside each value.
    // Bake the interpolator before saving because Three.js clip JSON only stores standard interpolation.
    const factory = (track as typeof track & {
      createInterpolant?: (() => { evaluate: (time: number) => ArrayLike<number> }) & { isInterpolantFactoryMethodGLTFCubicSpline?: boolean }
    }).createInterpolant
    const cubic = factory?.isInterpolantFactoryMethodGLTFCubicSpline === true && track.getValueSize() === size * 3
    if (!cubic && track.getValueSize() !== size) return []

    const times: number[] = []
    const values: number[] = []
    const interpolant = cubic ? factory.call(track) : undefined
    const start = track.times[0]
    const end = track.times[track.times.length - 1]
    const samples = cubic ? Math.max(1, Math.ceil((end - start) * 60)) + 1 : track.times.length
    for (let i = 0; i < samples; i++) {
      const time = cubic ? Math.fround(start + (end - start) * i / (samples - 1)) : track.times[i]
      const value = Array.from(interpolant?.evaluate(time) ?? track.values.subarray(i * size, (i + 1) * size))
      if (!Number.isFinite(time) || time < 0 || (times.length > 0 && time <= times[times.length - 1]) ||
          !value.every(Number.isFinite)) continue
      if (property === 'quaternion') {
        rotation.fromArray(value)
        if (rotation.lengthSq() < 1e-8) continue
        rotation.normalize().toArray(value)
      }
      times.push(time)
      values.push(...value)
    }
    if (times.length === 0) return []
    const Track = property === 'quaternion' ? QuaternionKeyframeTrack : VectorKeyframeTrack
    return [new Track(`${node.uuid}.${property}`, times, values, cubic ? undefined : track.getInterpolation())]
  })
  return new AnimationClip(clip.name, clip.duration, tracks, clip.blendMode).optimize()
}
