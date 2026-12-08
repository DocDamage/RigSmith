import { type AnimationClip, AnimationMixer, type Bone, Matrix4, type Object3D, Quaternion, Vector3 } from 'three'

type Chains = Record<string, string[]>
type Twist = (side: Landmarks, direction: Vector3, bone: Bone) => Vector3 | undefined
type Toward = [string, number] | ((side: Landmarks) => Vector3 | undefined)

/** Elbow and knee hinge axes, in the local space of the bones on either side of the joint */
export type JointHinges = Map<Bone, Vector3>

// A joint bent less than this is too straight to say which way it hinges
const MIN_BEND = 25 * Math.PI / 180
const SIDES = ['L', 'R']
const LIMBS = ['armL', 'armR', 'legL', 'legR']
const MAX_HINGE_SAMPLES = 120

// The target is at its bind pose, a T-pose or A-pose. Its knees fold straight back. Its
// elbows fold forward and a little down: measured on the RigSmith library clips
const ELBOW_FOLD_DROP = 17 * Math.PI / 180
// An upper arm this close to horizontal is held out like a T-pose or A-pose
const MAX_REST_ARM_DROP = 60 * Math.PI / 180

class Landmarks {
  private readonly bones = new Map<string, Bone>()

  constructor (bones: Bone[], private readonly chains: Chains, public readonly is_target: boolean) {
    // imported FBX rigs can repeat a name on an identity child. The outer bone is the one that moves
    for (const bone of bones) {
      if (!this.bones.has(bone.name)) this.bones.set(bone.name, bone)
    }
  }

  public bone (chain: string, index: number): Bone | undefined {
    const name = this.chains[chain]?.[index]
    return name === undefined || name === '' ? undefined : this.bones.get(name)
  }

  public at (chain: string, index: number): Vector3 | undefined {
    return this.bone(chain, index)?.getWorldPosition(new Vector3())
  }

  public between (from: [string, number], to: [string, number]): Vector3 | undefined {
    const start = this.at(...from)
    const end = this.at(...to)
    return start === undefined || end === undefined ? undefined : end.sub(start)
  }
}

/**
 * An elbow or knee only folds one way, around an axis fixed to the bones it joins. Find that
 * axis at the frame where the joint bends most, so limbs that start out straight still know it.
 * @param root - object the clip's tracks bind to. Its pose is restored afterwards
 */
export function measure_joint_hinges (root: Object3D, clip: AnimationClip, bones: Bone[], chains: Chains): JointHinges {
  const side = new Landmarks(bones, chains, false)
  const best = new Map<string, { bend: number, hinges: Array<[Bone, Vector3]> }>()
  const mixer = new AnimationMixer(root)
  mixer.clipAction(clip).play()
  const samples = Math.min(MAX_HINGE_SAMPLES, Math.max(1, Math.ceil(clip.duration * 30)))
  try {
    for (let sample = 0; sample <= samples; sample++) {
      mixer.setTime(clip.duration * sample / samples)
      root.updateMatrixWorld(true)
      for (const limb of LIMBS) {
        const upper = side.bone(limb, 0)
        const lower = side.bone(limb, 1)
        const upper_segment = side.between([limb, 0], [limb, 1])
        const lower_segment = side.between([limb, 1], [limb, 2])
        if (upper === undefined || lower === undefined || upper_segment === undefined || lower_segment === undefined) continue
        const bend = upper_segment.angleTo(lower_segment)
        if (bend <= MIN_BEND || bend <= (best.get(limb)?.bend ?? 0)) continue
        const axis = upper_segment.cross(lower_segment).normalize()
        best.set(limb, {
          bend,
          hinges: [upper, lower].map(bone => [bone, to_local_direction(bone, axis)])
        })
      }
    }
  } finally {
    // stopping the clip puts every bone it moved back where it was
    mixer.stopAllAction()
    mixer.uncacheRoot(root)
  }
  return new Map(Array.from(best.values()).flatMap(({ hinges }) => hinges))
}

/**
 * Animation files rarely carry a usable rest pose. FBX exports from game engines bind the
 * skin at the first frame, so the loaded skeleton is already crouched in a sword stance or
 * sitting. Retargeting measures every rotation from the source rest pose, so that stance
 * would be subtracted from the whole clip: the body leans, the arms twist and the head bends.
 *
 * This poses the source skeleton like the target's bind pose instead. Each mapped bone points
 * along the target's bone, and its twist comes from landmarks that do not depend on the
 * pose: hip and shoulder width, the palm, and the axis each elbow and knee folds around.
 * @param source_bones - imported skeleton, posed in place. Parents must come first
 * @param target_bones - target skeleton at its bind pose. It is only read
 * @param hinges - elbow and knee axes from measure_joint_hinges
 */
export function pose_source_like_target (
  source_bones: Bone[], source_chains: Chains,
  target_bones: Bone[], target_chains: Chains,
  hinges: JointHinges = new Map()
): void {
  const source = new Landmarks(source_bones, source_chains, false)
  const target = new Landmarks(target_bones, target_chains, true)
  update_world(source_bones)
  update_world(target_bones)

  const directions = (chain: string, index: number, toward: Toward): { bone: Bone, target_bone: Bone, from: Vector3, to: Vector3 } | undefined => {
    const bone = source.bone(chain, index)
    const target_bone = target.bone(chain, index)
    if (bone === undefined || target_bone === undefined) return undefined
    if (typeof toward !== 'function' && !is_descendant(source.bone(...toward), bone)) return undefined
    const direction_of = (side: Landmarks): Vector3 | undefined =>
      typeof toward === 'function' ? toward(side) : side.between([chain, index], toward)
    const from = direction_of(source)
    const to = direction_of(target)
    if (from === undefined || to === undefined || from.lengthSq() < 1e-12 || to.lengthSq() < 1e-12) return undefined
    return { bone, target_bone, from: from.normalize(), to: to.normalize() }
  }

  // twist rules in order of preference. A rule is only used if it works on both skeletons
  const align = (chain: string, index: number, toward: Toward, ...twists: Twist[]): void => {
    const found = directions(chain, index, toward)
    if (found === undefined) return
    const { bone, target_bone, from, to } = found
    const rotation = new Quaternion().setFromUnitVectors(from, to)
    for (const twist of twists) {
      const from_twist = perpendicular(twist(source, from, bone), from)
      const to_twist = perpendicular(twist(target, to, target_bone), to)
      if (from_twist === undefined || to_twist === undefined) continue
      rotation.copy(frame(to, to_twist)).multiply(frame(from, from_twist).invert())
      break
    }
    rotate_in_world(bone, rotation)
  }

  // nothing on the spine, neck, head or foot shows how they turn about their length. Unreal,
  // Mixamo and RigSmith rigs rest them bent against their parent but never turned, so set
  // only the bend and leave out whatever turn the file's first frame put there
  const bend = (chain: string, index: number, toward: Toward): void => {
    const found = directions(chain, index, toward)
    if (found === undefined) return
    const { bone, from, to } = found
    const parent = bone.parent?.getWorldQuaternion(new Quaternion()) ?? new Quaternion()
    bone.quaternion.setFromUnitVectors(to_local_direction(bone, from), to.applyQuaternion(parent.invert()))
    bone.updateMatrixWorld(true)
  }

  // pelvis: square the hips first so everything below inherits the target's facing
  align('pelvis', 0, side => side.between(['legR', 0], ['legL', 0]), side => side.between(['pelvis', 0], ['spine', 0]))

  // bones with nothing to aim at, like a second neck bone or a head without a top, keep the file's bend
  const head = source.bone('head', 1) ?? source.bone('head', 0)
  const pelvis = source.bone('pelvis', 0)
  const torso: Bone[] = []
  for (let node: Object3D | null = head ?? null; node !== null && node !== pelvis && (node as Bone).isBone === true; node = node.parent) {
    torso.unshift(node as Bone)
  }
  if (torso[0]?.parent === pelvis) torso.forEach(untwist)

  const spine = source_chains.spine ?? []
  spine.forEach((_name, index) => {
    const last = index === spine.length - 1
    if (last) align('spine', index, ['head', 0], chest_width)
    else bend('spine', index, ['spine', index + 1])
  })
  bend('head', 0, ['head', 1])
  bend('head', 1, head_top)

  for (const side of SIDES) {
    const arm = 'arm' + side
    align('shoulder' + side, 0, [arm, 0])
    if (is_rest_arm(source, arm)) {
      // the file is already in a rest pose, so its arm twist is the one to keep
      align(arm, 0, [arm, 1])
      align(arm, 1, [arm, 2])
    } else {
      align(arm, 0, [arm, 1], hinge(arm, hinges))
      // hands often carry the forearm roll in clips, so the palm is only a fallback
      align(arm, 1, [arm, 2], hinge(arm, hinges), palm(side))
    }
    const finger_root = ['Middle', 'Index', 'Ring'].map(name => 'fingers' + name + side)
      .find(chain => source.bone(chain, 0) !== undefined && target.bone(chain, 0) !== undefined)
    if (finger_root !== undefined) align(arm, 2, [finger_root, 0], palm(side))

    for (const finger of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) {
      const chain = 'fingers' + finger + side
      for (let index = 0; index < (source_chains[chain]?.length ?? 0) - 1; index++) align(chain, index, [chain, index + 1])
    }

    const leg = 'leg' + side
    align(leg, 0, [leg, 1], hinge(leg, hinges), toes(leg))
    align(leg, 1, [leg, 2], hinge(leg, hinges), toes(leg))
    bend(leg, 2, [leg, 3])
  }

  stand_on_floor(source, target)
}

// A bone at the top of the head: Mixamo's HeadTop_End or RigSmith's head_leaf
const HEAD_TOP = /(top|end|leaf|tip|nub)$/i

function head_top (side: Landmarks): Vector3 | undefined {
  const head = side.bone('head', 1)
  const top = head?.children.find(child => (child as Bone).isBone === true && HEAD_TOP.test(child.name) && child.position.lengthSq() > 1e-12)
  return head === undefined || top === undefined
    ? undefined
    : top.getWorldPosition(new Vector3()).sub(head.getWorldPosition(new Vector3()))
}

/** Take out the bone's turn about its offset from the parent, which runs along the parent's length */
function untwist (bone: Bone): void {
  if (bone.position.lengthSq() < 1e-12) return
  bone.quaternion.premultiply(twist_part(bone.quaternion, bone.position).invert())
  bone.updateMatrixWorld(true)
}

/** The part of a rotation that turns about the axis. What remains only bends the axis */
function twist_part (rotation: Quaternion, axis: Vector3): Quaternion {
  const unit = axis.clone().normalize()
  const along = unit.multiplyScalar(unit.dot(new Vector3(rotation.x, rotation.y, rotation.z)))
  const twist = new Quaternion(along.x, along.y, along.z, rotation.w)
  return twist.lengthSq() < 1e-12 ? new Quaternion() : twist.normalize()
}

function chest_width (side: Landmarks): Vector3 | undefined {
  return side.between(['shoulderR', 0], ['shoulderL', 0]) ?? side.between(['armR', 0], ['armL', 0])
}

function palm (arm_side: string): Twist {
  return side => side.between(['fingersPinky' + arm_side, 0], ['fingersIndex' + arm_side, 0])
}

function toes (leg: string): Twist {
  return side => side.between([leg, 2], [leg, 3]) ?? (side.is_target ? new Vector3(0, 0, 1) : undefined)
}

/**
 * The axis an elbow or knee folds around. The source's comes from the clip, the target's
 * from its bind pose. Both point the same way: upper segment crossed with the folded one.
 */
function hinge (limb: string, hinges: JointHinges): Twist {
  return (side, _direction, bone) => {
    const upper = side.between([limb, 0], [limb, 1])
    const lower = side.between([limb, 1], [limb, 2])
    if (upper === undefined || lower === undefined) return undefined
    if (!side.is_target) {
      const local = hinges.get(bone)
      if (local !== undefined) return local.clone().applyQuaternion(bone.getWorldQuaternion(new Quaternion()))
    }
    if (upper.angleTo(lower) > MIN_BEND) return upper.cross(lower)
    if (!side.is_target) return undefined
    const fold = limb.startsWith('arm') ? elbow_fold(upper) : perpendicular(new Vector3(0, 0, -1), upper)
    return fold === undefined ? undefined : upper.cross(fold)
  }
}

function elbow_fold (upper_arm: Vector3): Vector3 | undefined {
  const forward = perpendicular(new Vector3(0, 0, 1), upper_arm)
  const down = perpendicular(new Vector3(0, -1, 0), upper_arm)
  if (forward === undefined || down === undefined) return forward
  return forward.multiplyScalar(Math.cos(ELBOW_FOLD_DROP)).addScaledVector(down, Math.sin(ELBOW_FOLD_DROP)).normalize()
}

/** A straight arm held out to the side, as in a T-pose or A-pose, already has its rest twist */
function is_rest_arm (side: Landmarks, arm: string): boolean {
  const upper = side.between([arm, 0], [arm, 1])
  const lower = side.between([arm, 1], [arm, 2])
  if (upper === undefined || lower === undefined || upper.angleTo(lower) > MIN_BEND) return false
  return Math.abs(upper.normalize().x) > Math.cos(MAX_REST_ARM_DROP)
}

/**
 * Straightening the legs moves the feet. Stand the hips over the root and high enough that
 * the feet rest as far above the floor as the target's do, scaled to the source's legs.
 * Ground contact is measured from this pose, so feet left under the floor would sink into it.
 */
function stand_on_floor (source: Landmarks, target: Landmarks): void {
  const pelvis = source.bone('pelvis', 0)
  const parent = pelvis?.parent
  if (pelvis === undefined || parent === null || parent === undefined) return

  const leg_length = (side: Landmarks): number => SIDES.reduce((sum, leg_side) => {
    const thigh = side.between(['leg' + leg_side, 0], ['leg' + leg_side, 1])
    const shin = side.between(['leg' + leg_side, 1], ['leg' + leg_side, 2])
    return sum + (thigh?.length() ?? 0) + (shin?.length() ?? 0)
  }, 0) / SIDES.length
  const ankle_height = (side: Landmarks): number | undefined => {
    const heights = SIDES.flatMap(leg_side => side.at('leg' + leg_side, 2)?.y ?? [])
    return heights.length === 0 ? undefined : Math.min(...heights) - ground(side).y
  }

  const source_length = leg_length(source)
  const target_length = leg_length(target)
  const source_ankle = ankle_height(source)
  const target_ankle = ankle_height(target)
  if (source_ankle === undefined || target_ankle === undefined || source_length < 1e-6 || target_length < 1e-6) return
  const scale = source_length / target_length

  const standing = pelvis.getWorldPosition(new Vector3())
  standing.y += target_ankle * scale - source_ankle

  // a root bone marks where the character stands. Without one, stay where the file starts
  const source_ground = ground(source)
  const target_pelvis = target.at('pelvis', 0)
  if (source_ground.is_root && ground(target).is_root && target_pelvis !== undefined) {
    const offset = target_pelvis.sub(ground(target)).multiplyScalar(scale)
    standing.x = source_ground.x + offset.x
    standing.z = source_ground.z + offset.z
  }

  pelvis.position.copy(parent.worldToLocal(standing))
  pelvis.updateMatrixWorld(true)
}

/** Same floor the retargeter's ground contact uses: a top-level root bone, else the rig's origin */
function ground (side: Landmarks): Vector3 & { is_root: boolean } {
  let top: Object3D | undefined = side.bone('pelvis', 0)
  while (top?.parent !== null && top?.parent !== undefined && (top.parent as Bone).isBone === true) top = top.parent
  const is_root = top?.name.toLowerCase() === 'root'
  const origin = is_root ? top : top?.parent ?? undefined
  return Object.assign(origin?.getWorldPosition(new Vector3()) ?? new Vector3(), { is_root })
}

function perpendicular (vector: Vector3 | undefined, axis: Vector3): Vector3 | undefined {
  if (vector === undefined) return undefined
  const result = vector.clone().addScaledVector(axis, -vector.dot(axis) / axis.lengthSq())
  return result.lengthSq() < 1e-10 ? undefined : result.normalize()
}

function frame (primary: Vector3, secondary: Vector3): Quaternion {
  const third = new Vector3().crossVectors(primary, secondary)
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(primary, secondary, third))
}

function to_local_direction (bone: Object3D, direction: Vector3): Vector3 {
  return direction.clone().applyQuaternion(bone.getWorldQuaternion(new Quaternion()).invert())
}

function rotate_in_world (bone: Bone, rotation: Quaternion): void {
  const parent = bone.parent?.getWorldQuaternion(new Quaternion()) ?? new Quaternion()
  bone.quaternion.premultiply(parent.clone().invert().multiply(rotation).multiply(parent)).normalize()
  bone.updateMatrixWorld(true)
}

function is_descendant (bone: Object3D | undefined, ancestor: Object3D): boolean {
  for (let node = bone?.parent ?? null; node !== null; node = node.parent) {
    if (node === ancestor) return true
  }
  return false
}

function update_world (bones: Bone[]): void {
  let top: Object3D | undefined = bones[0]
  while (top?.parent !== null && top?.parent !== undefined) top = top.parent
  top?.updateMatrixWorld(true)
}
