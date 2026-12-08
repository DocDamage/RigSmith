import { AnimationClip, AnimationMixer, Bone, Group, LoopOnce, Quaternion, QuaternionKeyframeTrack, Skeleton, SkinnedMesh, Vector3, VectorKeyframeTrack } from 'three'
import { describe, expect, it } from 'vitest'
import { ImportedAnimationRetargeter } from './ImportedAnimationRetargeter'
import { capture_imported_rig, prepare_imported_motion } from './ImportedMotionSource'
import { AnimationLibrary } from './AnimationLibrary'
import { AnimationLoader } from './AnimationLoader'
import { SkeletonType } from '../../enums/SkeletonType'

function humanoid (arm_drop: number, spine_joints: number): { scene: Group, mesh: SkinnedMesh, bones: Map<string, Bone> } {
  const scene = new Group()
  const bones = new Map<string, Bone>()
  const add = (name: string, xyz: [number, number, number], parent?: Bone): Bone => {
    const bone = new Bone()
    bone.name = name
    bone.position.set(...xyz)
    const parent_node = parent ?? scene
    parent_node.add(bone)
    bones.set(name, bone)
    return bone
  }
  const root = add('root', [0, 0, 0])
  const pelvis = add('pelvis', [0, 1, 0], root)
  let chest = pelvis
  for (let i = 1; i <= spine_joints; i++) {
    chest = add(`spine_0${i}`, [0, 0.4 / spine_joints, 0], chest)
  }
  add('head', [0, 0.16, 0], add('neck_01', [0, 0.12, 0], chest))
  for (const [side, sign] of [['l', 1], ['r', -1]] as const) {
    const shoulder = add(`clavicle_${side}`, [sign * 0.06, 0, 0], chest)
    const upper_arm = add(`upperarm_${side}`, [sign * 0.12, 0, 0], shoulder)
    upper_arm.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), -sign * arm_drop)
    const lower_arm = add(`lowerarm_${side}`, [sign * 0.26, 0, 0], upper_arm)
    const palm = add(`hand_${side}`, [sign * 0.24, 0, 0], lower_arm)
    add(`middle_01_${side}`, [sign * 0.08, 0, 0], palm)
    add(`index_01_${side}`, [sign * 0.07, 0, 0.025], palm)
    add(`pinky_01_${side}`, [sign * 0.05, 0, -0.025], palm)
    const thigh = add(`thigh_${side}`, [sign * 0.1, -0.08, 0], pelvis)
    const calf = add(`calf_${side}`, [0, -0.42, 0], thigh)
    const foot = add(`foot_${side}`, [0, -0.42, 0], calf)
    add(`ball_${side}`, [0, -0.08, 0.13], foot)
  }
  const mesh = new SkinnedMesh()
  scene.add(mesh)
  scene.updateMatrixWorld(true)
  mesh.bind(new Skeleton(Array.from(bones.values())))
  return { scene, mesh, bones }
}

describe('ImportedAnimationRetargeter', () => {
  it('preserves shoulder, elbow, and grip directions across A-pose and T-pose rigs through the last frame', () => {
    const source = humanoid(Math.PI / 4, 5)
    const target = humanoid(0, 3)
    const duration = Math.fround(0.6)
    const track = (name: string, axis: Vector3, delta: number): QuaternionKeyframeTrack => {
      const rest = source.bones.get(name)!.quaternion
      const end = rest.clone().multiply(new Quaternion().setFromAxisAngle(axis, delta))
      return new QuaternionKeyframeTrack(name + '.quaternion', [0, duration], [...rest.toArray(), ...end.toArray()])
    }
    const clip = new AnimationClip('Draw and release', duration, [
      track('spine_05', new Vector3(0, 1, 0), 0.7),
      track('clavicle_l', new Vector3(0, 1, 0), -0.45),
      track('upperarm_l', new Vector3(0, 0, 1), 0.5),
      track('lowerarm_l', new Vector3(0, 1, 0), -1.1),
      track('hand_l', new Vector3(0, 0, 1), 0.3)
    ])
    const baked = ImportedAnimationRetargeter.create(source.scene, target.mesh).retarget(clip, clip.name)
    const times = baked.tracks.find(track => track.name === 'lowerarm_l.quaternion')!.times
    expect(times.length).toBe(19)
    expect(times[times.length - 1]).toBe(duration)

    const source_mixer = new AnimationMixer(source.scene)
    const target_mixer = new AnimationMixer(target.scene)
    for (const [mixer, motion] of [[source_mixer, clip], [target_mixer, baked]] as const) {
      const action = mixer.clipAction(motion).setLoop(LoopOnce, 1)
      action.clampWhenFinished = true
      action.play()
    }
    const direction = (bones: Map<string, Bone>, a: string, b: string): Vector3 => {
      return bones.get(b)!.getWorldPosition(new Vector3()).sub(bones.get(a)!.getWorldPosition(new Vector3())).normalize()
    }
    for (const time of [0, 0.3, duration]) {
      source_mixer.setTime(time)
      target_mixer.setTime(time)
      for (const [from, to] of [
        ['clavicle_l', 'upperarm_l'], ['upperarm_l', 'lowerarm_l'],
        ['lowerarm_l', 'hand_l'], ['hand_l', 'middle_01_l']
      ]) {
        expect(direction(source.bones, from, to).angleTo(direction(target.bones, from, to))).toBeLessThan(0.01)
      }
    }
  })

  it('preserves low pelvis height and vertical motion when the source rig starts seated', () => {
    const source = humanoid(0, 3)
    source.scene.position.y = 2
    source.scene.scale.setScalar(10)
    source.bones.get('pelvis')!.position.y = 0.15
    for (const side of ['l', 'r']) {
      source.bones.get(`thigh_${side}`)!.rotation.x = -Math.PI / 2
    }
    const target = humanoid(0, 3)
    const clip = new AnimationClip('Seated', 1, [
      new VectorKeyframeTrack('pelvis.position', [0, 1], [0, 0.15, 0, 0, 0.35, 0])
    ])

    const baked = ImportedAnimationRetargeter.create(source.scene, target.mesh).retarget(clip, clip.name)
    const positions = baked.tracks.find(track => track.name === 'pelvis.position')!.values
    // Both rigs have the same leg lengths even though the source bind pose starts seated.
    expect(Math.abs(positions[1])).toBeLessThan(0.3)
    expect(positions[positions.length - 2] - positions[1]).toBeCloseTo(0.2)
  })

  it('keeps an airborne clip off the ground and retains animated armature motion', () => {
    const source = humanoid(0, 3)
    source.scene.name = 'Armature'
    const target = humanoid(0, 3)
    const clip = new AnimationClip('Airborne', 1, [
      new VectorKeyframeTrack('Armature.position', [0, 1], [0, 0.5, 0, 0, 0.8, 0])
    ])
    const baked = ImportedAnimationRetargeter.create(source.scene, target.mesh).retarget(clip, clip.name)
    const positions = baked.tracks.find(track => track.name === 'pelvis.position')!.values
    expect(positions[1]).toBeCloseTo(1.5)
    expect(positions[positions.length - 2]).toBeCloseTo(1.8)
  })

  it('preserves height when the imported bind pose is already airborne', () => {
    const source = humanoid(0, 3)
    source.bones.get('pelvis')!.position.y = 2.5
    const target = humanoid(0, 3)
    const clip = new AnimationClip('Midair', 1, [
      new VectorKeyframeTrack('pelvis.position', [0, 1], [0, 2.5, 0, 0, 2.8, 0])
    ])
    const baked = ImportedAnimationRetargeter.create(source.scene, target.mesh).retarget(clip, clip.name)
    const positions = baked.tracks.find(track => track.name === 'pelvis.position')!.values
    expect(positions[1]).toBeCloseTo(2.5)
    expect(positions[positions.length - 2]).toBeCloseTo(2.8)
  })

  it('measures motion from our bind pose when the file opens on its first frame', () => {
    // FBX exports from game engines bind the skin at frame 0, so the file opens mid-stance
    const source = humanoid(0, 5)
    const target = humanoid(Math.PI / 6, 3)
    const x = new Vector3(1, 0, 0)
    const y = new Vector3(0, 1, 0)
    const stance: Array<[string, Vector3, number, number]> = [
      // bone, axis, first frame angle, last frame angle
      ['pelvis', y, 0.5, -0.2],
      ['spine_02', x, 0.4, 0.1],
      ['neck_01', x, 0.6, -0.2],
      ['upperarm_l', y, -0.7, 0.3],
      ['lowerarm_l', y, -1.3, -0.4],
      ['thigh_l', x, -0.8, -0.1],
      ['calf_l', x, 1.2, 0.3]
    ]
    const duration = 1
    const clip = new AnimationClip('Sword stance', duration, stance.map(([name, axis, first, last]) =>
      new QuaternionKeyframeTrack(name + '.quaternion', [0, duration], [
        ...new Quaternion().setFromAxisAngle(axis, first).toArray(),
        ...new Quaternion().setFromAxisAngle(axis, last).toArray()
      ])))
    for (const [name, axis, first] of stance) source.bones.get(name)!.quaternion.setFromAxisAngle(axis, first)
    source.scene.updateMatrixWorld(true)

    const baked = ImportedAnimationRetargeter.create(source.scene, target.mesh).retarget(clip, clip.name)

    const source_mixer = new AnimationMixer(source.scene)
    const target_mixer = new AnimationMixer(target.scene)
    for (const [mixer, motion] of [[source_mixer, clip], [target_mixer, baked]] as const) {
      const action = mixer.clipAction(motion).setLoop(LoopOnce, 1)
      action.clampWhenFinished = true
      action.play()
    }
    const direction = (bones: Map<string, Bone>, a: string, b: string): Vector3 =>
      bones.get(b)!.getWorldPosition(new Vector3()).sub(bones.get(a)!.getWorldPosition(new Vector3())).normalize()
    for (const time of [0, 0.5, duration]) {
      source_mixer.setTime(time)
      target_mixer.setTime(time)
      for (const [from, to, tolerance] of [
        // the spines have different joint counts, so they curve a little differently between the ends
        ['thigh_r', 'thigh_l', 0.01], ['pelvis', 'neck_01', 0.1], ['clavicle_r', 'clavicle_l', 0.01], ['neck_01', 'head', 0.01],
        ['upperarm_l', 'lowerarm_l', 0.01], ['lowerarm_l', 'hand_l', 0.01],
        ['thigh_l', 'calf_l', 0.01], ['calf_l', 'foot_l', 0.01]
      ] as const) {
        expect(direction(source.bones, from, to).angleTo(direction(target.bones, from, to)), `${from} to ${to} at ${time}s`)
          .toBeLessThan(tolerance)
      }
    }
  })

  it('refits a stored source motion for a differently proportioned character', async () => {
    const source = humanoid(0, 3)
    source.scene.name = 'Armature'
    const clip = new AnimationClip('Airborne', 1, [
      new VectorKeyframeTrack('Armature.position', [0, 1], [0, 0.5, 0, 0, 0.8, 0])
    ])
    const rig = capture_imported_rig(source.scene)
    const motion = AnimationClip.toJSON(prepare_imported_motion(clip, rig))
    const library = new AnimationLibrary(new AnimationLoader())
    library.reset(SkeletonType.Human, 1)
    const [entry] = library.add_loaded_clips([{
      original_animation_clip: clip,
      display_animation_clip: clip.clone(),
      metadata: { source_type: 'saved-native', tags: [] },
      imported_motion: { rig, clip: motion }
    }])
    const start_height = async (): Promise<number> =>
      (await library.load(entry.id)).clip_pair!.display_animation_clip.tracks.find(track => track.name === 'pelvis.position')!.values[1]

    library.set_humanoid_target(humanoid(0, 3).mesh)
    expect(await start_height()).toBeCloseTo(1.5)
    const taller = humanoid(0, 3)
    taller.bones.forEach(bone => { bone.position.multiplyScalar(1.4) })
    taller.scene.updateMatrixWorld(true)
    taller.mesh.skeleton.calculateInverses()
    library.set_humanoid_target(taller.mesh)
    expect(await start_height()).toBeCloseTo(2.1)
  })
})
