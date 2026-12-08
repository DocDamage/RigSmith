import { existsSync } from 'fs'
import { chromium } from 'playwright-core'

/*
 * Shared Chromium discovery for the browser end-to-end tests (*.e2e.test.ts).
 * Runs in Node (the tests use `// @vitest-environment node`).
 */

export const BROWSER_ENV_OVERRIDE = 'M2M_E2E_BROWSER'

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
export function find_browser_executable (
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

export const E2E_BROWSER = find_browser_executable()
// CI must never silently skip the browser E2E run; local machines without a browser skip it visibly.
export const BROWSER_REQUIRED = process.env.CI !== undefined && process.env.CI !== '' && process.env.CI !== 'false'

/** Headless Chrome has no GPU in CI; SwiftShader gives three.js a working WebGL context. */
export const WEBGL_LAUNCH_ARGS = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl']
