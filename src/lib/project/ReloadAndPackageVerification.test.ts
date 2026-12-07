import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Document, WebIO } from '@gltf-transform/core'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import {
  AnimationClip,
  Bone,
  BufferGeometry,
  Float32BufferAttribute,
  MeshBasicMaterial,
  QuaternionKeyframeTrack,
  Scene,
  Skeleton,
  SkinnedMesh
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { UniversalExportCenter } from '../asset-validation/UniversalExportCenter.ts'
import { EquipmentManager } from '../combat/EquipmentManager.ts'
import { BoneChainEditor } from '../rigging/BoneChainEditor.ts'
import { RigCapabilityMapper } from '../rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../rigging/RigIdentityRegistry.ts'
import { TailBuilder } from '../rigging/TailBuilder.ts'
import { MotionCombatWorkbench } from '../workbench/MotionCombatWorkbench.ts'
import { ProjectArchive } from './ProjectArchive.ts'
import { create_default_motion_project } from './ProjectSchema.ts'

async function export_edited_multimesh_to_glb_bytes (
  skeleton: Skeleton,
  meshes: SkinnedMesh[]
): Promise<Uint8Array> {
  const doc = new Document()
  const buf = doc.createBuffer()
  const scene = doc.createScene('Scene')

  skeleton.bones.forEach((b) => { b.updateMatrixWorld(true) })
  const nodeMap = new Map<Bone, ReturnType<Document['createNode']>>()
  for (const bone of skeleton.bones) {
    const n = doc.createNode(bone.name)
      .setTranslation([bone.position.x, bone.position.y, bone.position.z])
      .setRotation([bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w])
      .setScale([bone.scale.x, bone.scale.y, bone.scale.z])
    nodeMap.set(bone, n)
  }
  for (const bone of skeleton.bones) {
    const n = nodeMap.get(bone)!
    if (bone.parent instanceof Bone && nodeMap.has(bone.parent)) {
      nodeMap.get(bone.parent)!.addChild(n)
    } else {
      scene.addChild(n)
    }
  }

  meshes.forEach((mesh, mIdx) => {
    const posAttr = mesh.geometry.getAttribute('position')
    const idxAttr = mesh.geometry.getAttribute('skinIndex')
    const wtAttr = mesh.geometry.getAttribute('skinWeight')

    const posArr = new Float32Array(posAttr.count * 3)
    const jntArr = new Uint16Array(posAttr.count * 4)
    const wtArr = new Float32Array(posAttr.count * 4)
    for (let v = 0; v < posAttr.count; v++) {
      posArr[v * 3] = posAttr.getX(v)
      posArr[v * 3 + 1] = posAttr.getY(v)
      posArr[v * 3 + 2] = posAttr.getZ(v)
      for (let k = 0; k < 4; k++) {
        jntArr[v * 4 + k] = Math.round(idxAttr.getComponent(v, k))
        wtArr[v * 4 + k] = wtAttr.getComponent(v, k)
      }
    }

    const skin = doc.createSkin(`${mesh.name || `skin_${mIdx}`}_skin`)
    const ibmArr = new Float32Array(mesh.skeleton.bones.length * 16)
    mesh.skeleton.bones.forEach((b, jIdx) => {
      skin.addJoint(nodeMap.get(b)!)
      const inv = mesh.skeleton.boneInverses[jIdx]
      if (inv !== undefined) {
        ibmArr.set(inv.elements, jIdx * 16)
      }
    })
    skin.setInverseBindMatrices(doc.createAccessor().setType('MAT4').setArray(ibmArr).setBuffer(buf))

    const prim = doc.createPrimitive()
      .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(posArr).setBuffer(buf))
      .setAttribute('JOINTS_0', doc.createAccessor().setType('VEC4').setArray(jntArr).setBuffer(buf))
      .setAttribute('WEIGHTS_0', doc.createAccessor().setType('VEC4').setArray(wtArr).setBuffer(buf))
    const gltfMesh = doc.createMesh(mesh.name || `Mesh_${mIdx}`).addPrimitive(prim)
    const meshNode = doc.createNode(`${mesh.name || `Node_${mIdx}`}_node`).setMesh(gltfMesh).setSkin(skin)
    scene.addChild(meshNode)
  })

  doc.getRoot().setDefaultScene(scene)
  return new WebIO().writeBinary(doc)
}

async function build_khronos_valid_glb (): Promise<Uint8Array> {
  const doc = new Document()
  const buf = doc.createBuffer()
  const scene = doc.createScene('Scene')
  const root = doc.createNode('root')
  const pelvis = doc.createNode('pelvis').setTranslation([0, 1, 0])
  const thigh = doc.createNode('thigh_l').setTranslation([0.15, -0.05, 0])
  const shin = doc.createNode('shin_l').setTranslation([0, -0.45, 0])
  const foot = doc.createNode('foot_l').setTranslation([0, -0.45, 0])
  root.addChild(pelvis)
  pelvis.addChild(thigh)
  thigh.addChild(shin)
  shin.addChild(foot)

  const joints = [root, pelvis, thigh, shin, foot]
  const ibm = new Float32Array(joints.length * 16)
  for (let i = 0; i < joints.length; i++) {
    ibm[i * 16] = 1; ibm[i * 16 + 5] = 1; ibm[i * 16 + 10] = 1; ibm[i * 16 + 15] = 1
  }
  const skin = doc.createSkin('rig_skin').setInverseBindMatrices(doc.createAccessor().setType('MAT4').setArray(ibm).setBuffer(buf))
  joints.forEach((j) => skin.addJoint(j))

  const pos = doc.createAccessor().setType('VEC3').setArray(new Float32Array([0, 1, 0, 0.2, 1, 0, 0, 1.5, 0])).setBuffer(buf)
  const jnts = doc.createAccessor().setType('VEC4').setArray(new Uint16Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])).setBuffer(buf)
  const wts = doc.createAccessor().setType('VEC4').setArray(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])).setBuffer(buf)
  const prim = doc.createPrimitive().setAttribute('POSITION', pos).setAttribute('JOINTS_0', jnts).setAttribute('WEIGHTS_0', wts)
  const mesh = doc.createMesh('BodyMesh').addPrimitive(prim)
  const meshNode = doc.createNode('BodyNode').setMesh(mesh).setSkin(skin)
  scene.addChild(root).addChild(meshNode)
  doc.getRoot().setDefaultScene(scene)
  return new WebIO().writeBinary(doc)
}

describe('Disk-Based Bone Identity Reload & Final-Package Verification', () => {
  it('resolves saved bone IDs after disk GLB reimport for edited skeletons, multiple skinned meshes, and renamed bones', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'm2m-reload-'))
    try {
      // 1. Build a multi-mesh character skeleton
      const root = new Bone(); root.name = 'root'
      const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.0, 0); root.add(pelvis)
      const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, -0.05, 0); pelvis.add(thighL)
      const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45, 0); thighL.add(shinL)
      const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45, 0); shinL.add(footL)
      const handR = new Bone(); handR.name = 'hand_r'; handR.position.set(-0.25, 0.25, 0.2); pelvis.add(handR)
      root.updateMatrixWorld(true)

      const sharedBones = [root, pelvis, thighL, shinL, footL, handR]
      const skeleton = new Skeleton(sharedBones)

      const geoA = new BufferGeometry()
      geoA.setAttribute('position', new Float32BufferAttribute([
        0, 1.0, 0,
        0, 0.95, -0.3,
        0, 0.9, -0.65,
        0.15, 0.95, 0
      ], 3))
      geoA.setAttribute('skinIndex', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0], 4))
      geoA.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4))
      const meshA = new SkinnedMesh(geoA, new MeshBasicMaterial())
      meshA.name = 'BodyMesh'
      meshA.bind(new Skeleton([...sharedBones]))

      // Second mesh with DIFFERENT joint order
      const geoB = new BufferGeometry()
      geoB.setAttribute('position', new Float32BufferAttribute([-0.25, 1.25, 0.2], 3))
      geoB.setAttribute('skinIndex', new Float32BufferAttribute([0, 0, 0, 0], 4))
      geoB.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0], 4))
      const meshB = new SkinnedMesh(geoB, new MeshBasicMaterial())
      meshB.name = 'ArmorMesh'
      meshB.bind(new Skeleton([handR, footL, shinL, thighL, pelvis, root]))

      const exportScene = new Scene()
      exportScene.add(root, meshA, meshB)

      const registry = new RigIdentityRegistry('rig_disk_test', 'human')
      registry.register_skeleton(skeleton, [meshA, meshB])

      // 2. Edit skeleton: split thigh_l AND build a tail chain, plus rename hand_r -> weapon_mount_r
      const editor = new BoneChainEditor()
      const midBone = editor.split_bone(skeleton, [meshA, meshB], registry, thighL, 0.5, 'thigh_l_mid')
      const tailBuilder = new TailBuilder()
      const tailRes = tailBuilder.create_tail(skeleton, [meshA, meshB], registry, {
        parentBone: pelvis,
        curvePoints: [pelvis.getWorldPosition(new (await import('three')).Vector3()), pelvis.getWorldPosition(new (await import('three')).Vector3()).add({ x: 0, y: -0.05, z: -0.35 } as never), pelvis.getWorldPosition(new (await import('three')).Vector3()).add({ x: 0, y: -0.1, z: -0.7 } as never)],
        segmentCount: 2,
        influenceRadiusMeters: 0.4,
        includeTerminalTipBone: true
      })

      const handBoneId = registry.get_bone_id(handR)!
      const midBoneId = registry.get_bone_id(midBone)!
      const tailRootId = tailRes.deformingBoneIds[0]

      // Rename bone on skeleton & record in exportNameMap (simulating bone rename before export)
      handR.name = 'weapon_mount_r'
      registry.set_export_name(handBoneId, 'weapon_mount_r')
      const savedRigData = registry.register_skeleton(skeleton, [meshA, meshB])
      const profile = RigCapabilityMapper.build_profile(skeleton, registry, {
        secondaryChainIds: [tailRes.chainDefinition.chainId],
        attachmentAnchorIds: ['anc_weapon'],
        hurtboxIds: ['hb_body'],
        skinnedMeshes: [meshA, meshB]
      })

      const project = create_default_motion_project('Disk Reload Test')
      project.rigs = [savedRigData]
      project.rigProfiles = [profile]
      project.secondaryMotionProfiles = [{
        profileId: 'sec_1',
        solverVersion: 'kawaii-ts/1.0.0',
        units: 'meters',
        space: 'world',
        chains: [tailRes.chainDefinition]
      }]
      project.attachments = [
        EquipmentManager.create_anchor({
          anchorId: 'anc_weapon',
          label: 'Weapon Mount',
          parentBoneId: handBoneId,
          exportBoneName: 'weapon_mount_r',
          semanticRole: 'main-hand',
          position: [0, 0, 0]
        })
      ]
      project.combatProfiles = [{
        profileId: 'c_disk',
        rigId: savedRigData.rigId,
        defaultActionId: 'act_1',
        actions: [],
        traces: [],
        hurtboxes: [{
          hurtboxId: 'hb_body',
          label: 'Mid Leg Hurtbox',
          ownerId: savedRigData.rigId,
          boneId: midBoneId,
          shape: 'sphere',
          localOffset: [0, 0, 0],
          radiusMeters: 0.15,
          hitGroup: 'leg',
          damageMultiplier: 1,
          defenseRouting: 'standard'
        }],
        maxHealth: 100,
        maxStamina: 100,
        staminaRegenPerSecond: 10,
        simultaneousTradePolicy: 'allow-trade'
      }]

      // 3. Write GLB + .m2m.zip to actual disk files
      const glbPath = join(tempDir, 'edited_character.glb')
      const zipPath = join(tempDir, 'edited_character.m2m.zip')
      const glbBytes = await export_edited_multimesh_to_glb_bytes(skeleton, [meshA, meshB])
      writeFileSync(glbPath, glbBytes)
      const archiveBytes = await ProjectArchive.pack(project, new Map([['character.glb', glbBytes]]))
      writeFileSync(zipPath, archiveBytes)

      // 4. Reload BOTH files fresh from disk (fresh Bone objects without userData.m2mBoneId)
      const diskGlb = new Uint8Array(readFileSync(glbPath))
      const diskZip = new Uint8Array(readFileSync(zipPath))
      const unpacked = await ProjectArchive.unpack(diskZip)
      const gltf = await new GLTFLoader().parseAsync(diskGlb.buffer, '')

      const reloadedMeshes: SkinnedMesh[] = []
      gltf.scene.traverse((obj) => {
        if ((obj as SkinnedMesh).isSkinnedMesh) {
          reloadedMeshes.push(obj as SkinnedMesh)
        }
      })
      expect(reloadedMeshes.length).toBe(2)

      // Rename the bone directly in the reloaded GLB as well to exercise topology+position reconciliation
      const reloadedMountBone = reloadedMeshes[0].skeleton.bones.find((b) => b.name === 'weapon_mount_r')!
      expect(reloadedMountBone).toBeDefined()
      reloadedMountBone.name = 'reimported_renamed_grip'

      const wbReloaded = new MotionCombatWorkbench({
        get_scene: () => gltf.scene as unknown as Scene,
        get_active_skinned_meshes: () => reloadedMeshes,
        get_active_clips: () => new Map(),
        get_current_clip_id: () => null,
        get_skeleton_type: () => 'human'
      })
      wbReloaded.set_project(unpacked.project)
      wbReloaded.sync_from_host()

      const reloadedReg = new RigIdentityRegistry(unpacked.project.rigs[0].rigId, 'human')
      const originalSkins = unpacked.project.rigs[0].skins
      for (const mesh of reloadedMeshes) delete mesh.userData.m2mSkinId
      const reversed = [...reloadedMeshes].reverse()
      const weightsBefore = reversed.map((mesh) => Array.from(mesh.geometry.getAttribute('skinWeight').array))
      const indicesBefore = reversed.map((mesh) => Array.from(mesh.geometry.getAttribute('skinIndex').array))
      const restored = reloadedReg.register_skeleton(reversed[0].skeleton, reversed, unpacked.project.rigs[0])
      expect(restored.skins.map((skin) => skin.skinId)).toEqual(originalSkins.map((skin) => skin.skinId).reverse())
      expect(restored.skins.map((skin) => skin.jointBoneIds)).toEqual(originalSkins.map((skin) => skin.jointBoneIds).reverse())
      expect(reversed.map((mesh) => Array.from(mesh.geometry.getAttribute('skinWeight').array))).toEqual(weightsBefore)
      expect(reversed.map((mesh) => Array.from(mesh.geometry.getAttribute('skinIndex').array))).toEqual(indicesBefore)

      // Verify ALL saved IDs resolve to real bones on the freshly loaded disk model
      expect(reloadedReg.get_bone_by_id(handBoneId)?.name).toBe('reimported_renamed_grip')
      expect(reloadedReg.get_bone_by_id(midBoneId)?.name).toBe('thigh_l_mid')
      expect(reloadedReg.get_bone_by_id(tailRootId)?.name).toBe('tail_01')
      expect(wbReloaded.get_project().rigs[0].skins).toHaveLength(2)
      expect(wbReloaded.get_project().rigProfiles[0].supportLimbs.length).toBeGreaterThanOrEqual(1)
      expect(wbReloaded.get_project().secondaryMotionProfiles[0].chains[0].boneIds).toContain(tailRootId)
      expect(wbReloaded.get_project().attachments[0].parentBoneId).toBe(handBoneId)
      expect(wbReloaded.get_project().combatProfiles[0].hurtboxes[0].boneId).toBe(midBoneId)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('requires reconciliation for coincident renamed bones and duplicate embedded identities', () => {
    const root = new Bone(); root.name = 'root'
    const first = new Bone(); first.name = 'wing_digit_a'
    const second = new Bone(); second.name = 'wing_digit_b'
    root.add(first, second)
    const saved = new RigIdentityRegistry('wing_rig').register_skeleton(new Skeleton([root, first, second]))
    const freshRoot = new Bone(); freshRoot.name = 'root'
    const left = new Bone(); left.name = 'renamed_a'
    const right = new Bone(); right.name = 'renamed_b'
    freshRoot.add(left, right)
    const fresh = new Skeleton([right, freshRoot, left])
    const registry = new RigIdentityRegistry('wing_rig')

    registry.register_skeleton(fresh, [], saved)
    const digitA = saved.bones[1].boneId
    const digitB = saved.bones[2].boneId
    expect(registry.get_pending_reviews()).toHaveLength(2)
    expect(registry.get_bone_by_id(digitA)).toBeUndefined()
    expect(registry.get_bone_by_id(digitB)).toBeUndefined()
    expect(registry.reconcile(left, digitA)).toBe(true)
    expect(registry.reconcile(right, digitA)).toBe(false)
    expect(registry.reconcile(right, digitB)).toBe(true)
    registry.register_skeleton(fresh, [], saved)
    expect(registry.get_pending_reviews()).toHaveLength(0)
    expect(registry.get_bone_by_id(digitA)).toBe(left)
    expect(registry.get_bone_by_id(digitB)).toBe(right)

    right.userData.m2mBoneId = digitA
    const duplicateRegistry = new RigIdentityRegistry('wing_rig')
    duplicateRegistry.register_skeleton(fresh, [], saved)
    expect(duplicateRegistry.get_pending_reviews().map((review) => review.duplicateId)).toEqual([digitA, digitA])
    expect(duplicateRegistry.reconcile(left, digitA)).toBe(true)
    duplicateRegistry.register_skeleton(fresh, [], saved)
    expect(duplicateRegistry.get_bone_by_id(digitA)).toBe(left)
    expect(duplicateRegistry.get_pending_reviews().map((review) => review.bone)).toEqual([right])
  })

  it('verifies actual exported GLB bytes, required assets, and cross-references inside the final ZIP and catches packaging corruption', async () => {
    const validGlb = await build_khronos_valid_glb()
    const parsedGltf = await new GLTFLoader().parseAsync(new Uint8Array(validGlb).buffer, '')
    const meshes: SkinnedMesh[] = []
    parsedGltf.scene.traverse((o) => {
      if ((o as SkinnedMesh).isSkinnedMesh) meshes.push(o as SkinnedMesh)
    })
    const skel = meshes[0].skeleton
    const registry = new RigIdentityRegistry('rig_pkg', 'human')
    const rigData = registry.register_skeleton(skel, meshes)
    const profile = RigCapabilityMapper.build_profile(skel, registry, { skinnedMeshes: meshes })

    const project = create_default_motion_project('Final Package Verify')
    project.rigs = [rigData]
    project.rigProfiles = [profile]
    project.assets = [{
      assetId: 'char_main',
      kind: 'character',
      path: 'character.glb',
      format: 'glb',
      hash: 'h1',
      rigId: rigData.rigId
    }]
    const clip = new AnimationClip('idle', 0.5, [
      new QuaternionKeyframeTrack('pelvis.quaternion', [0, 0.5], [0, 0, 0, 1, 0, 0, 0, 1])
    ])

    // 1. Valid standalone-player export passes final package verification + Khronos GLB check
    const execOk = await UniversalExportCenter.execute_validated_export({
      preset: 'standalone-player',
      project,
      skinnedMeshes: meshes,
      skeleton: skel,
      registry,
      clips: [clip],
      profile,
      buildAssetBlobs: async () => new Map([['character.glb', validGlb]])
    })
    expect(execOk.executed).toBe(true)
    expect(execOk.blocked).toBe(false)
    expect(execOk.packageVerification?.passed).toBe(true)
    expect(execOk.packageVerification?.glbValidations[0].khronosPassed).toBe(true)

    // 2. Corrupt GLB blob introduced during packaging is caught and blocked
    const corruptExec = await UniversalExportCenter.execute_validated_export({
      preset: 'm2m-project',
      project,
      skinnedMeshes: meshes,
      skeleton: skel,
      registry,
      clips: [clip],
      profile,
      buildAssetBlobs: async () => new Map([['character.glb', new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0])]])
    })
    expect(corruptExec.executed).toBe(false)
    expect(corruptExec.blocked).toBe(true)
    expect(corruptExec.packageVerification?.passed).toBe(false)
    expect(corruptExec.packageVerification?.issues[0].code).toBe('TRUNCATED_GLB')

    // 3. Missing asset inside ZIP is caught by verify_exported_package
    const brokenZip = await JSZip.loadAsync(execOk.bytes!)
    brokenZip.remove('assets/character.glb')
    const brokenBytes = await brokenZip.generateAsync({ type: 'uint8array' })
    const missingCheck = await UniversalExportCenter.verify_exported_package({
      preset: 'standalone-player',
      packageBytes: brokenBytes
    })
    expect(missingCheck.passed).toBe(false)
    expect(missingCheck.issues.some((i) => i.code === 'MISSING_PACKAGED_ASSET')).toBe(true)
  })
})
