// @vitest-environment node
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { GLB_BUFFER, WebIO } from '@gltf-transform/core'
import JSZip from 'jszip'
import { chromium, type Locator, type Page } from 'playwright-core'
import { createServer, type InlineConfig, type ViteDevServer } from 'vite'
import { describe, expect, it } from 'vitest'
import { AssetValidator } from '../lib/asset-validation/AssetValidator.ts'
import { ProjectArchive } from '../lib/project/ProjectArchive.ts'
import { BROWSER_ENV_OVERRIDE, BROWSER_REQUIRED, E2E_BROWSER, WEBGL_LAUNCH_ARGS } from './e2e-browser.ts'

/*
 * The main user journey, end to end in a real browser against the Vite dev server:
 *
 *   Auto-Rigger: upload a GLB → Orient → Markers (auto-placed) → Preview
 *   → "Finish — Open in Studio" → Studio: Download → GLB format → Download
 *
 * and then checks the downloaded file is a valid, skinned, animated glTF.
 */

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const MODEL_FILE = resolve(REPO_ROOT, 'tests/fixtures/models/human-small.glb')
const STEP_TIMEOUT_MS = 60_000

async function start_dev_server (): Promise<{ server: ViteDevServer, base_url: string }> {
  const { default: config } = await import('../../vite.config.js') as { default: InlineConfig }
  const server = await createServer({
    ...config,
    configFile: false,
    // The standalone-player plugin rewrites the committed player bundle at startup. Other
    // tests read that file, so don't touch it from here.
    plugins: (config.plugins ?? []).filter((plugin) =>
      !(plugin !== null && typeof plugin === 'object' && 'name' in plugin && plugin.name === 'mesh2motion-standalone-player-bundle')),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, open: false, hmr: false }
  })
  await server.listen()
  const address = server.httpServer?.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return { server, base_url: `http://127.0.0.1:${port}` }
}

async function click_when_visible (page: Page, selector: string): Promise<void> {
  const target = page.locator(selector)
  await target.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS })
  await target.click()
}

async function marker_position (marker: Locator): Promise<{ x: number, y: number }> {
  return await marker.evaluate((element) => {
    const { left, top } = (element as HTMLElement).style
    return { x: parseFloat(left), y: parseFloat(top) }
  })
}

function marker_distance (a: { x: number, y: number }, b: { x: number, y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

async function saved_marker_position (page: Page, key: string): Promise<number[] | null> {
  return await page.evaluate(async (markerKey) => await new Promise<number[] | null>((resolve, reject) => {
    const open = indexedDB.open('mesh2motion-rig-session')
    open.onerror = () => { reject(open.error) }
    open.onsuccess = () => {
      const db = open.result
      const request = db.transaction('records').objectStore('records').get('rig')
      request.onsuccess = () => { resolve(request.result?.markers?.[markerKey] ?? null) }
      request.onerror = () => { reject(request.error) }
      db.close()
    }
  }), key)
}

describe('Auto-Rigger to export, end to end', () => {
  it.runIf(E2E_BROWSER !== null || BROWSER_REQUIRED)('keeps Workbench edits through mode switches, jobs, tab navigation and project recovery', async () => {
    if (E2E_BROWSER === null) throw new Error(`Set ${BROWSER_ENV_OVERRIDE} to a Chromium-family browser.`)
    const { server, base_url } = await start_dev_server()
    const browser = await chromium.launch({ executablePath: E2E_BROWSER, headless: true, args: WEBGL_LAUNCH_ARGS })
    try {
      const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1280, height: 800 } })
      page.setDefaultTimeout(STEP_TIMEOUT_MS)
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(`${base_url}/quick-start.html`)
      const mode = page.getByRole('switch', { name: 'Pro Mode' })
      await mode.focus()
      await page.keyboard.press('Space')
      expect(await mode.isChecked()).toBe(true)
      await page.getByRole('link', { name: 'Open attack setup' }).click()
      const tab = page.getByRole('tab', { name: 'Combat' })
      await tab.waitFor()
      expect(await tab.getAttribute('aria-selected')).toBe('true')
      expect(await mode.isChecked()).toBe(true)
      await page.locator('#wb-active-clip').waitFor()
      await click_when_visible(page, '#wb-example-sword')
      await expect.poll(() => page.locator('#wb-latest-status').textContent(), { timeout: STEP_TIMEOUT_MS }).toContain('Attached')
      await page.getByRole('button', { name: 'Move Grip', exact: true }).click()
      await page.getByRole('button', { name: 'Done Editing in Viewport' }).waitFor()
      await page.keyboard.press('Escape')
      expect(await page.getByRole('button', { name: 'Move Grip', exact: true })
        .evaluate((button) => document.activeElement === button)).toBe(true)
      await click_when_visible(page, '#wb-prepare-weapon')
      await expect.poll(() => page.locator('#wb-latest-status').textContent(), { timeout: STEP_TIMEOUT_MS }).toContain('Inspected')
      const grip = page.getByRole('spinbutton', { name: 'Grip X (m)' })
      await grip.fill('0.24')
      await grip.press('Home')
      const sameGrip = await grip.elementHandle()
      await page.locator('#wb-fit-colliders').evaluate((button: HTMLButtonElement) => button.click())
      await expect.poll(() => page.locator('#wb-latest-status').textContent(), { timeout: STEP_TIMEOUT_MS }).toMatch(/Fitted|failed/i)
      expect(await sameGrip?.evaluate((input) => document.activeElement === input && input.isConnected)).toBe(true)
      expect(await grip.inputValue()).toBe('0.24')
      await grip.press('End')
      await grip.press('7')
      expect(await grip.inputValue()).toBe('0.247')
      const combat = page.locator('#wb-panel-combat')
      const scroll = await combat.evaluate((panel) => {
        panel.scrollTop = (panel.scrollHeight - panel.clientHeight) * 0.6
        return panel.scrollTop
      })
      expect(scroll).toBeGreaterThan(0)
      await tab.focus()
      await page.keyboard.press('ArrowRight')
      expect(await page.getByRole('tab', { name: 'Studio & Test' }).getAttribute('aria-selected')).toBe('true')
      await page.keyboard.press('ArrowLeft')
      expect(await tab.getAttribute('aria-selected')).toBe('true')
      expect(await combat.evaluate((panel) => panel.scrollTop)).toBe(scroll)
      expect(await grip.inputValue()).toBe('0.247')

      await mode.focus()
      await page.keyboard.press('Space')
      expect(await mode.isChecked()).toBe(false)
      expect(await grip.isVisible()).toBe(false)
      await click_when_visible(page, '#wb-confirm-weapon')
      expect(await page.locator('#wb-panel-combat').textContent()).toContain('Custom weapon anchors are active')
      await click_when_visible(page, '#wb-cg-add-combo')
      await page.getByRole('tab', { name: 'Animation', exact: true }).click()
      await click_when_visible(page, '#wb-add-add-layer')
      expect(await page.locator('#wb-panel-editor').textContent()).toContain('Additive Polish')
      const firstClip = await page.locator('#wb-active-clip').inputValue()
      await page.locator('#animations-items .anim-item:not(.is-playing)').first()
        .getByRole('button', { name: /^Play / }).click()
      await expect.poll(() => page.locator('#wb-active-clip').inputValue()).not.toBe(firstClip)
      await click_when_visible(page, '#wb-add-upper-layer')
      await expect.poll(() => page.locator('#wb-save-status').textContent(), { timeout: STEP_TIMEOUT_MS }).toBe('Saved in this browser')
      await page.getByRole('button', { name: 'Actions', exact: true }).click()
      await page.getByRole('searchbox', { name: 'Find an action' }).fill('plant feet')
      expect(await page.getByRole('button', { name: 'Find Foot Plants', exact: true }).count()).toBe(1)
      await page.keyboard.press('Escape')
      await expect.poll(() => page.getByRole('button', { name: 'Actions', exact: true })
        .evaluate((button) => document.activeElement === button)).toBe(true)
      const actions = page.getByRole('dialog', { name: 'Workbench actions' })
      await page.locator('#wb-action-dialog').waitFor({ state: 'detached' })
      await page.getByRole('button', { name: 'Actions', exact: true }).press('Control+k')
      await actions.waitFor({ timeout: 10_000 })
      await actions.getByText('Keyboard shortcuts', { exact: true }).click()
      await actions.getByLabel('Open Actions').selectOption('x')
      await page.keyboard.press('Escape')
      await page.locator('#wb-action-dialog').waitFor({ state: 'detached' })
      await page.getByRole('button', { name: 'Actions', exact: true }).focus()
      await page.keyboard.press('Control+Shift+x')
      await actions.waitFor()
      await page.keyboard.press('Escape')

      await page.getByRole('link', { name: 'Quick Start', exact: true }).click()
      await page.getByRole('link', { name: 'RigSmith Project', exact: true }).first().click()
      await expect.poll(() => page.locator('#wb-latest-status').textContent(), { timeout: STEP_TIMEOUT_MS }).toContain('Restored')
      expect(await page.locator('#wb-panel-editor').textContent()).toContain('Upper-Body Override')
      await page.locator('#wb-active-clip').selectOption(firstClip)
      expect(await page.locator('#wb-panel-editor').textContent()).toContain('Additive Polish')
      expect(await mode.isChecked()).toBe(false)
      await page.getByRole('tab', { name: 'Save & Export' }).click()
      const exportAnimation = async () => {
        const [file] = await Promise.all([
          page.waitForEvent('download'),
          page.getByRole('button', { name: 'Check and Download' }).click().then(async () => {
            await expect.poll(() => page.locator('#wb-latest-status').textContent(), { timeout: 10_000 })
              .toContain('Validated and exported GLB')
          })
        ])
        const bytes = new Uint8Array(await readFile(await file.path()))
        const validation = await AssetValidator.validate_glb_bytes(bytes)
        expect(validation.numErrors).toBe(0)
        const asset = (await new WebIO().readBinary(bytes)).getRoot()
        return {
          joints: asset.listSkins().map((skin) => skin.listJoints().map((joint) => joint.getName())),
          tracks: asset.listAnimations().map((animation) => animation.listChannels().map((channel) =>
            [channel.getTargetNode()?.getName(), channel.getTargetPath(), channel.getSampler()?.getInput()?.getCount()]))
        }
      }
      const basicExport = await exportAnimation()
      await mode.focus()
      await page.keyboard.press('Space')
      expect(await exportAnimation()).toEqual(basicExport)
      await page.getByRole('tab', { name: 'Combat' }).click()
      expect(await grip.inputValue()).toBe('0.247')
      await page.getByRole('tab', { name: 'Save & Export' }).click()
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Save Project ZIP' }).click()
      ])
      const zipPath = await download.path()
      const exported = await ProjectArchive.unpack(new Uint8Array(await readFile(zipPath)))
      expect(exported.project.combatGraphs?.[0].nodes.length).toBeGreaterThan(2)
      expect(exported.project.attachments.find((anchor) => anchor.anchorId === 'anc_main_grip')?.localTransform.position[0]).toBe(0.247)
      expect(exported.project.animationStacks?.some((stack) => stack.layers.some((layer) => layer.label === 'Additive Polish'))).toBe(true)
      expect(exported.project.animationStacks?.some((stack) => stack.layers.some((layer) => layer.label === 'Upper-Body Override'))).toBe(true)

      await page.locator('#wb-load-project-input').setInputFiles(zipPath)
      const conflict = page.getByRole('dialog', { name: 'Choose a project version' })
      await conflict.waitFor()
      await conflict.getByRole('button', { name: 'Open ZIP as a separate copy' }).click()
      await expect.poll(() => page.locator('#wb-latest-status').textContent(), { timeout: STEP_TIMEOUT_MS }).toContain('from Project ZIP')
      await page.locator('#wb-export-preset').selectOption('standalone-player')
      await page.getByRole('button', { name: 'Test Export Here' }).click()
      const player = page.frameLocator('iframe[title="Exported RigSmith player"]')
      await player.locator('#stage canvas').waitFor({ timeout: STEP_TIMEOUT_MS })
      await expect.poll(() => player.locator('#status').textContent(), { timeout: STEP_TIMEOUT_MS }).toContain('Running RigSmith')
      await page.getByRole('button', { name: 'Close Preview' }).click()
      await page.getByLabel('Recipe', { exact: true }).selectOption('Validate Export Batch')
      await page.getByRole('button', { name: 'Preview Batch' }).click()
      await expect.poll(() => page.locator('#wb-latest-status').textContent(), { timeout: STEP_TIMEOUT_MS }).toContain('Batch preview ready')
      await mode.focus()
      await page.keyboard.press('Space')
      expect(await mode.isChecked()).toBe(false)
      expect(await page.getByRole('region', { name: 'Batch results' }).isVisible()).toBe(true)
      await page.setViewportSize({ width: 640, height: 480 })
      await mode.focus()
      const modeBox = await mode.locator('..').boundingBox()
      expect(modeBox !== null && modeBox.x + modeBox.width <= 640).toBe(true)
      expect(await page.getByRole('tab', { name: 'Save & Export' }).isVisible()).toBe(true)
      expect(errors).toEqual([])
    } finally {
      await browser.close()
      await server.close()
    }
  }, 240_000)

  it.runIf(E2E_BROWSER !== null || BROWSER_REQUIRED)('rigs an uploaded model, opens it in the Studio, and downloads a valid animated GLB', async () => {
    if (E2E_BROWSER === null) {
      throw new Error(`No Chromium-family browser found. Install Chrome, Chromium, or Edge, or set ${BROWSER_ENV_OVERRIDE}.`)
    }

    const { server, base_url } = await start_dev_server()
    const browser = await chromium.launch({ executablePath: E2E_BROWSER, headless: true, args: WEBGL_LAUNCH_ARGS })
    const page_errors: string[] = []
    const worker_urls: string[] = []

    try {
      const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()
      page.setDefaultTimeout(STEP_TIMEOUT_MS)
      page.on('pageerror', (error) => page_errors.push(error.message))
      page.on('worker', (worker) => worker_urls.push(worker.url()))

      // 1. Upload
      await page.goto(`${base_url}/create.html`)
      await page.locator('#model-upload').setInputFiles(MODEL_FILE)

      // Place a marker, use keyboard undo and redo, and resume the saved edit after reloading.
      await click_when_visible(page, '#mx-prepare-character')
      const knee = page.getByRole('button', { name: 'Move Knee L marker' })
      await knee.waitFor({ state: 'visible' })
      const start = await marker_position(knee)
      expect(await knee.textContent()).toBe('')
      await expect.poll(() => saved_marker_position(page, 'knee_l')).not.toBeNull()
      const original_knee = await saved_marker_position(page, 'knee_l')
      const dot = await knee.locator('.mx-marker-dot').boundingBox()
      const overlay = await page.locator('#mx-marker-overlay').boundingBox()
      if (dot === null || overlay === null) throw new Error('Joint point is not visible')
      expect(Math.abs(dot.x + dot.width / 2 - overlay.x - start.x)).toBeLessThan(1)
      expect(Math.abs(dot.y + dot.height / 2 - overlay.y - start.y)).toBeLessThan(1)
      const x = dot.x + dot.width / 2 + 5
      const y = dot.y + dot.height / 2 + 3
      await page.mouse.move(x, y)
      const magnifier = page.locator('#mx-joint-magnifier')
      expect(await knee.locator('.mx-marker-dot').boundingBox()).toEqual(dot)
      await page.mouse.down()
      await magnifier.waitFor({ state: 'visible' })
      const magnifier_box = await magnifier.boundingBox()
      if (magnifier_box === null) throw new Error('Joint magnifier is not visible')
      expect(magnifier_box.width).toBeLessThanOrEqual(110)
      expect(magnifier_box.x - (overlay.x + start.x)).toBeCloseTo(18, 0)
      const magnifier_canvas = magnifier.locator('canvas')
      const canvas_box = await magnifier_canvas.boundingBox()
      if (canvas_box === null) throw new Error('Magnified image is not visible')
      expect(canvas_box.width).toBeLessThanOrEqual(magnifier_box.width)
      expect(canvas_box.height).toBeLessThanOrEqual(magnifier_box.height)
      expect(canvas_box.x).toBeGreaterThanOrEqual(magnifier_box.x)
      expect(canvas_box.y).toBeGreaterThanOrEqual(magnifier_box.y)
      expect(canvas_box.x + canvas_box.width).toBeLessThanOrEqual(magnifier_box.x + magnifier_box.width)
      expect(canvas_box.y + canvas_box.height).toBeLessThanOrEqual(magnifier_box.y + magnifier_box.height)
      await expect.poll(() => magnifier_canvas.evaluate((element: HTMLCanvasElement) =>
        element.getContext('2d')?.getImageData(0, 0, element.width, element.height).data.some((value, index) => index % 4 === 3 && value > 0)
      )).toBe(true)
      expect(await knee.locator('.mx-marker-dot').boundingBox()).toEqual(dot)
      expect(marker_distance(await marker_position(knee), start)).toBeLessThan(1)
      await page.mouse.move(x + 32, y - 18, { steps: 3 })
      await expect.poll(async () => (await magnifier.boundingBox())?.x).toBeCloseTo(magnifier_box.x + 32, 0)
      await page.mouse.up()
      await magnifier.waitFor({ state: 'hidden', timeout: 3_000 })
      const destination = { x: start.x + 32, y: start.y - 18 }
      await expect.poll(async () => marker_distance(await marker_position(knee), destination)).toBeLessThan(1.5)
      const moved = await marker_position(knee)
      await knee.press('ArrowRight')
      await expect.poll(async () => (await marker_position(knee)).x - moved.x).toBeCloseTo(1, 1)
      await page.keyboard.press('Control+Z')
      await expect.poll(async () => marker_distance(await marker_position(knee), moved)).toBeLessThan(1)
      const toggle = page.getByRole('checkbox', { name: 'Joint magnifier (3×)' })
      await toggle.uncheck()
      await knee.hover()
      await page.mouse.down()
      await magnifier.waitFor({ state: 'hidden' })
      await page.mouse.up()
      await toggle.check()
      await page.keyboard.press('Control+Z')
      await expect.poll(async () => marker_distance(await marker_position(knee), start)).toBeLessThan(2)
      expect(await page.locator('#mx-marker-redo').isEnabled()).toBe(true)
      await page.keyboard.press('Control+Shift+Z')
      expect(await page.locator('#mx-marker-undo').isEnabled()).toBe(true)
      await expect.poll(async () => marker_distance(await marker_position(knee), moved)).toBeLessThan(2)
      await expect.poll(() => saved_marker_position(page, 'knee_l'), { timeout: STEP_TIMEOUT_MS }).not.toEqual(original_knee)

      const ankle = page.getByRole('button', { name: 'Move Ankle L marker' })
      const other_ankle = page.getByRole('button', { name: 'Move Ankle R marker' })
      await ankle.waitFor()
      await other_ankle.waitFor()
      expect(await ankle.textContent()).toBe('')
      const ankle_start = await marker_position(ankle)
      const other_ankle_start = await marker_position(other_ankle)
      expect(ankle_start.y).toBeGreaterThan(moved.y)
      const original_ankle = await saved_marker_position(page, 'ankle_l')
      expect(original_ankle).not.toBeNull()
      await ankle.press('Shift+ArrowUp')
      await expect.poll(async () => ankle_start.y - (await marker_position(ankle)).y).toBeCloseTo(5, 1)
      await expect.poll(async () => other_ankle_start.y - (await marker_position(other_ankle)).y).toBeCloseTo(5, 1)
      const moved_ankle = await marker_position(ankle)
      const moved_other_ankle = await marker_position(other_ankle)
      await expect.poll(() => saved_marker_position(page, 'ankle_l'), { timeout: STEP_TIMEOUT_MS }).not.toEqual(original_ankle)

      // Older drafts saved the foot bones without saving ankle marker positions.
      await page.evaluate(async () => await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('mesh2motion-rig-session')
        open.onerror = () => { reject(open.error) }
        open.onsuccess = () => {
          const db = open.result
          const transaction = db.transaction('records', 'readwrite')
          transaction.oncomplete = () => {
            db.close()
            resolve()
          }
          transaction.onerror = () => {
            db.close()
            reject(transaction.error)
          }
          const records = transaction.objectStore('records')
          const request = records.get('rig')
          request.onsuccess = () => {
            const rig = request.result
            delete rig.markers.ankle_l
            delete rig.markers.ankle_r
            records.put(rig, 'rig')
          }
        }
      }))
      expect(await saved_marker_position(page, 'ankle_l')).toBeNull()
      await page.reload()
      await click_when_visible(page, '.m2m-restore-banner-resume')
      await knee.waitFor({ state: 'visible' })
      await expect.poll(async () => marker_distance(await marker_position(knee), moved)).toBeLessThan(2)
      await expect.poll(async () => marker_distance(await marker_position(ankle), moved_ankle)).toBeLessThan(2)
      await expect.poll(async () => marker_distance(await marker_position(other_ankle), moved_other_ankle)).toBeLessThan(2)

      const mode = page.getByRole('switch', { name: 'Pro Mode' })
      await mode.focus()
      await page.keyboard.press('Space')
      const jointEditorMode = page.locator('#mx-pro-skeleton-panel .mx-step-pro-checkbox')
      expect(await jointEditorMode.isChecked()).toBe(true)
      await jointEditorMode.focus()
      await page.keyboard.press('Space')
      expect(await mode.isChecked()).toBe(false)
      expect(await mode.evaluate((control) => document.activeElement === control)).toBe(true)
      await expect.poll(async () => marker_distance(await marker_position(ankle), moved_ankle)).toBeLessThan(2)

      await click_when_visible(page, '#mx-marker-next')
      await expect.poll(() => page.locator('#mx-setup-result').textContent(), { timeout: STEP_TIMEOUT_MS }).toMatch(/Ready for motion review|Rig needs review/)
      expect(await page.locator('#mx-reference-motion option').count()).toBeGreaterThanOrEqual(4)

      // 5. Hand the rigged character over to the Studio
      await click_when_visible(page, '.mx-finish-to-studio-btn:not(.mx-finish-studio-secondary)')
      await page.waitForURL(/[?&]tab=animations/)
      await page.waitForFunction(() => document.body.innerText.includes('human-small'), undefined, { timeout: STEP_TIMEOUT_MS })

      const animation = page.locator('#animations-items .anim-item').first()
      const play = animation.getByRole('button', { name: /^Play / })
      const animation_name = (await play.getAttribute('aria-label'))?.replace(/^Play /, '')
      await play.click() // Standard mode downloads the clip that is playing.
      await expect.poll(() => page.locator('#mx-inspector-anim-name').textContent()).toBe(animation_name)

      // 6. Download as GLB
      await click_when_visible(page, '#export-button')
      await page.locator('#mx-dl-format').selectOption('glb')
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#mx-dl-confirm-btn').click()
      ])
      expect(download.suggestedFilename()).toMatch(/\.glb$/)
      const download_path = await download.path()
      const glb = new Uint8Array(await readFile(download_path))

      // The file is well-formed per the Khronos validator…
      const validation = await AssetValidator.validate_glb_bytes(glb)
      expect(validation.numErrors, JSON.stringify(validation)).toBe(0)

      // …and actually contains a rigged, animated character.
      const gltf_document = await new WebIO().readBinary(glb)
      const root = gltf_document.getRoot()
      expect(root.listSkins().length).toBeGreaterThan(0)
      expect(root.listSkins()[0].listJoints().length).toBeGreaterThanOrEqual(20)
      expect(root.listMeshes().length).toBeGreaterThan(0)
      expect(root.listAnimations().length).toBeGreaterThan(0)
      expect(root.listAnimations()[0].listChannels().length).toBeGreaterThan(0)

      const import_folder = await mkdtemp(join(tmpdir(), 'rigsmith-animation-packs-'))
      try {
        const combat = join(import_folder, 'Combat')
        await mkdir(combat)
        await copyFile(join(REPO_ROOT, 'static/assets/human/animations/attack-ground-pound.glb'), join(combat, 'Ground Pound.glb'))
        const gestures = new JSZip()
        const { json, resources } = await new WebIO().binaryToJSON(new Uint8Array(await readFile(join(REPO_ROOT, 'static/assets/human/animations/clapping.glb'))))
        json.buffers![0].uri = 'Clap.bin'
        gestures.file('Clap.gltf', JSON.stringify(json))
        gestures.file('Clap.bin', resources[GLB_BUFFER])
        await writeFile(join(import_folder, 'Gestures.zip'), await gestures.generateAsync({ type: 'nodebuffer' }))

        const folder_input = page.locator('#import-animation-folder-input')
        const import_status = page.locator('#import-animation-folder-status')
        await folder_input.setInputFiles(import_folder)
        await expect.poll(() => import_status.textContent(), { timeout: STEP_TIMEOUT_MS }).toContain('Added 2 animations in 2 packs')
        const packs = page.getByLabel('Animation pack', { exact: true })
        await packs.selectOption('Gestures')
        expect(await page.locator('#animations-items .anim-custom-item:visible').count()).toBe(1)
        expect(await page.locator('#animations-items .anim-item:visible').count()).toBe(0)
        await packs.selectOption('Combat')
        expect(await page.locator('#animations-items .anim-custom-item:visible').count()).toBe(1)
        await folder_input.setInputFiles(import_folder)
        await expect.poll(() => import_status.textContent(), { timeout: STEP_TIMEOUT_MS }).toContain('2 duplicate clips skipped')
      } finally {
        await rm(import_folder, { recursive: true, force: true })
      }

      await page.goto(`${base_url}/retarget/index.html`)
      await page.getByLabel('Source skeleton', { exact: true }).selectOption('fox')
      await page.locator('#upload-file').setInputFiles({
        name: 'rigged-human.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from(glb)
      })
      await page.getByRole('button', { name: 'Suggest Joint Matches' }).waitFor()
      const sourceJoint = page.locator('#source-bones-list button').first()
      await sourceJoint.press('Space')
      const sourceName = await sourceJoint.textContent()
      await page.locator('#target-bones-list .map-target-joint').first().press('Space')
      await expect.poll(() => page.locator('#retarget-mapping-status').textContent(), { timeout: STEP_TIMEOUT_MS })
        .toContain('1 target joints mapped')
      const retargetMode = page.getByRole('switch', { name: 'Pro Mode' })
      await retargetMode.press('Space')
      expect(await page.locator('#target-bones-list .mapped-joint .mapping-source-name').first().textContent()).toBe(sourceName)

      expect(worker_urls.some((url) => url.includes('skin-weights.worker'))).toBe(true)
      expect(page_errors).toEqual([])
    } finally {
      await browser.close()
      await server.close()
    }
  }, 180_000)
})
