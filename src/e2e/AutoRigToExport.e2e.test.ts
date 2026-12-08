// @vitest-environment node
import { resolve } from 'path'
import { readFile } from 'fs/promises'
import { WebIO } from '@gltf-transform/core'
import { chromium, type Locator, type Page } from 'playwright-core'
import { createServer, type InlineConfig, type ViteDevServer } from 'vite'
import { describe, expect, it } from 'vitest'
import { AssetValidator } from '../lib/asset-validation/AssetValidator.ts'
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

async function saved_knee_position (page: Page): Promise<number[] | null> {
  return await page.evaluate(async () => await new Promise<number[] | null>((resolve, reject) => {
    const open = indexedDB.open('mesh2motion-rig-session')
    open.onerror = () => { reject(open.error) }
    open.onsuccess = () => {
      const db = open.result
      const request = db.transaction('records').objectStore('records').get('rig')
      request.onsuccess = () => { resolve(request.result?.markers?.knee_l ?? null) }
      request.onerror = () => { reject(request.error) }
      db.close()
    }
  }))
}

describe('Auto-Rigger to export, end to end', () => {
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
      await click_when_visible(page, '#load-skeleton-button')
      const knee = page.getByRole('button', { name: 'Move Knee L marker' })
      await knee.waitFor({ state: 'visible' })
      const start = await marker_position(knee)
      await expect.poll(() => saved_knee_position(page)).not.toBeNull()
      const original_knee = await saved_knee_position(page)
      const ring = await knee.locator('.mx-marker-ring').boundingBox()
      if (ring === null) throw new Error('Joint marker ring is not visible')
      const x = ring.x + ring.width / 2
      const y = ring.y + ring.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 32, y - 18, { steps: 3 })
      await page.mouse.up()
      await expect.poll(async () => marker_distance(await marker_position(knee), start)).toBeGreaterThan(10)
      const moved = await marker_position(knee)
      await page.keyboard.press('Control+Z')
      await expect.poll(async () => marker_distance(await marker_position(knee), start)).toBeLessThan(2)
      expect(await page.locator('#mx-marker-redo').isEnabled()).toBe(true)
      await page.keyboard.press('Control+Shift+Z')
      expect(await page.locator('#mx-marker-undo').isEnabled()).toBe(true)
      await expect.poll(async () => marker_distance(await marker_position(knee), moved)).toBeLessThan(2)
      await expect.poll(() => saved_knee_position(page), { timeout: STEP_TIMEOUT_MS }).not.toEqual(original_knee)

      await page.reload()
      await click_when_visible(page, '.m2m-restore-banner-resume')
      await knee.waitFor({ state: 'visible' })
      await expect.poll(async () => marker_distance(await marker_position(knee), moved)).toBeLessThan(2)

      await click_when_visible(page, '#mx-marker-next')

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

      expect(worker_urls.some((url) => url.includes('skin-weights.worker'))).toBe(true)
      expect(page_errors).toEqual([])
    } finally {
      await browser.close()
      await server.close()
    }
  }, 180_000)
})
