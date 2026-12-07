// @vitest-environment node
import { createServer, type IncomingMessage, type ServerResponse } from 'http'
import { existsSync } from 'fs'
import { Document, WebIO } from '@gltf-transform/core'
import JSZip from 'jszip'
import { chromium } from 'playwright-core'
import { describe, expect, it } from 'vitest'
import { type SkinnedMesh } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { UniversalExportCenter } from '../lib/asset-validation/UniversalExportCenter.ts'
import { PortablePlayerPackager } from '../lib/project/PortablePlayerPackager.ts'
import { ProjectArchive } from '../lib/project/ProjectArchive.ts'
import { create_default_motion_project } from '../lib/project/ProjectSchema.ts'
import { create_default_test_obstacles } from '../lib/playtest/PlaytestRunner.ts'
import { RigCapabilityMapper } from '../lib/rigging/RigCapabilityMapper.ts'
import { RigIdentityRegistry } from '../lib/rigging/RigIdentityRegistry.ts'

const BROWSER_ENV_OVERRIDE = 'M2M_E2E_BROWSER'

const BROWSER_COMMAND_NAMES = [
  'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable'
]

function well_known_browser_paths (platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES ?? 'C:/Program Files', env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)', env.LOCALAPPDATA]
      .filter((root): root is string => root !== undefined && root !== '')
    return roots.flatMap((root) => [
      `${root}/Google/Chrome/Application/chrome.exe`,
      `${root}/Microsoft/Edge/Application/msedge.exe`
    ])
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    ]
  }
  return [
    ...BROWSER_COMMAND_NAMES.map((name) => `/usr/bin/${name}`),
    '/opt/google/chrome/chrome',
    '/snap/bin/chromium'
  ]
}

function browsers_on_path (platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const pathValue = env.PATH ?? env.Path ?? ''
  const dirs = pathValue.split(platform === 'win32' ? ';' : ':').filter((dir) => dir !== '')
  const names = platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : BROWSER_COMMAND_NAMES
  return dirs.flatMap((dir) => names.map((name) => `${dir}/${name}`))
}

/**
 * Resolves a Chromium-family browser for the E2E run. Order: explicit env override,
 * a Playwright-managed Chromium, OS install locations, then PATH.
 * CI (ubuntu runners ship Chrome/Chromium/Edge) sets the override explicitly.
 */
function find_browser_executable (
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
  playwrightManagedPath: () => string = () => chromium.executablePath()
): string | null {
  const override = env[BROWSER_ENV_OVERRIDE]
  if (override !== undefined && override !== '') {
    if (!exists(override)) throw new Error(`${BROWSER_ENV_OVERRIDE} points to a missing browser executable: ${override}`)
    return override
  }
  let managed: string | null
  try { managed = playwrightManagedPath() } catch { managed = null }
  const candidates = [
    ...(managed !== null && managed !== '' ? [managed] : []),
    ...well_known_browser_paths(platform, env),
    ...browsers_on_path(platform, env)
  ]
  return candidates.find((candidate) => exists(candidate)) ?? null
}

const E2E_BROWSER = find_browser_executable()
// CI must never silently skip the browser E2E run; local machines without a browser skip it visibly.
const BROWSER_REQUIRED = process.env.CI !== undefined && process.env.CI !== '' && process.env.CI !== 'false'

async function build_skinned_character_glb (options: {
  rigName: string
  pelvisBoneName: string
  thighName: string
  shinName: string
  footName: string
  handName: string
  clipName: string
  includeSwingAnim: boolean
}): Promise<Uint8Array> {
  const doc = new Document()
  const buf = doc.createBuffer()
  const scene = doc.createScene('Scene')

  const root = doc.createNode('root')
  const pelvis = doc.createNode(options.pelvisBoneName).setTranslation([0, 1.0, 0])
  const thigh = doc.createNode(options.thighName).setTranslation([0.15, 0, 0])
  const shin = doc.createNode(options.shinName).setTranslation([0, -0.45, 0])
  const foot = doc.createNode(options.footName).setTranslation([0, -0.45, 0])
  const hand = doc.createNode(options.handName).setTranslation([0, 0.2, 0.2])

  root.addChild(pelvis)
  pelvis.addChild(thigh).addChild(hand)
  thigh.addChild(shin)
  shin.addChild(foot)

  const joints = [root, pelvis, thigh, shin, foot, hand]
  const ibmArray = new Float32Array(joints.length * 16)
  // Identity-style inverse bind matrices (adjusted Y translations for pelvis/leg)
  const worldPositions: Array<[number, number, number]> = [
    [0, 0, 0],
    [0, 1.0, 0],
    [0.15, 1.0, 0],
    [0.15, 0.55, 0],
    [0.15, 0.1, 0],
    [0, 1.2, 0.2]
  ]
  for (let j = 0; j < joints.length; j++) {
    const off = j * 16
    ibmArray[off + 0] = 1; ibmArray[off + 5] = 1; ibmArray[off + 10] = 1; ibmArray[off + 15] = 1
    ibmArray[off + 12] = -worldPositions[j][0]
    ibmArray[off + 13] = -worldPositions[j][1]
    ibmArray[off + 14] = -worldPositions[j][2]
  }
  const ibmAcc = doc.createAccessor().setType('MAT4').setArray(ibmArray).setBuffer(buf)
  const skin = doc.createSkin(`${options.rigName}_skin`).setInverseBindMatrices(ibmAcc)
  joints.forEach((j) => skin.addJoint(j))

  const posAcc = doc.createAccessor().setType('VEC3').setArray(new Float32Array([
    -0.2, 0.8, 0,
    0.2, 0.8, 0,
    0, 1.6, 0
  ])).setBuffer(buf)
  const jointAcc = doc.createAccessor().setType('VEC4').setArray(new Uint16Array([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0
  ])).setBuffer(buf)
  const weightAcc = doc.createAccessor().setType('VEC4').setArray(new Float32Array([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0
  ])).setBuffer(buf)

  const prim = doc.createPrimitive()
    .setAttribute('POSITION', posAcc)
    .setAttribute('JOINTS_0', jointAcc)
    .setAttribute('WEIGHTS_0', weightAcc)
  const mesh = doc.createMesh(`${options.rigName}_mesh`).addPrimitive(prim)
  const meshNode = doc.createNode(`${options.rigName}_node`).setMesh(mesh).setSkin(skin)

  scene.addChild(root).addChild(meshNode)
  doc.getRoot().setDefaultScene(scene)

  if (options.includeSwingAnim) {
    const timeAcc = doc.createAccessor().setType('SCALAR').setArray(new Float32Array([0, 0.15, 0.3, 0.4])).setBuffer(buf)
    // Y-axis rotation quaternions from -1.0 rad -> 0 -> +1.0 rad -> +1.0 rad
    const rotAcc = doc.createAccessor().setType('VEC4').setArray(new Float32Array([
      0, Math.sin(-0.5), 0, Math.cos(-0.5),
      0, 0, 0, 1,
      0, Math.sin(0.5), 0, Math.cos(0.5),
      0, Math.sin(0.5), 0, Math.cos(0.5)
    ])).setBuffer(buf)
    const sampler = doc.createAnimationSampler().setInput(timeAcc).setOutput(rotAcc).setInterpolation('LINEAR')
    const channel = doc.createAnimationChannel().setTargetNode(pelvis).setTargetPath('rotation').setSampler(sampler)
    doc.createAnimation(options.clipName).addSampler(sampler).addChannel(channel)
  } else {
    const timeAcc = doc.createAccessor().setType('SCALAR').setArray(new Float32Array([0, 0.5])).setBuffer(buf)
    const rotAcc = doc.createAccessor().setType('VEC4').setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1])).setBuffer(buf)
    const sampler = doc.createAnimationSampler().setInput(timeAcc).setOutput(rotAcc).setInterpolation('LINEAR')
    const channel = doc.createAnimationChannel().setTargetNode(pelvis).setTargetPath('rotation').setSampler(sampler)
    doc.createAnimation(options.clipName).addSampler(sampler).addChannel(channel)
  }

  return await new WebIO().writeBinary(doc)
}

function content_type_for_path (path: string): string {
  if (path.endsWith('.html')) return 'text/html; charset=utf-8'
  if (path.endsWith('.js')) return 'application/javascript; charset=utf-8'
  if (path.endsWith('.json')) return 'application/json; charset=utf-8'
  if (path.endsWith('.glb')) return 'model/gltf-binary'
  return 'application/octet-stream'
}

describe('E2E browser discovery', () => {
  const noManaged = (): string => { throw new Error('not installed') }

  it('finds the runner Chrome on Linux through PATH', () => {
    const present = new Set(['/usr/local/sbin/google-chrome'])
    const found = find_browser_executable('linux', { PATH: '/usr/local/bin:/usr/local/sbin' }, (p) => present.has(p), noManaged)
    expect(found).toBe('/usr/local/sbin/google-chrome')
  })

  it('finds Chromium-family browsers at standard Linux and per-user Windows locations', () => {
    expect(find_browser_executable('linux', {}, (p) => p === '/usr/bin/chromium-browser', noManaged)).toBe('/usr/bin/chromium-browser')
    const userChrome = 'C:/Users/dev/AppData/Local/Google/Chrome/Application/chrome.exe'
    expect(find_browser_executable('win32', { LOCALAPPDATA: 'C:/Users/dev/AppData/Local' }, (p) => p === userChrome, noManaged)).toBe(userChrome)
  })

  it('prefers the explicit override and rejects a stale override path', () => {
    const env = { M2M_E2E_BROWSER: '/custom/chrome', PATH: '/usr/bin' }
    expect(find_browser_executable('linux', env, () => true, noManaged)).toBe('/custom/chrome')
    expect(() => find_browser_executable('linux', env, (p) => p !== '/custom/chrome', noManaged)).toThrow(/M2M_E2E_BROWSER/)
  })

  it('reports no browser instead of guessing', () => {
    expect(find_browser_executable('linux', { PATH: '/usr/bin' }, () => false, noManaged)).toBeNull()
  })
})

describe('Standalone Player End-to-End Browser Verification', () => {
  it.runIf(E2E_BROWSER !== null || BROWSER_REQUIRED)('exports real multi-character GLBs, serves the standalone player over HTTP, and executes grounding, movement, combat, replay, and .m2m.zip persistence', async () => {
    const executablePath = E2E_BROWSER
    if (executablePath === null) {
      throw new Error(
        `No Chromium-family browser found for the E2E test. Install Chrome, Chromium, or Edge, or set ${BROWSER_ENV_OVERRIDE} to its executable path.`
      )
    }

    const heroGlb = await build_skinned_character_glb({
      rigName: 'hero',
      pelvisBoneName: 'pelvis',
      thighName: 'thigh_l',
      shinName: 'shin_l',
      footName: 'foot_l',
      handName: 'hand_r',
      clipName: 'HeroSlash',
      includeSwingAnim: true
    })
    const dragonGlb = await build_skinned_character_glb({
      rigName: 'dragon',
      pelvisBoneName: 'hips',
      thighName: 'leg_l',
      shinName: 'calf_l',
      footName: 'paw_l',
      handName: 'claw_r',
      clipName: 'DragonIdle',
      includeSwingAnim: false
    })

    const project = create_default_motion_project('Multi-Rig E2E Arena')
    project.assets = [
      { assetId: 'asset_hero', kind: 'character', path: 'hero.glb', format: 'glb', hash: 'h1', rigId: 'rig_hero', clipIds: ['clip_hero_slash'] },
      { assetId: 'asset_dragon', kind: 'character', path: 'dragon.glb', format: 'glb', hash: 'd1', rigId: 'rig_dragon', clipIds: ['clip_dragon_idle'] }
    ]
    project.clips = [
      { clipId: 'clip_hero_slash', name: 'HeroSlash', duration: 0.4, fps: 30, loop: false, rootMotion: false, sourceHash: 'hc' },
      { clipId: 'clip_dragon_idle', name: 'DragonIdle', duration: 0.5, fps: 30, loop: true, rootMotion: false, sourceHash: 'dc' }
    ]
    project.attachments = [
      {
        anchorId: 'anc_hero_grip',
        label: 'Hero Grip',
        parentAssetId: 'asset_hero',
        parentBoneId: 'bone_hand_r',
        localTransform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        semanticRole: 'main-hand',
        offhandTargetAnchorId: null,
        exportBoneName: 'hand_r',
        space: 'bone-local',
        units: 'meters'
      },
      {
        anchorId: 'anc_hero_tip',
        label: 'Hero Sword Tip',
        parentAssetId: 'asset_hero',
        parentBoneId: 'bone_hand_r',
        localTransform: { position: [0, 0, 1.1], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        semanticRole: 'weapon-tip',
        offhandTargetAnchorId: null,
        exportBoneName: 'hand_r',
        space: 'bone-local',
        units: 'meters'
      }
    ]
    project.contactTracks = [
      {
        trackId: 'ct_hero_l',
        clipId: 'clip_hero_slash',
        limbId: 'limb_left_leg',
        timeDomain: 'source-seconds',
        interpretation: 'stationary',
        intervals: [{ intervalId: 'iv_h', startTime: 0, endTime: 0.4, confidence: 1, source: 'manual', locked: true }],
        manualOverrides: [],
        detectionSettings: {
          entryHeightMeters: 0.08,
          releaseHeightMeters: 0.14,
          entrySpeedMps: 0.45,
          releaseSpeedMps: 0.85,
          minDurationSeconds: 0.08,
          mergeGapSeconds: 0.05,
          groundReferenceY: 0,
          expectedTravelSpeedMps: 0,
          expectedTravelDirection: [0, 0, 1]
        },
        sourceHash: '',
        stale: false
      }
    ]
    project.combatProfiles = [
      {
        profileId: 'cp_hero',
        rigId: 'rig_hero',
        defaultActionId: 'act_hero_slash',
        actions: [
          {
            actionId: 'act_hero_slash',
            label: 'Hero Slash',
            clipId: 'clip_hero_slash',
            playbackRate: 1,
            startupDuration: 0.02,
            totalDuration: 0.4,
            movementPolicy: 'locked',
            interruptionPriority: 2,
            staminaCost: 10,
            damage: 25,
            hitstunDuration: 0.3,
            knockbackImpulse: [0, 0, 0.5],
            activeTraceWindows: [
              { windowId: 'win_h1', startTime: 0.04, endTime: 0.3, traceId: 'tr_hero_sword', strikeGroupId: 'sg_hero_1' }
            ],
            transitionWindows: [],
            invulnerabilityWindows: []
          }
        ],
        traces: [
          {
            traceId: 'tr_hero_sword',
            label: 'Hero Sword Trace',
            startAnchorId: 'anc_hero_grip',
            endAnchorId: 'anc_hero_tip',
            shapeType: 'swept-sphere',
            radiusMeters: 0.2,
            spatialSamples: 6,
            maxTemporalSubsteps: 8,
            maxArcAngleRadians: 0.2,
            repeatPolicy: 'once-per-strike',
            rearmIntervalSeconds: 0.25,
            respectEnvironmentOcclusion: false
          }
        ],
        hurtboxes: [
          {
            hurtboxId: 'hb_hero',
            label: 'Hero Body',
            ownerId: 'rig_hero',
            boneId: 'bone_pelvis',
            shape: 'capsule',
            localOffset: [0, -0.3, 0],
            localEndOffset: [0, 0.5, 0],
            radiusMeters: 0.35,
            hitGroup: 'body',
            damageMultiplier: 1,
            defenseRouting: 'standard'
          }
        ],
        maxHealth: 100,
        maxStamina: 100,
        staminaRegenPerSecond: 15,
        simultaneousTradePolicy: 'allow-trade'
      },
      {
        profileId: 'cp_dragon',
        rigId: 'rig_dragon',
        defaultActionId: 'act_dragon_idle',
        actions: [],
        traces: [],
        hurtboxes: [
          {
            hurtboxId: 'hb_dragon',
            label: 'Dragon Body',
            ownerId: 'rig_dragon',
            boneId: 'bone_hips',
            shape: 'capsule',
            localOffset: [0, -0.3, 0],
            localEndOffset: [0, 0.5, 0],
            radiusMeters: 0.4,
            hitGroup: 'body',
            damageMultiplier: 1,
            defenseRouting: 'standard'
          }
        ],
        maxHealth: 100,
        maxStamina: 100,
        staminaRegenPerSecond: 10,
        simultaneousTradePolicy: 'allow-trade'
      }
    ]
    project.scenarios = [
      {
        scenarioId: 'scn_e2e',
        label: 'Multi-Rig Combat Arena',
        seed: 1,
        fixedTickHz: 60,
        obstacles: create_default_test_obstacles(),
        actors: [
          {
            actorId: 'actor_player',
            label: 'Hero',
            team: 'player',
            rigId: 'rig_hero',
            combatProfileId: 'cp_hero',
            position: [0, 0, 0],
            yawRadians: 0,
            behavior: 'player-controlled',
            moveSpeedMps: 3.0
          },
          {
            actorId: 'actor_target',
            label: 'Dragon',
            team: 'enemy',
            rigId: 'rig_dragon',
            combatProfileId: 'cp_dragon',
            position: [0, 0, 0.9],
            yawRadians: Math.PI,
            behavior: 'stationary',
            moveSpeedMps: 2.0
          }
        ]
      }
    ]

    const assetBlobs = new Map<string, Uint8Array>([
      ['hero.glb', heroGlb],
      ['dragon.glb', dragonGlb]
    ])
    for (const asset of project.assets) {
      const gltf = await new GLTFLoader().parseAsync(new Uint8Array(assetBlobs.get(asset.path)!).buffer, '')
      const meshes: SkinnedMesh[] = []
      gltf.scene.traverse((object) => {
        if ((object as SkinnedMesh).isSkinnedMesh) meshes.push(object as SkinnedMesh)
      })
      const skeleton = meshes[0].skeleton
      const registry = new RigIdentityRegistry(asset.rigId)
      project.rigs.push(registry.register_skeleton(skeleton, meshes))
      project.rigProfiles.push(RigCapabilityMapper.build_profile(skeleton, registry))
    }
    project.contactTracks[0].limbId = project.rigProfiles[0].supportLimbs[0].limbId

    // Verify .m2m.zip save/reopen preserves both multi-character GLBs
    const archiveBytes = await ProjectArchive.pack(project, assetBlobs)
    const reopened = await ProjectArchive.unpack(archiveBytes)
    expect(reopened.assets.get('hero.glb')).toEqual(heroGlb)
    expect(reopened.assets.get('dragon.glb')).toEqual(dragonGlb)

    // Export standalone playable web package with recorded attack input for Replay verification
    const recordedInputs = [
      { tick: 1, actorId: 'actor_player', moveInput: [0, 0] as [number, number], turnInput: 0, actionTriggerId: 'act_hero_slash', blocking: false, parryPressed: false }
    ]
    const pkgBytes = await PortablePlayerPackager.export_package(project, {
      entryScenarioId: 'scn_e2e',
      recordedInputs,
      assetBlobs
    })
    const verified = await UniversalExportCenter.verify_exported_package({ preset: 'standalone-player', packageBytes: pkgBytes })
    expect(verified.issues).toEqual([])

    const invalid = structuredClone(project)
    invalid.scenarios[0].actors[0].characterAssetId = 'asset_dragon'
    invalid.combatProfiles[0].hurtboxes[0].boneId = 'bone_claw_r'
    invalid.combatProfiles[0].actions[0].clipId = 'clip_dragon_idle'
    invalid.combatProfiles[0].actions[0].activeTraceWindows[0].traceId = 'missing_trace'
    invalid.contactTracks[0].intervals[0].endTime = 1
    invalid.wingProfiles = [{
      rigId: 'rig_hero', wingId: 'wing_hero', side: 'left', shoulderBoneId: 'bone_claw_r',
      elbowBoneId: null, wristBoneId: null, digitBoneIds: [], wingSpanMeters: 1, flapFrequencyHz: 1,
      strokeAmplitudeRad: 0.4, upstrokeFoldRatio: 0.5, fingerSpreadAmount: 0, membraneTension: 0.5,
      tipFollowThroughLag: 0, bodyBobMeters: 0, flightMode: 'flap'
    }]
    invalid.animationStacks = [{ rigId: 'rig_hero', stackId: 'bad_stack', targetClipId: 'clip_dragon_idle', layers: [] }]
    invalid.clips[1].name = 'Animation missing from GLB'
    const invalidBytes = await PortablePlayerPackager.export_package(invalid, { assetBlobs })
    const rejected = await UniversalExportCenter.verify_exported_package({ preset: 'standalone-player', packageBytes: invalidBytes })
    expect(rejected.passed).toBe(false)
    expect(rejected.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining([
      'UNRESOLVED_ACTOR_ASSET', 'UNRESOLVED_BONE_REF', 'UNRESOLVED_CLIP_REF', 'UNRESOLVED_ATTACK_TRACE',
      'INVALID_CONTACT_TIME', 'UNBOUND_ACTOR_CLIP'
    ]))

    const zip = await JSZip.loadAsync(pkgBytes)
    const filesMap = new Map<string, Uint8Array>()
    for (const key of Object.keys(zip.files)) {
      if (!zip.files[key].dir) {
        filesMap.set(`/${key}`, await zip.files[key].async('uint8array'))
      }
    }

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const urlPath = (req.url ?? '/').split('?')[0]
      const target = urlPath === '/' ? '/index.html' : urlPath
      const payload = filesMap.get(target)
      if (payload === undefined) {
        res.statusCode = 404
        res.end('Not found')
        return
      }
      res.setHeader('Content-Type', content_type_for_path(target))
      res.end(Buffer.from(payload))
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    const browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl']
    })

    try {
      const page = await browser.newPage()
      const pageErrors: string[] = []
      page.on('pageerror', (err) => pageErrors.push(err.message))

      await page.goto(baseUrl, { waitUntil: 'networkidle' })
      await page.waitForFunction(() => {
        const s = document.getElementById('status')?.textContent ?? ''
        return s.startsWith('Running ')
      }, { timeout: 10000 })

      expect(pageErrors).toEqual([])

      // Pause loop so deterministic stepping checks exact ticks/actions
      await page.click('#btn-play')

      // Check initial telemetry confirms distinct multi-character assets & grounded anchors
      const readTelemetry = async () => JSON.parse(
        (await page.textContent('#telemetry')) ?? '{}'
      ) as {
        tick: number
        actors: Array<{ actorId: string, health: number, assetPath: string | null, clipCount: number, contactTrackCount: number, position: [number, number, number] }>
        plantedAnchors: Array<{ actorId: string, limbId: string }>
        recentCombatEvents: Array<{ outcome: string, damageApplied: number }>
      }

      await page.click('#btn-step')
      const telStart = await readTelemetry()
      const heroMeta = telStart.actors.find((a) => a.actorId === 'actor_player')!
      const dragonMeta = telStart.actors.find((a) => a.actorId === 'actor_target')!
      expect(heroMeta.assetPath).toBe('hero.glb')
      expect(dragonMeta.assetPath).toBe('dragon.glb')
      expect(heroMeta.contactTrackCount).toBe(1)
      expect(telStart.plantedAnchors.some((a) => a.actorId === 'actor_player')).toBe(true)

      // Exercise movement via ArrowRight while stepping ticks
      const startX = heroMeta.position[0]
      await page.keyboard.down('KeyD')
      for (let i = 0; i < 6; i++) await page.click('#btn-step')
      await page.keyboard.up('KeyD')
      const telMoved = await readTelemetry()
      const movedX = telMoved.actors.find((a) => a.actorId === 'actor_player')!.position[0]
      expect(movedX).toBeGreaterThan(startX)

      // Reset, trigger real swept melee combat strike, and verify damage through real CombatResolver
      await page.click('#btn-reset')
      await page.click('#btn-attack')
      for (let i = 0; i < 16; i++) await page.click('#btn-step')

      const telHit = await readTelemetry()
      const dragonAfterHit = telHit.actors.find((a) => a.actorId === 'actor_target')!
      expect(dragonAfterHit.health).toBe(75)
      expect(telHit.recentCombatEvents.some((e) => e.outcome === 'hit' && e.damageApplied === 25)).toBe(true)

      // Reset restores HP to 100
      await page.click('#btn-reset')
      const telReset = await readTelemetry()
      expect(telReset.actors.find((a) => a.actorId === 'actor_target')!.health).toBe(100)

      // Replay recorded inputs reproduces the exact combat hit
      await page.click('#btn-replay')
      await page.waitForFunction(() => {
        const raw = document.getElementById('telemetry')?.textContent ?? '{}'
        try {
          const parsed = JSON.parse(raw) as { actors?: Array<{ actorId: string, health: number }> }
          const target = parsed.actors?.find((a) => a.actorId === 'actor_target')
          return target !== undefined && target.health === 75
        } catch {
          return false
        }
      }, { timeout: 10000 })
    } finally {
      await browser.close()
      server.close()
    }
  }, 30000)
})
