import { type Bone, Object3D, Quaternion, Vector3 } from 'three'
import { type LayerKeyframeEntry, type NonDestructiveAnimationStack } from '../../animation-editor/NonDestructiveAnimationStack.ts'
import { GroundingSolver } from '../../contacts/GroundingSolver.ts'
import { PoseAdapter, type PoseBuffer } from '../../motion-runtime/PoseBuffer.ts'
import { type SupportLimb } from '../../project/ProjectSchema.ts'
import { type RigEditorContext, type WorkbenchSession } from '../WorkbenchSession.ts'
import { bind_control, escape_html } from './WorkspaceController.ts'

/** Samples and solves poses on a copy of the skeleton, then records editable layer keys. */
export class AnimationPoseAuthoring {
  private readonly solver = new GroundingSolver()
  private readonly pins = new WeakMap<RigEditorContext, Map<string, Vector3>>()
  private readonly poles = new WeakMap<RigEditorContext, Map<string, Vector3>>()

  constructor (private readonly session: WorkbenchSession) {}

  private limbs (): SupportLimb[] {
    const { registry } = this.session.editor
    return (this.session.project.rigProfiles[0]?.supportLimbs ?? []).filter((limb) => {
      const [upper, lower, end] = limb.orderedBoneIds.map((id) => registry.get_bone_by_id(id))
      return upper !== undefined && lower?.parent === upper && end?.parent === lower
    })
  }

  public markup (duration: number): string {
    if (this.session.host.viewport === undefined) return ''
    const limbs = this.limbs()
    return `<details class="m2m-wb-card mx-pro-only" data-wb-section="pose-controls">
      <summary>Pose with limb targets</summary>
      ${limbs.length === 0 || duration <= 0 ? '<p>Choose an animation with a mapped support limb.</p>' : `
        <div class="m2m-wb-row">
          <label>Limb <select id="wb-pose-limb">${limbs.map((limb) => `<option value="${escape_html(limb.limbId)}">${escape_html(limb.label)}</option>`).join('')}</select></label>
          <label>Time (s) <input id="wb-pose-time" type="number" min="0" max="${duration}" step="0.001" value="0" /></label>
          <label><input id="wb-pose-mirror" type="checkbox" /> Mirror matching limb</label>
        </div>
        <div class="m2m-wb-row">
          <button type="button" class="m2m-wb-btn primary" id="wb-pose-target">Move Limb Target</button>
          <button type="button" class="m2m-wb-btn" id="wb-pose-pole">Move Bend Guide</button>
          <button type="button" class="m2m-wb-btn" id="wb-pose-pin">Pin Target</button>
          <button type="button" class="m2m-wb-btn" id="wb-pose-unpin">Unpin Target</button>
          <button type="button" class="m2m-wb-btn" id="wb-pose-trail">Show Ghost Poses and Path</button>
        </div>
        <p>Dragging a target adds pose keys near the chosen time. Pinned targets hold their world position while you pose other limbs.</p>`}
    </details>`
  }

  public bind (body: HTMLElement, stack: NonDestructiveAnimationStack, onEdit: (label: string) => void): void {
    const viewport = this.session.host.viewport
    if (viewport === undefined) return
    const editor = this.session.editor
    const clipId = this.session.get_editor_clip_id()
    const clips = this.session.available_clips()
    const duration = clipId === null ? 0 : clips.get(clipId)?.duration ?? 0
    if (duration <= 0) return
    const createContext = () => {
      const limb = this.limbs().find((limb) => limb.limbId === body.querySelector<HTMLSelectElement>('#wb-pose-limb')?.value)
      if (limb === undefined) return undefined
      this.session.stop_preview()
      this.session.host.pause_clip?.()
      const time = Math.max(0, Math.min(duration, body.querySelector<HTMLInputElement>('#wb-pose-time')?.valueAsNumber || 0))
      const restPose = PoseAdapter.capture_rest_pose(editor.skeleton, editor.registry)
      for (const bone of this.session.project.rigs[0]?.bones ?? []) restPose.set(bone.boneId, bone.restLocalTransform)
      const sample = (sampleTime: number) => stack.evaluate_pose_at({
        time: Math.min(duration - 1e-7, Math.max(0, sampleTime)), clips,
        restPose, skeleton: editor.skeleton, registry: editor.registry
      })
      return { time, limb, sample, copy: this.copy_skeleton(editor), base: sample(time) }
    }
    const pins = this.pins.get(editor) ?? new Map<string, Vector3>()
    const poles = this.poles.get(editor) ?? new Map<string, Vector3>()
    this.pins.set(editor, pins)
    this.poles.set(editor, poles)

    const unpin = (): void => {
      const id = body.querySelector<HTMLSelectElement>('#wb-pose-limb')?.value ?? ''
      if (pins.delete(id)) this.session.log('Limb target released. Authored pose keys are available in Animation Layers.')
    }
    bind_control(body.querySelector('#wb-pose-unpin'), 'click', unpin)
    bind_control(body.querySelector('#wb-pose-pin'), 'click', () => {
      const context = createContext()
      if (context === undefined) return
      this.apply_pose(context.copy, context.base)
      const target = context.copy.get(context.limb.orderedBoneIds[2])?.getWorldPosition(new Vector3())
      if (target === undefined) return
      pins.set(context.limb.limbId, target)
      this.session.log(`Pinned ${context.limb.label} in the current pose.`)
    })

    const move = (bend: boolean): void => {
      const context = createContext()
      if (context === undefined) return
      const { limb, time, copy, base, sample } = context
      this.apply_pose(copy, base)
      const chain = limb.orderedBoneIds.slice(0, 3).map((id) => copy.get(id)!)
      const target = chain[2].getWorldPosition(new Vector3())
      const bendOrigin = chain[1].getWorldPosition(new Vector3())
      const parentRotation = chain[0].parent?.getWorldQuaternion(new Quaternion()) ?? new Quaternion()
      const poleGuide = bendOrigin.clone().addScaledVector(new Vector3(...limb.poleDirection).applyQuaternion(parentRotation), 0.25)
      const origin = bend ? poles.get(limb.limbId) ?? poleGuide : pins.get(limb.limbId) ?? target
      const guides = [chain.map((bone) => bone.getWorldPosition(new Vector3())), [bendOrigin, poleGuide]]
      if (!viewport.move(origin, (world) => {
        if (world.distanceToSquared(origin) < 1e-8) return
        this.apply_pose(copy, base)
        if (bend) poles.set(limb.limbId, world.clone())
        else if (pins.has(limb.limbId)) pins.set(limb.limbId, world.clone())
        const targets = new Map(pins)
        targets.set(limb.limbId, bend ? target : world)
        if (body.querySelector<HTMLInputElement>('#wb-pose-mirror')?.checked === true) {
          const other = this.opposite_limb(limb)
          const rootId = this.session.project.rigProfiles[0]?.pelvisBoneId
          const root = rootId === undefined ? undefined : copy.get(rootId)
          if (other !== undefined && root !== undefined && !pins.has(other.limbId)) {
            const opposite = root.worldToLocal(targets.get(limb.limbId)!.clone())
            opposite.x *= -1
            targets.set(other.limbId, root.localToWorld(opposite))
          }
        }
        const touched = new Set<string>()
        for (const candidate of this.limbs()) {
          const goal = targets.get(candidate.limbId)
          if (goal === undefined) continue
          const [upperId, lowerId, endId] = candidate.orderedBoneIds
          const upper = copy.get(upperId)!
          const lower = copy.get(lowerId)!
          const end = copy.get(endId)!
          const guide = poles.get(candidate.limbId)
          const pole = guide === undefined ? new Vector3(...candidate.poleDirection)
            : guide.clone().sub(upper.getWorldPosition(new Vector3())).applyQuaternion(
              (upper.parent?.getWorldQuaternion(new Quaternion()) ?? new Quaternion()).invert()).normalize()
          this.solver.solve_two_bone_ik(upper, lower, end, goal, pole)
          touched.add(upperId)
          touched.add(lowerId)
        }
        const start = Math.max(0, time - 0.13)
        const finish = Math.min(duration, time + 0.13)
        const frames = [[start, sample(start)], [finish, sample(finish)]] as const
        const keyframes: LayerKeyframeEntry[] = []
        const add = (boneId: string, time: number, value: number[]): void => {
          keyframes.push({ boneId, keyId: crypto.randomUUID(), time, value: [...value], property: 'quaternion', interpolation: 'linear' })
        }
        for (const id of touched) {
          for (const [at, pose] of frames) if (at !== time) add(id, at, pose.get(id)!.rotation)
          add(id, time, copy.get(id)!.quaternion.toArray())
        }
        const label = `${limb.label} pose at ${time.toFixed(2)} s`
        stack.add_layer({
          label, kind: 'procedural-ik', loopMode: 'clamp', activeTimeRange: [start, finish],
          boneMask: { mode: 'include', boneIds: [...touched] }, keyframes
        })
        onEdit(label)
      }, guides)) return
      this.session.log(bend ? 'Drag the bend guide to turn the joint.' : 'Drag the viewport arrows to pose the selected limb.', 'ready')
    }
    bind_control(body.querySelector('#wb-pose-target'), 'click', () => move(false))
    bind_control(body.querySelector('#wb-pose-pole'), 'click', () => move(true))
    bind_control(body.querySelector('#wb-pose-trail'), 'click', () => {
      const context = createContext()
      if (context === undefined) return
      const ids = context.limb.orderedBoneIds.slice(0, 3)
      const frame = (time: number): Vector3[] => {
        this.apply_pose(context.copy, context.sample(time))
        return ids.map((id) => context.copy.get(id)!.getWorldPosition(new Vector3()))
      }
      const path = Array.from({ length: 25 }, (_, i) => frame(duration * i / 24)[2])
      viewport.show_guides([path, frame(context.time - 0.12), frame(context.time + 0.12)])
      this.session.log('Blue shows the limb path. Amber shows the neighboring poses.', 'ready')
    })
  }

  private copy_skeleton (editor: RigEditorContext): Map<string, Bone> {
    const copies = new Map(editor.skeleton.bones.map((bone) => [bone, bone.clone(false)]))
    for (const [bone, copy] of copies) {
      const parent = copies.get(bone.parent as Bone)
      if (parent !== undefined) parent.add(copy)
      else if (bone.parent !== null) {
        bone.parent.updateWorldMatrix(true, false)
        const root = new Object3D()
        root.matrixAutoUpdate = false
        root.matrix.copy(bone.parent.matrixWorld)
        root.add(copy)
      }
    }
    return new Map(Array.from(copies, ([bone, copy]) => [editor.registry.get_bone_id(bone) ?? bone.name, copy]))
  }

  private apply_pose (copies: Map<string, Bone>, pose: PoseBuffer): void {
    for (const [id, copy] of copies) {
      const tr = pose.get(id)
      if (tr === undefined) continue
      copy.position.fromArray(tr.position)
      copy.quaternion.fromArray(tr.rotation)
      copy.scale.fromArray(tr.scale)
    }
    for (const copy of copies.values()) copy.updateWorldMatrix(true, false)
  }

  private opposite_limb (limb: SupportLimb): SupportLimb | undefined {
    const registry = this.session.editor.registry
    const name = registry.get_bone_by_id(limb.orderedBoneIds[0])?.name.toLowerCase() ?? ''
    const mirror = name.replace(/left|right|([_.-])[lr]$/g, (part) =>
      part === 'left' ? 'right' : part === 'right' ? 'left' : `${part[0]}${part[1] === 'l' ? 'r' : 'l'}`)
    if (mirror === name) return undefined
    return this.limbs().find((entry) => registry.get_bone_by_id(entry.orderedBoneIds[0])?.name.toLowerCase() === mirror)
  }
}
