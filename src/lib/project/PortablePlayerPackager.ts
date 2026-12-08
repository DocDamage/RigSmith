import JSZip from 'jszip'
import {
  MOTION_PROJECT_SCHEMA_VERSION,
  MOTION_RUNTIME_VERSION,
  type MotionProject,
  type ReplayInputFrame,
  migrate_motion_project,
  validate_motion_project_schema
} from './ProjectSchema.ts'

export interface PortableRuntimeConfig {
  schemaVersion: number
  runtimeVersion: string
  projectId: string
  projectName: string
  entryScenarioId: string | null
  fixedTickHz: 60
  requiresStaticServer: true
  recommendedLaunchCommands: string[]
}

export interface PortablePackageContents {
  config: PortableRuntimeConfig
  project: MotionProject
  recordedInputs: ReplayInputFrame[]
  assets: Map<string, Uint8Array>
  playerRuntimeScript: string
  indexHtml: string
}

/**
 * Exports and validates a standalone playable web package (`.zip`) containing the
 * compiled Three.js + MotionRuntime browser bundle (`player-runtime.js`),
 * versioned project definition, character/weapon/animation GLB assets, replay inputs,
 * and launcher HTML that executes the full grounding, secondary-motion, melee-trace,
 * and combat runtime without the RigSmith editor or any commercial game engine.
 */
export class PortablePlayerPackager {
  public static async export_package (
    project: MotionProject,
    options?: {
      entryScenarioId?: string | null
      recordedInputs?: ReplayInputFrame[]
      assetBlobs?: Map<string, Uint8Array>
      playerRuntimeScriptOverride?: string
    }
  ): Promise<Uint8Array> {
    const validation = validate_motion_project_schema(project)
    if (!validation.valid) {
      throw new Error(`Cannot package invalid project: ${validation.errors.join(' ')}`)
    }

    const entryScenarioId = options?.entryScenarioId ?? project.scenarios[0]?.scenarioId ?? null
    const recordedInputs = options?.recordedInputs ?? []
    const config: PortableRuntimeConfig = {
      schemaVersion: MOTION_PROJECT_SCHEMA_VERSION,
      runtimeVersion: MOTION_RUNTIME_VERSION,
      projectId: project.projectId,
      projectName: project.name,
      entryScenarioId,
      fixedTickHz: 60,
      requiresStaticServer: true,
      recommendedLaunchCommands: [
        'python launch-player.py',
        'npx serve .',
        'python -m http.server 8080'
      ]
    }

    const runtimeScript = options?.playerRuntimeScriptOverride ?? (await import('../../player/player-runtime.bundle.js?raw')).default

    const zip = new JSZip()
    zip.file('runtime-config.json', JSON.stringify(config, null, 2))
    zip.file('project.m2m.json', JSON.stringify(project, null, 2))
    zip.file('replay-inputs.json', JSON.stringify(recordedInputs, null, 2))
    zip.file('index.html', this.build_player_html(config))
    zip.file('player-runtime.js', runtimeScript)
    zip.file('README-PLAYER.txt', this.build_readme(config))
    zip.file('launch-player.py', `from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
import webbrowser

handler = partial(SimpleHTTPRequestHandler, directory=Path(__file__).resolve().parent)
with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"Open {url} if the browser does not launch. Press Ctrl+C to stop.", flush=True)
    threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
`)

    if (options?.assetBlobs !== undefined) {
      for (const [assetPath, bytes] of options.assetBlobs.entries()) {
        const clean = assetPath.replace(/^\/+/, '')
        zip.file(`assets/${clean}`, bytes)
      }
    }

    return await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
  }

  public static async load_package (packageBytes: Uint8Array | ArrayBuffer): Promise<PortablePackageContents> {
    const zip = await JSZip.loadAsync(packageBytes)
    const configFile = zip.file('runtime-config.json')
    const projectFile = zip.file('project.m2m.json')
    const runtimeFile = zip.file('player-runtime.js')
    const htmlFile = zip.file('index.html')
    if (configFile === null || projectFile === null || runtimeFile === null || htmlFile === null) {
      throw new Error('Invalid portable player package: missing required runtime/project files.')
    }

    const config = JSON.parse(await configFile.async('string')) as PortableRuntimeConfig
    if (config.schemaVersion > MOTION_PROJECT_SCHEMA_VERSION) {
      throw new Error(
        `Unsupported package schemaVersion ${config.schemaVersion} (runtime supports <= ${MOTION_PROJECT_SCHEMA_VERSION}).`
      )
    }

    const project = migrate_motion_project(JSON.parse(await projectFile.async('string')))
    const replayFile = zip.file('replay-inputs.json')
    const recordedInputs = replayFile !== null
      ? JSON.parse(await replayFile.async('string')) as ReplayInputFrame[]
      : []

    const assets = new Map<string, Uint8Array>()
    for (const entryPath of Object.keys(zip.files)) {
      if (entryPath.startsWith('assets/') && !zip.files[entryPath].dir) {
        assets.set(entryPath.slice('assets/'.length), await zip.files[entryPath].async('uint8array'))
      }
    }

    return {
      config,
      project,
      recordedInputs,
      assets,
      playerRuntimeScript: await runtimeFile.async('string'),
      indexHtml: await htmlFile.async('string')
    }
  }

  private static build_readme (config: PortableRuntimeConfig): string {
    return [
      `RigSmith Standalone Playable Package: ${config.projectName}`,
      `Schema Version: ${config.schemaVersion} | Runtime Version: ${config.runtimeVersion}`,
      '',
      'IMPORTANT: Serve this directory over HTTP (do not double-click index.html via file://),',
      'so browsers allow fetch() and ES module/GLB asset loading.',
      '',
      'Extract the ZIP. Run launch-player.py with Python 3 to open the demo in your browser.',
      'Quick launch commands:',
      ...config.recommendedLaunchCommands.map((cmd) => `  - ${cmd}`),
      '',
      'Controls (when scenario loaded):',
      '  WASD / Arrows : Move character',
      '  J / Space     : Primary attack / combo',
      '  K             : Block / timed parry',
      '  R             : Reset scenario'
    ].join('\n')
  }

  private static build_player_html (config: PortableRuntimeConfig): string {
    const safeTitle = config.projectName.replace(/[<>&"]/g, '')
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle} — RigSmith Standalone Player</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #12141a; color: #eef2ff; display: grid; grid-template-columns: 1fr 340px; height: 100vh; }
    #stage { position: relative; width: 100%; height: 100%; overflow: hidden; background: radial-gradient(circle at top, #1f2533, #0e1015); }
    #hud { padding: 16px; border-left: 1px solid #2b3245; background: #161922; overflow-y: auto; font-size: 13px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #26314a; font-size: 11px; margin-right: 6px; }
    button { background: #3b82f6; color: white; border: none; border-radius: 6px; padding: 7px 11px; cursor: pointer; margin: 4px 4px 4px 0; font-size: 12px; }
    pre { background: #0d1017; padding: 10px; border-radius: 6px; overflow-x: auto; font-size: 11px; }
  </style>
</head>
<body>
  <main id="stage"></main>
  <aside id="hud">
    <h2>${safeTitle}</h2>
    <div>
      <span class="badge">Schema v${config.schemaVersion}</span>
      <span class="badge">Runtime ${config.runtimeVersion}</span>
    </div>
    <p id="status">Loading standalone 3D runtime...</p>
    <div>
      <button id="btn-step">Step Tick (60 Hz)</button>
      <button id="btn-play">Play / Pause</button>
      <button id="btn-attack">Attack / Combo (J)</button>
      <button id="btn-parry">Parry (K)</button>
      <button id="btn-replay">Replay</button>
      <button id="btn-reset">Reset (R)</button>
    </div>
    <pre id="telemetry"></pre>
  </aside>
  <script type="module" src="./player-runtime.js"></script>
</body>
</html>`
  }
}
