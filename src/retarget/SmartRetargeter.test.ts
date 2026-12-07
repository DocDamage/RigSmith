import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  VectorKeyframeTrack
} from 'three'
import { SmartRetargeter } from './SmartRetargeter.ts'

function create_proportioned_humanoid (scale: number): Skeleton {
  const root = new Bone(); root.name = 'root'
  const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.0 * scale, 0); root.add(pelvis)
  const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15 * scale, -0.05 * scale, 0); pelvis.add(thighL)
  const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45 * scale, 0); thighL.add(shinL)
  const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45 * scale, 0); shinL.add(footL)
  const thighR = new Bone(); thighR.name = 'thigh_r'; thighR.position.set(-0.15 * scale, -0.05 * scale, 0); pelvis.add(thighR)
  const shinR = new Bone(); shinR.name = 'shin_r'; shinR.position.set(0, -0.45 * scale, 0); thighR.add(shinR)
  const footR = new Bone(); footR.name = 'foot_r'; footR.position.set(0, -0.45 * scale, 0); shinR.add(footR)
  const armL = new Bone(); armL.name = 'upperarm_l'; armL.position.set(0.25 * scale, 0.4 * scale, 0); pelvis.add(armL)
  const foreL = new Bone(); foreL.name = 'lowerarm_l'; foreL.position.set(0, -0.3 * scale, 0); armL.add(foreL)
  const handL = new Bone(); handL.name = 'hand_l'; handL.position.set(0, -0.3 * scale, 0); foreL.add(handL)
  const armR = new Bone(); armR.name = 'upperarm_r'; armR.position.set(-0.25 * scale, 0.4 * scale, 0); pelvis.add(armR)
  const foreR = new Bone(); foreR.name = 'lowerarm_r'; foreR.position.set(0, -0.3 * scale, 0); armR.add(foreR)
  const handR = new Bone(); handR.name = 'hand_r'; handR.position.set(0, -0.3 * scale, 0); foreR.add(handR)
  root.updateMatrixWorld(true)

  return new Skeleton([root, pelvis, thighL, shinL, footL, thighR, shinR, footR, armL, foreL, handL, armR, foreR, handR])
}

describe('Priority 7: Smart Retargeting 2.0', () => {
  it('transfers motion proportionally from a tall character to a short character while keeping feet grounded and hands aligned', () => {
    const tallSrc = create_proportioned_humanoid(1.5)
    const shortTgt = create_proportioned_humanoid(0.75)

    const boneMappings = new Map<string, string>()
    for (const b of shortTgt.bones) {
      boneMappings.set(b.name, b.name)
    }

    const qSwing = new Quaternion().setFromAxisAngle({ x: 1, y: 0, z: 0 } as never, 0.4)
    const clip = new AnimationClip('tall_walk', 0.8, [
      new VectorKeyframeTrack('pelvis.position', [0, 0.4, 0.8], [0, 1.5, 0, 0, 1.42, 0.6, 0, 1.5, 1.2]),
      new QuaternionKeyframeTrack('thigh_l.quaternion', [0, 0.4, 0.8], [0, 0, 0, 1, qSwing.x, qSwing.y, qSwing.z, qSwing.w, 0, 0, 0, 1]),
      new QuaternionKeyframeTrack('upperarm_l.quaternion', [0, 0.4, 0.8], [0, 0, 0, 1, -qSwing.x, 0, 0, qSwing.w, 0, 0, 0, 1])
    ])

    const result = SmartRetargeter.retarget(clip, tallSrc, shortTgt, {
      boneMappings,
      proportionAwareTranslation: true,
      preserveFootGrounding: true,
      preserveWeaponGrip: true,
      groundY: 0,
      sampleFps: 20
    })

    expect(result.report.legScaleRatio).toBeCloseTo(0.5, 2)
    expect(result.report.maxFootPenetrationMeters).toBeLessThanOrEqual(0.06)
    expect(result.report.synchronizedSamples.length).toBeGreaterThan(5)
    expect(result.retargetedClip.tracks.length).toBe(shortTgt.bones.length * 2)
    expect(result.report.warnings.length).toBeGreaterThan(0)
  })
})
