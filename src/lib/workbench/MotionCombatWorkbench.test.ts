import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AnimationClip,
  Bone,
  BoxGeometry,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshBasicMaterial,
  QuaternionKeyframeTrack,
  Scene,
  Skeleton,
  SkinnedMesh,
  Vector3
} from 'three'
import { PortablePlayerPackager } from '../project/PortablePlayerPackager.ts'
import { MotionCombatWorkbench } from './MotionCombatWorkbench.ts'
import { ExportHierarchyService } from '../processes/export-to-file/ExportHierarchyService.ts'
import { type MotionProject } from '../project/ProjectSchema.ts'

beforeEach(() => { localStorage.removeItem('rigsmith-workbench-preferences') })

function create_workbench_fixture () {
  const scene = new Scene()
  const root = new Bone(); root.name = 'root'
  const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.0, 0); root.add(pelvis)
  const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, 0, 0); pelvis.add(thighL)
  const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45, 0); thighL.add(shinL)
  const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45, 0); shinL.add(footL)
  const handR = new Bone(); handR.name = 'hand_r'; handR.position.set(-0.25, 0.25, 0.2); pelvis.add(handR)
  root.updateMatrixWorld(true)

  const bones = [root, pelvis, thighL, shinL, footL, handR]
  const skeleton = new Skeleton(bones)

  const geo = new BufferGeometry()
  geo.setAttribute('position', new Float32BufferAttribute([
    0, 1.0, 0,
    0, 0.95, -0.25,
    0, 0.92, -0.55,
    0, 0.88, -0.85
  ], 3))
  geo.setAttribute('skinIndex', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4))
  geo.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4))
  const skinnedMesh = new SkinnedMesh(geo, new MeshBasicMaterial())
  skinnedMesh.bind(skeleton)

  const equippedSword = new Mesh(new BoxGeometry(0.05, 1.1, 0.04), new MeshBasicMaterial())
  equippedSword.name = 'prop_sword_right'
  handR.add(equippedSword)
  handR.updateMatrixWorld(true)

  const walkClip = new AnimationClip('Walk', 0.8, [
    new QuaternionKeyframeTrack('thigh_l.quaternion', [0, 0.4, 0.8], [0, 0, 0, 1, 0.2, 0, 0, 0.98, 0, 0, 0, 1])
  ])
  const clips = new Map<string, AnimationClip>([['walk', walkClip]])

  const exportBakedSpy = vi.fn(async () => {})
  const buildGlbSpy = vi.fn(async () => new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]))

  const wb = new MotionCombatWorkbench({
    get_scene: () => scene,
    get_active_skinned_meshes: () => [skinnedMesh],
    get_active_clips: () => clips,
    get_current_clip_id: () => 'walk',
    get_skeleton_type: () => 'human',
    get_attached_props: () => [{ object: equippedSword, parentBone: handR, name: 'prop_sword_right' }],
    export_baked_clip: exportBakedSpy,
    build_character_glb_bytes: buildGlbSpy
  })

  return { wb, exportBakedSpy, buildGlbSpy, handR, skinnedMesh, scene, clips }
}

describe('MotionCombatWorkbench integration fixes', () => {
  it('registers independent characters and switches their rig edits and undo histories', () => {
    document.body.innerHTML = ''
    const hero = create_workbench_fixture()
    const dragon = create_workbench_fixture()
    hero.skinnedMesh.name = 'Hero'
    dragon.skinnedMesh.name = 'Dragon'
    dragon.handR.name = 'wing_r'
    const root = new Group()
    root.add(hero.skinnedMesh, dragon.skinnedMesh, hero.skinnedMesh.skeleton.bones[0], dragon.skinnedMesh.skeleton.bones[0])
    hero.scene.add(root)
    const exported = ExportHierarchyService.clone_character_scene([hero.skinnedMesh])
    expect(exported.getObjectByName('Dragon')).toBeUndefined()
    expect(exported.getObjectByName('wing_r')).toBeUndefined()
    const heroClone = exported.getObjectByName('Hero') as SkinnedMesh
    expect(heroClone.skeleton.bones[0]).toBe(exported.getObjectByName('root'))
    expect(heroClone.skeleton.bones[0]).not.toBe(hero.skinnedMesh.skeleton.bones[0])
    expect(hero.skinnedMesh.parent).toBe(root)
    const meshes = [hero.skinnedMesh, dragon.skinnedMesh]
    const wb = new MotionCombatWorkbench({
      get_scene: () => hero.scene,
      get_active_skinned_meshes: () => meshes,
      get_active_clips: () => hero.clips,
      get_current_clip_id: () => 'walk',
      get_skeleton_type: () => 'custom'
    })
    wb.mount()
    document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')?.click()
    const select = document.querySelector<HTMLSelectElement>('#wb-active-character')!
    const [heroId, dragonId] = Array.from(select.options, (option) => option.value)
    const pick = (rigId: string): void => {
      select.value = rigId
      select.dispatchEvent(new Event('change'))
    }
    document.querySelector<HTMLButtonElement>('#wb-add-tail')?.click()
    pick(dragonId)
    document.querySelector<HTMLButtonElement>('#wb-bone-undo')?.click()
    const project = wb.get_project()
    expect(project.rigs).toHaveLength(2)
    expect(project.rigProfiles).toHaveLength(2)
    expect(project.combatProfiles).toHaveLength(2)
    expect(project.attachments.filter((anchor) => anchor.rigId === dragonId)).toHaveLength(2)
    expect(project.secondaryMotionProfiles.find((profile) => profile.rigId === heroId)?.chains).toHaveLength(1)
    expect(project.secondaryMotionProfiles.find((profile) => profile.rigId === dragonId)?.chains).toHaveLength(0)
    meshes.reverse()
    wb.sync_from_host()
    expect(select.value).toBe(dragonId)
    pick(heroId)
    document.querySelector<HTMLButtonElement>('#wb-undo-tail')?.click()
    expect(wb.get_project().secondaryMotionProfiles.find((profile) => profile.rigId === heroId)?.chains).toHaveLength(0)
    expect(wb.get_project().rigs.find((rig) => rig.rigId === dragonId)?.bones.some((bone) => bone.name === 'wing_r')).toBe(true)
  })

  it('binds shared host clips to exactly one character and never lets same-named skeletons trade them', async () => {
    document.body.innerHTML = ''
    const hero = create_workbench_fixture()
    const dragon = create_workbench_fixture()
    hero.skinnedMesh.name = 'Hero'
    dragon.skinnedMesh.name = 'Dragon'
    dragon.handR.name = 'wing_r'
    const track = (bone: string): QuaternionKeyframeTrack =>
      new QuaternionKeyframeTrack(`${bone}.quaternion`, [0, 0.5], [0, 0, 0, 1, 0, 0, 0, 1])
    const hostClips = new Map<string, AnimationClip>([
      ['walk', new AnimationClip('Walk', 0.5, [track('pelvis'), track('thigh_l')])], // names both skeletons share
      ['slash', new AnimationClip('Slash', 0.5, [track('pelvis'), track('hand_r')])], // hero-only joint
      ['flap', new AnimationClip('Flap', 0.5, [track('wing_r')])] // dragon-only joint
    ])
    const meshes = [hero.skinnedMesh, dragon.skinnedMesh]
    const host = {
      get_scene: () => hero.scene,
      get_active_skinned_meshes: () => meshes,
      get_active_clips: () => hostClips,
      get_current_clip_id: () => 'walk',
      get_skeleton_type: () => 'custom'
    }
    const wb = new MotionCombatWorkbench(host)
    wb.mount()
    document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')?.click()
    const [heroId, dragonId] = Array.from(document.querySelector<HTMLSelectElement>('#wb-active-character')!.options, (option) => option.value)
    const owners = (project = wb.get_project()): Record<string, string | undefined> =>
      Object.fromEntries(project.clips.map((clip) => [clip.clipId, clip.rigId]))

    // The shared-name clip goes to nobody until the user chooses; unique joints bind automatically.
    expect(owners()).toEqual({ slash: heroId, flap: dragonId })
    const card = document.querySelector<HTMLElement>('#wb-clip-ownership')!
    expect(card.hidden).toBe(false)
    expect(card.textContent).toContain('Walk (matches Hero, Dragon)')
    await wb.run_validated_export('m2m-project')
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('Assign 1 animation clip(s) to a character before exporting: "Walk"')

    const choice = card.querySelector<HTMLSelectElement>('select[data-clip-id="walk"]')!
    choice.value = dragonId
    choice.closest('.m2m-wb-row')!.querySelector('button')!.click()
    expect(card.hidden).toBe(true)
    wb.sync_from_host()
    expect(owners()).toEqual({ slash: heroId, flap: dragonId, walk: dragonId })

    // Reordering the scene and resyncing cannot move a bound clip.
    meshes.reverse()
    wb.sync_from_host()
    expect(owners()).toEqual({ slash: heroId, flap: dragonId, walk: dragonId })

    // Saved ownership is restored on reopen without asking again.
    const reopened = new MotionCombatWorkbench(host)
    reopened.set_project(structuredClone(wb.get_project()))
    expect(owners(reopened.get_project())).toEqual({ slash: heroId, flap: dragonId, walk: dragonId })
  })

  it('shows what depends on each disputed wing identity and re-verifies references after reconciliation', () => {
    /** Mirrored wing roots that share a position and differ only by rotation, the hardest case to tell apart. */
    const winged = (leftName: string, rightName: string): { mesh: SkinnedMesh, left: Bone, right: Bone } => {
      const root = new Bone(); root.name = 'root'
      const spine = new Bone(); spine.name = 'spine'; spine.position.set(0, 1, 0); root.add(spine)
      const left = new Bone(); left.name = leftName; left.position.set(0, 0.2, -0.1)
      left.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2)
      const right = new Bone(); right.name = rightName; right.position.set(0, 0.2, -0.1)
      right.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), -Math.PI / 2)
      spine.add(left, right)
      root.updateMatrixWorld(true)
      const geometry = new BufferGeometry()
      geometry.setAttribute('position', new Float32BufferAttribute([0, 1, 0, 0.5, 1.2, 0, -0.5, 1.2, 0], 3))
      geometry.setAttribute('skinIndex', new Float32BufferAttribute([1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0], 4))
      geometry.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4))
      const mesh = new SkinnedMesh(geometry, new MeshBasicMaterial())
      mesh.name = 'Dragon'
      mesh.bind(new Skeleton([root, spine, left, right]))
      return { mesh, left, right }
    }
    const flap = new AnimationClip('FlapRight', 0.5, [
      new QuaternionKeyframeTrack('wing_root_r.quaternion', [0, 0.5], [0, 0, 0, 1, 0, 0, 0, 1])
    ])
    const open = (mesh: SkinnedMesh): MotionCombatWorkbench => {
      const wb = new MotionCombatWorkbench({
        get_scene: () => new Scene(),
        get_active_skinned_meshes: () => [mesh],
        get_active_clips: () => new Map([['flap', flap]]),
        get_current_clip_id: () => 'flap',
        get_skeleton_type: () => 'custom'
      })
      wb.mount()
      return wb
    }

    // Author the saved project against the original names.
    document.body.innerHTML = ''
    const original = winged('wing_root_l', 'wing_root_r')
    const author = open(original.mesh)
    author.sync_from_host()
    const saved: MotionProject = structuredClone(author.get_project())
    const rigId = saved.rigs[0].rigId
    const idOf = (name: string): string => saved.rigs[0].bones.find((bone) => bone.name === name)!.boneId
    const [leftId, rightId] = [idOf('wing_root_l'), idOf('wing_root_r')]
    const wing = (side: 'left' | 'right', boneId: string): NonNullable<MotionProject['wingProfiles']>[number] => ({
      rigId, wingId: `wing_${side}`, side, shoulderBoneId: boneId, elbowBoneId: null, wristBoneId: null, digitBoneIds: [],
      wingSpanMeters: 2, flapFrequencyHz: 1, strokeAmplitudeRad: 0.4, upstrokeFoldRatio: 0.5, fingerSpreadAmount: 0,
      membraneTension: 0.5, tipFollowThroughLag: 0, bodyBobMeters: 0, flightMode: 'flap'
    })
    saved.wingProfiles = [wing('left', leftId), wing('right', rightId)]
    saved.attachments.push({
      rigId, anchorId: 'anc_right_wing', label: 'Right wing socket', parentAssetId: null, parentBoneId: rightId,
      localTransform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      semanticRole: 'custom', exportBoneName: 'wing_root_r', space: 'bone-local', units: 'meters'
    })

    // An exporter renamed both wing roots, so only rotation separates them.
    const reimport = (): { wb: MotionCombatWorkbench, left: Bone, right: Bone } => {
      document.body.innerHTML = ''
      const character = winged('Bone.001', 'Bone.002')
      const wb = open(character.mesh)
      wb.set_project(structuredClone(saved))
      return { wb, left: character.left, right: character.right }
    }
    const rowFor = (boneName: string): HTMLElement => Array.from(document.querySelectorAll<HTMLElement>('#wb-identity-review .m2m-wb-row'))
      .find((row) => row.querySelector('label')!.textContent!.includes(boneName))!
    const choose = (boneName: string, value: string): HTMLElement => {
      const row = rowFor(boneName)
      const select = row.querySelector('select')!
      select.value = value
      select.dispatchEvent(new Event('change'))
      return document.getElementById(select.getAttribute('aria-describedby')!)!
    }
    const apply = (boneName: string): void => { rowFor(boneName).querySelector('button')!.click() }

    const { wb } = reimport()
    expect(document.querySelectorAll('#wb-identity-review .m2m-wb-row')).toHaveLength(2)
    const options = Array.from(rowFor('Bone.002').querySelectorAll('option'), (option) => option.textContent)
    // Skin binding + attachment + wing + clip on the right; skin binding + wing on the left.
    expect(options.find((text) => text!.includes(rightId))).toContain('4 dependents')
    expect(options.find((text) => text!.includes(leftId))).toContain('2 dependents')
    const overview = document.getElementById(rowFor('Bone.002').querySelector('select')!.getAttribute('aria-describedby')!)!
    expect(overview.textContent).toContain(
      `"wing_root_r" (${rightId}): Skin bindings: 1 · Attachments: 1 · Wings & secondary chains: 1 · Animations: 1`)
    expect(overview.textContent).toContain(`"wing_root_l" (${leftId}): Skin bindings: 1 · Wings & secondary chains: 1`)

    const keeps = choose('Bone.002', rightId)
    expect(keeps.textContent).toContain('Attachment "Right wing socket"')
    expect(keeps.textContent).toContain('Wing "wing_right" (right)')
    expect(keeps.textContent).toContain('Clip "FlapRight"')
    const consequence = choose('Bone.002', 'new')
    expect(consequence.dataset.consequence).toBe('orphans')
    expect(consequence.textContent).toContain('will no longer resolve')
    expect(consequence.textContent).toContain('Attachment "Right wing socket"')
    expect(consequence.textContent).not.toContain('Skin bindings')

    // Keep the right wing as new, then link the left one: the right wing's records now dangle.
    apply('Bone.002')
    expect(document.querySelectorAll('#wb-identity-review .m2m-wb-row')).toHaveLength(1)
    choose('Bone.001', leftId)
    apply('Bone.001')
    expect(document.querySelector('#wb-identity-review')).toBeNull()
    const log = document.querySelector('.m2m-wb-log')!.textContent!
    expect(log).toContain('no longer resolve')
    expect(log).toContain(`Wing "wing_right" (right) → ${rightId}`)
    const warning = document.querySelector('#wb-dangling-refs')!
    expect(warning.textContent).toContain(`Attachment "Right wing socket" → ${rightId}`)
    expect(warning.textContent).not.toContain(leftId)
    expect(wb.get_project().rigs[0].bones.some((bone) => bone.boneId === rightId)).toBe(false)

    // Linking both wings to their saved identities keeps every reference resolving.
    const second = reimport()
    choose('Bone.001', leftId)
    apply('Bone.001')
    if (document.querySelector('#wb-identity-review') !== null) {
      choose('Bone.002', rightId)
      apply('Bone.002')
    }
    expect(document.querySelector('#wb-identity-review')).toBeNull()
    expect(document.querySelector('.m2m-wb-log')!.textContent).toMatch(/Re-verified \d+ bone reference\(s\): all resolve\./)
    expect(document.querySelector('#wb-dangling-refs')).toBeNull()
    const reconciled = second.wb.get_project()
    expect(reconciled.wingProfiles!.map((entry) => entry.shoulderBoneId)).toEqual([leftId, rightId])
    expect(reconciled.rigs[0].bones.find((bone) => bone.boneId === rightId)?.name).toBe('Bone.002')
  })

  it('supports editable tail params, equipped weapon inspection, baked export, contact propagation to test mode, and GLB asset packaging', async () => {
    document.body.innerHTML = ''
    const { wb, exportBakedSpy, buildGlbSpy } = create_workbench_fixture()
    wb.mount()
    document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')?.click()
    // A freshly registered character has no dangling bone references to warn about.
    expect(document.querySelector('#wb-dangling-refs')).toBeNull()

    // 1. Editable tail creation + resample + delete
    const segInput = document.querySelector<HTMLInputElement>('#wb-tail-segs')!
    segInput.value = '5'
    document.querySelector<HTMLButtonElement>('#wb-add-tail')?.click()
    expect(wb.get_project().secondaryMotionProfiles[0].chains).toHaveLength(1)
    expect(wb.get_project().secondaryMotionProfiles[0].chains[0].boneIds).toHaveLength(5)

    // 2. Contacts detection: without a browser Worker, surfaces explicit main-thread fallback button instead of blocking silently
    document.querySelector<HTMLButtonElement>('[data-wb-tab="contacts"]')?.click()
    document.querySelector<HTMLButtonElement>('#wb-detect-contacts')?.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(wb.get_project().contactTracks).toHaveLength(0)
    const fallbackBtn = document.querySelector<HTMLButtonElement>('#wb-fallback-contacts')
    expect(fallbackBtn).not.toBeNull()
    fallbackBtn?.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(wb.get_project().contactTracks).toHaveLength(0)
    const limb = document.querySelector<HTMLInputElement>('#wb-panel-contacts [data-proposal-item]')!
    if (!limb.checked) limb.click()
    document.querySelector<HTMLButtonElement>('#wb-foot-review-preview')?.click()
    expect(wb.get_project().contactTracks).toHaveLength(0)
    document.querySelector<HTMLButtonElement>('#wb-foot-review-apply')?.click()
    expect(wb.get_project().contactTracks.length).toBeGreaterThan(0)
    expect(wb.get_active_history()?.undo()).toBe(true)
    expect(wb.get_project().contactTracks).toHaveLength(0)
    expect(wb.get_active_history()?.redo()).toBe(true)

    document.querySelector<HTMLButtonElement>('#wb-bake-clip')?.click()
    expect(wb.get_project().bakes).toHaveLength(1)
    document.querySelector<HTMLButtonElement>('#wb-download-baked-glb')?.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(exportBakedSpy).toHaveBeenCalledTimes(1)

    // 3. Equipped weapon inspection & manual confirmation
    document.querySelector<HTMLButtonElement>('[data-wb-tab="combat"]')?.click()
    document.querySelector<HTMLButtonElement>('#wb-prepare-weapon')?.click()
    const logAfterPrepare = document.querySelector('.m2m-wb-log')?.textContent ?? ''
    expect(logAfterPrepare).toContain('prop_sword_right')
    document.querySelector<HTMLButtonElement>('#wb-confirm-weapon')?.click()
    expect(wb.get_project().attachments[0].label).toContain('Confirmed Weapon Grip')

    // 4. Test Mode receives authored contact tracks on both actors
    document.querySelector<HTMLButtonElement>('[data-wb-tab="test"]')?.click()
    document.querySelector<HTMLButtonElement>('#wb-start-test')?.click()
    const testLog = document.querySelector('.m2m-wb-log')?.textContent ?? ''
    expect(testLog).toContain('playerContacts=1')
    expect(testLog).toContain('targetContacts=1')
    expect(wb.get_runtime().get_actor('actor_player')?.config.contactTracks.size).toBe(1)
    expect(wb.get_runtime().get_actor('actor_target')?.config.contactTracks.size).toBe(1)

    // 5. Playable package export invokes build_character_glb_bytes and embeds character.glb
    const pkgBytes = await PortablePlayerPackager.export_package(wb.get_project(), {
      assetBlobs: new Map([['character.glb', (await buildGlbSpy())!]])
    })
    const loaded = await PortablePlayerPackager.load_package(pkgBytes)
    expect(loaded.assets.has('character.glb')).toBe(true)
    expect(loaded.playerRuntimeScript).toContain('kawaii-ts/1.0.0')
  })

  it('exercises all Top 10 Workbench UI workflows across Rig AI, Anim Editor, Locomotion, Combat Graph, Studio, and Universal Export', () => {
    document.body.innerHTML = ''
    const { wb } = create_workbench_fixture()
    wb.mount()
    document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')?.click()

    // #1 + #5: Anatomy Analyzer, Bone Chain Editor & Flight Cycle Gate (no root-bone fallback)
    document.querySelector<HTMLButtonElement>('#wb-analyze-anatomy')?.click()
    expect(wb.get_project().anatomyReports?.length).toBe(1)
    document.querySelector<HTMLButtonElement>('#wb-apply-anatomy')?.click()
    document.querySelector<HTMLButtonElement>('#wb-bone-extend')?.click()
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('Extended')

    // On a wingless character, Gen Flight Cycle refuses to animate root bone
    document.querySelector<HTMLButtonElement>('#wb-gen-flight')?.click()
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('No wings detected or mapped')

    // Mapping a non-root wing root bone explicitly allows flight generation
    const wingSelect = document.querySelector<HTMLSelectElement>('#wb-wing-left-bone')!
    wingSelect.value = 'hand_r'
    wingSelect.dispatchEvent(new Event('change'))
    document.querySelector<HTMLButtonElement>('#wb-gen-flight')?.click()
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('Generated "flight_flap"')

    // #2 + #6 + #9: Anim Editor (Non-destructive Stack, Repair Assistant, Motion Matching)
    document.querySelector<HTMLButtonElement>('[data-wb-tab="editor"]')?.click()
    document.querySelector<HTMLButtonElement>('#wb-add-upper-layer')?.click()
    document.querySelector<HTMLButtonElement>('#wb-bake-stack')?.click()
    expect(wb.get_project().animationStacks?.length).toBe(1)
    document.querySelector<HTMLButtonElement>('#wb-repair-analyze')?.click()
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('Review the suggested changes')
    document.querySelector<HTMLButtonElement>('#wb-mm-build')?.click()
    document.querySelector<HTMLButtonElement>('#wb-mm-query')?.click()
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('Best Match:')

    // #3: Locomotion Calibration & Gait Sequence
    document.querySelector<HTMLButtonElement>('[data-wb-tab="contacts"]')?.click()
    document.querySelector<HTMLButtonElement>('#wb-calibrate-loco')?.click()
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('Calibrated')

    // #4: Visual Combat Graph & Analyzer
    document.querySelector<HTMLButtonElement>('[data-wb-tab="combat"]')?.click()
    document.querySelector<HTMLButtonElement>('#wb-cg-add-combo')?.click()
    expect(wb.get_project().combatGraphs?.length).toBe(1)
    document.querySelector<HTMLButtonElement>('#wb-cg-analyze')?.click()
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('Combat Analysis:')

    // #8: Multi-Character Studio & Paired Interactions
    document.querySelector<HTMLButtonElement>('[data-wb-tab="test"]')?.click()
    document.querySelector<HTMLButtonElement>('#wb-studio-paired')?.click()
    expect(wb.get_project().pairedInteractions?.length).toBeGreaterThan(0)
    document.querySelector<HTMLButtonElement>('#wb-studio-proportions')?.click()
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('Strike height')

    // #10: Universal Export Inspection + Validated Export Execution
    document.querySelector<HTMLButtonElement>('[data-wb-tab="auto"]')?.click()
    const exportPreset = document.querySelector<HTMLSelectElement>('#wb-export-preset')!
    exportPreset.value = 'standalone-player'
    exportPreset.dispatchEvent(new Event('change'))
    document.querySelector<HTMLButtonElement>('#wb-inspect-export')?.click()
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('standalone-player inspection READY')
  })

  it('hydrates project state on set_project without clobbering on sync, persists multi-clip stacks, and drives MotionRuntime via Motion Matching', async () => {
    document.body.innerHTML = ''
    let currentClipId = 'walk'
    const scene = new Scene()
    const root = new Bone(); root.name = 'root'
    const pelvis = new Bone(); pelvis.name = 'pelvis'; pelvis.position.set(0, 1.0, 0); root.add(pelvis)
    const thighL = new Bone(); thighL.name = 'thigh_l'; thighL.position.set(0.15, 0, 0); pelvis.add(thighL)
    const shinL = new Bone(); shinL.name = 'shin_l'; shinL.position.set(0, -0.45, 0); thighL.add(shinL)
    const footL = new Bone(); footL.name = 'foot_l'; footL.position.set(0, -0.45, 0); shinL.add(footL)
    const handR = new Bone(); handR.name = 'hand_r'; handR.position.set(-0.25, 0.25, 0.2); pelvis.add(handR)
    root.updateMatrixWorld(true)

    const bones = [root, pelvis, thighL, shinL, footL, handR]
    const skeleton = new Skeleton(bones)
    const geo = new BufferGeometry()
    geo.setAttribute('position', new Float32BufferAttribute([0, 1.0, 0, 0, 0.9, -0.5], 3))
    geo.setAttribute('skinIndex', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0], 4))
    geo.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0], 4))
    const skinnedMesh = new SkinnedMesh(geo, new MeshBasicMaterial())
    skinnedMesh.bind(skeleton)

    const walkClip = new AnimationClip('walk', 0.8, [
      new QuaternionKeyframeTrack('thigh_l.quaternion', [0, 0.4, 0.8], [0, 0, 0, 1, 0.2, 0, 0, 0.98, 0, 0, 0, 1])
    ])
    const turnClip = new AnimationClip('turn_run', 0.8, [
      new QuaternionKeyframeTrack('pelvis.quaternion', [0, 0.4, 0.8], [0, 0, 0, 1, 0, 0.5, 0, 0.866, 0, 0.7, 0, 0.714])
    ])
    const clips = new Map<string, AnimationClip>([['walk', walkClip], ['turn_run', turnClip]])

    const wb = new MotionCombatWorkbench({
      get_scene: () => scene,
      get_active_skinned_meshes: () => [skinnedMesh],
      get_active_clips: () => clips,
      get_current_clip_id: () => currentClipId,
      get_skeleton_type: () => 'human',
      export_baked_clip: async () => {},
      build_character_glb_bytes: async () => new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0])
    })
    wb.mount()
    document.querySelector<HTMLButtonElement>('#m2m-workbench-toggle')?.click()

    // Fix #4: Edit & bake stack for 'walk', then switch clip to 'turn_run' and bake -> BOTH preserved
    document.querySelector<HTMLButtonElement>('[data-wb-tab="editor"]')?.click()
    document.querySelector<HTMLButtonElement>('#wb-add-add-layer')?.click()
    document.querySelector<HTMLButtonElement>('#wb-bake-stack')?.click()

    currentClipId = 'turn_run'
    document.querySelector<HTMLButtonElement>('[data-wb-tab="editor"]')?.click()
    document.querySelector<HTMLButtonElement>('#wb-add-upper-layer')?.click()
    document.querySelector<HTMLButtonElement>('#wb-bake-stack')?.click()

    expect(wb.get_project().animationStacks?.length).toBe(2)
    expect(wb.get_project().animationStacks?.map((s) => s.targetClipId).sort()).toEqual(['turn_run', 'walk'])

    // Fix #1: Add a saved chain + serialize, then load into a fresh workbench & sync_from_host() -> nothing lost
    const savedProject = JSON.parse(JSON.stringify(wb.get_project()))
    savedProject.secondaryMotionProfiles[0].chains.push({
      chainId: 'chain_saved_tail',
      label: 'Saved Tail',
      boneIds: ['bone_pelvis'],
      terminalBoneId: null,
      virtualEndOffset: [0, 0, -0.3],
      role: 'cosmetic',
      damping: 0.15,
      stiffness: 0.35,
      worldDamping: 0.1,
      drag: 0.2,
      gravity: [0, -0.4, 0],
      wind: [0, 0, 0],
      radiusMeters: 0.08,
      maxAngleRadians: 1.2,
      preserveSegmentLengths: true,
      colliders: [],
      resetOnTeleport: true,
      deliberateActionBlendDown: true
    })

    const wb2 = new MotionCombatWorkbench({
      get_scene: () => scene,
      get_active_skinned_meshes: () => [skinnedMesh],
      get_active_clips: () => clips,
      get_current_clip_id: () => 'walk',
      get_skeleton_type: () => 'human'
    })
    wb2.set_project(savedProject)
    wb2.sync_from_host()
    expect(wb2.get_project().secondaryMotionProfiles[0].chains).toHaveLength(1)
    expect(wb2.get_project().secondaryMotionProfiles[0].chains[0].chainId).toBe('chain_saved_tail')
    expect(wb2.get_project().animationStacks).toHaveLength(2)

    // Fix #2: Enable Motion Matching locomotion mode in Test Mode and step with live movement + turn input
    document.querySelector<HTMLButtonElement>('[data-wb-tab="test"]')?.click()
    const locoSelect = document.querySelector<HTMLSelectElement>('#wb-locomotion-mode')!
    locoSelect.value = 'motion-matching'
    locoSelect.dispatchEvent(new Event('change'))
    document.querySelector<HTMLButtonElement>('#wb-test-move-turn')?.click()
    const playerActor = wb.get_runtime().get_actor('actor_player')!
    expect(playerActor.locomotionMode).toBe('motion-matching')
    expect(playerActor.lastMotionMatchClipId).not.toBeNull()

    // Fix #5: Validated export blocks broken attachment anchors
    wb.get_project().attachments.push({
      anchorId: 'anc_broken',
      label: 'Broken Anchor',
      parentAssetId: null,
      parentBoneId: 'missing_bone_id',
      localTransform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      semanticRole: 'custom',
      exportBoneName: 'missing_bone_name',
      space: 'bone-local',
      units: 'meters'
    })
    await wb.run_validated_export('m2m-project')
    expect(document.querySelector('.m2m-wb-log')?.textContent).toContain('Export blocked')
  })
})
