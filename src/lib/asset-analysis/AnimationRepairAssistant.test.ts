import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  VectorKeyframeTrack
} from 'three'
import { PoseAdapter } from '../motion-runtime/PoseBuffer.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { AnimationRepairAssistant } from './AnimationRepairAssistant.ts'

describe('Priority 6: Animation Repair Assistant', () => {
  it('detects discontinuities, redundant keys, broken loops, ground penetration, and protects stylized extreme bends', () => {
    const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 0.9, 0)
    const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, 0, 0); pelvis.add(thighL)
    const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.48, 0); thighL.add(shinL)
    const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.48, 0); shinL.add(footL)
    const armR = new Bone(); armR.name = 'upperarm_r'; armR.position.set(-0.2, 0.3, 0); pelvis.add(armR)
    pelvis.updateMatrixWorld(true)

    const skeleton = new Skeleton([pelvis, thighL, shinL, footL, armR])
    const registry = new RigIdentityRegistry('rig_repair', 'human')
    registry.register_skeleton(skeleton)
    const profile = RigCapabilityMapper.build_profile(skeleton, registry)
    const restPose = PoseAdapter.capture_rest_pose(skeleton, registry)

    // Build a defective clip:
    // - pelvis drops below ground (penetration)
    // - thigh_l has quaternion sign flip + broken loop end
    // - shin_l has redundant flat keyframes
    // - arm_r has a stylized 170-deg bend that must NOT be auto-overwritten
    const qFlip = new Quaternion().setFromAxisAngle({ x: 1, y: 0, z: 0 } as never, 0.2)
    const qExtreme = new Quaternion().setFromAxisAngle({ x: 0, y: 0, z: 1 } as never, 2.95)
    const clip = new AnimationClip('defective_walk', 1.0, [
      new VectorKeyframeTrack('pelvis.position', [0, 0.5, 1.0], [0, 0.85, 0, 0, 0.85, 0, 0, 0.9, 0]),
      new QuaternionKeyframeTrack(
        'thigh_l.quaternion',
        [0, 0.5, 1.0],
        [0, 0, 0, 1, -qFlip.x, -qFlip.y, -qFlip.z, -qFlip.w, 0.4, 0, 0, 0.9165]
      ),
      new QuaternionKeyframeTrack(
        'shin_l.quaternion',
        [0, 0.3, 0.6, 1.0],
        [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]
      ),
      new QuaternionKeyframeTrack(
        'upperarm_r.quaternion',
        [0, 0.5, 1.0],
        [0, 0, 0, 1, qExtreme.x, qExtreme.y, qExtreme.z, qExtreme.w, 0, 0, 0, 1]
      )
    ])

    const report = AnimationRepairAssistant.analyze_animation({
      clip,
      clipId: 'defective_walk',
      skeleton,
      registry,
      restPose,
      profile,
      loop: true
    })

    const categories = report.issues.map((i) => i.category)
    expect(categories).toContain('rotation-discontinuity')
    expect(categories).toContain('broken-loop')
    expect(categories).toContain('redundant-keyframes')
    expect(categories).toContain('ground-penetration')
    expect(categories).toContain('extreme-joint-bend')

    const extremeIssue = report.issues.find((i) => i.category === 'extreme-joint-bend')!
    expect(extremeIssue.autoFixSafe).toBe(false)
    expect(extremeIssue.stylizedIntentWarning).toBe(true)

    // Apply all safe fixes + verify stylized extreme bend is skipped unless explicitly allowed
    const repair = AnimationRepairAssistant.apply_fixes({
      clip,
      clipId: 'defective_walk',
      report,
      selectedIssueIds: report.issues.map((i) => i.issueId),
      skeleton,
      registry,
      restPose,
      profile
    })

    expect(repair.appliedIssueIds.length).toBeGreaterThanOrEqual(3)
    expect(repair.skippedUnsafeIds).toContain(extremeIssue.issueId)
    expect(repair.afterReport.metrics.loopSeamError).toBeLessThan(report.metrics.loopSeamError)
    expect(repair.afterReport.metrics.redundantKeyCount).toBe(0)
    expect(repair.afterReport.overallScore).toBeGreaterThanOrEqual(report.overallScore)
  })
})
