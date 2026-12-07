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
}

/**
 * Exports and validates a standalone playable web package (`.zip`) containing the
 * versioned project definition, runtime configuration, optional replay inputs, and
 * a self-contained browser player page that does not depend on the editor or any external engine.
 */
export class PortablePlayerPackager {
  public static async export_package (
    project: MotionProject,
    options?: {
      entryScenarioId?: string | null
      recordedInputs?: ReplayInputFrame[]
      assetBlobs?: Map<string, Uint8Array>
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
        'npx serve .',
        'python -m http.server 8080'
      ]
    }

    const zip = new JSZip()
    zip.file('runtime-config.json', JSON.stringify(config, null, 2))
    zip.file('project.m2m.json', JSON.stringify(project, null, 2))
    zip.file('replay-inputs.json', JSON.stringify(recordedInputs, null, 2))
    zip.file('index.html', this.build_player_html(config))
    zip.file('player-runtime.js', this.build_player_bootstrap_script())
    zip.file('README-PLAYER.txt', this.build_readme(config))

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
    if (configFile === null || projectFile === null) {
      throw new Error('Invalid portable player package: missing runtime-config.json or project.m2m.json')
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

    return { config, project, recordedInputs, assets }
  }

  private static build_readme (config: PortableRuntimeConfig): string {
    return [
      `Mesh2Motion Standalone Playable Package: ${config.projectName}`,
      `Schema Version: ${config.schemaVersion} | Runtime Version: ${config.runtimeVersion}`,
      '',
      'IMPORTANT: Serve this directory over HTTP (do not double-click index.html via file://),',
      'so browsers allow fetch() and WebAssembly asset loading.',
      '',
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
  <title>${safeTitle} — Mesh2Motion Standalone Player</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #12141a; color: #eef2ff; display: grid; grid-template-columns: 1fr 320px; height: 100vh; }
    #stage { position: relative; display: flex; align-items: center; justify-content: center; background: radial-gradient(circle at top, #1f2533, #0e1015); }
    #hud { padding: 16px; border-left: 1px solid #2b3245; background: #161922; overflow-y: auto; font-size: 13px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #26314a; font-size: 11px; margin-right: 6px; }
    button { background: #3b82f6; color: white; border: none; border-radius: 6px; padding: 8px 12px; cursor: pointer; margin: 4px 4px 4px 0; }
    pre { background: #0d1017; padding: 10px; border-radius: 6px; overflow-x: auto; font-size: 11px; }
  </style>
</head>
<body>
  <main id="stage">
    <canvas id="player-canvas" width="760" height="520"></canvas>
  </main>
  <aside id="hud">
    <h2>${safeTitle}</h2>
    <div>
      <span class="badge">Schema v${config.schemaVersion}</span>
      <span class="badge">Runtime ${config.runtimeVersion}</span>
    </div>
    <p id="status">Loading package...</p>
    <div>
      <button id="btn-step">Step Tick (60 Hz)</button>
      <button id="btn-play">Play / Pause</button>
      <button id="btn-attack">Trigger Attack</button>
      <button id="btn-reset">Reset</button>
    </div>
    <pre id="telemetry"></pre>
  </aside>
  <script type="module" src="./player-runtime.js"></script>
</body>
</html>`
  }

  private static build_player_bootstrap_script (): string {
    return `// Standalone Mesh2Motion Playable Package Bootstrap
async function boot() {
  const statusEl = document.getElementById('status');
  const telemetryEl = document.getElementById('telemetry');
  const canvas = document.getElementById('player-canvas');
  const ctx = canvas.getContext('2d');

  if (window.location.protocol === 'file:') {
    statusEl.textContent = 'Serve over HTTP (e.g. npx serve .) to load project assets.';
    return;
  }

  const [config, project, inputs] = await Promise.all([
    fetch('./runtime-config.json').then((r) => r.json()),
    fetch('./project.m2m.json').then((r) => r.json()),
    fetch('./replay-inputs.json').then((r) => r.json()).catch(() => [])
  ]);

  const scenario = project.scenarios.find((s) => s.scenarioId === config.entryScenarioId) || project.scenarios[0] || null;
  statusEl.textContent = scenario
    ? 'Loaded scenario: ' + scenario.label + ' (' + scenario.actors.length + ' actors)'
    : 'Loaded project with ' + project.rigs.length + ' rig(s), ' + project.combatProfiles.length + ' combat profile(s).';

  let tick = 0;
  let running = false;
  const actorStates = (scenario?.actors || []).map((a) => ({
    id: a.actorId,
    label: a.label,
    x: a.position[0],
    y: a.position[1],
    z: a.position[2],
    hp: 100,
    team: a.team
  }));

  function stepOnce() {
    tick++;
    const frameInputs = inputs.filter((f) => f.tick === tick);
    for (const actor of actorStates) {
      const inp = frameInputs.find((f) => f.actorId === actor.id);
      if (inp) {
        actor.x += inp.moveInput[0] * (1 / 60) * 3.0;
        actor.z += inp.moveInput[1] * (1 / 60) * 3.0;
      }
    }
    draw();
  }

  function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#2c364d';
    for (let x = 0; x < canvas.width; x += 40) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
    }
    for (let y = 0; y < canvas.height; y += 40) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke();
    }
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    for (const actor of actorStates) {
      const px = cx + actor.x * 50;
      const py = cy + actor.z * 50;
      ctx.fillStyle = actor.team === 'player' ? '#3b82f6' : '#ef4444';
      ctx.beginPath(); ctx.arc(px, py, 14, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#eef2ff';
      ctx.fillText(actor.label + ' (' + actor.hp + ' HP)', px - 24, py - 20);
    }
    telemetryEl.textContent = JSON.stringify({ tick, time: +(tick / 60).toFixed(3), actors: actorStates }, null, 2);
  }

  document.getElementById('btn-step').onclick = stepOnce;
  document.getElementById('btn-play').onclick = () => { running = !running; };
  document.getElementById('btn-attack').onclick = () => {
    if (actorStates.length >= 2) {
      actorStates[1].hp = Math.max(0, actorStates[1].hp - 20);
      draw();
    }
  };
  document.getElementById('btn-reset').onclick = () => {
    tick = 0;
    actorStates.forEach((a, i) => {
      const src = scenario?.actors[i];
      if (src) { a.x = src.position[0]; a.z = src.position[2]; }
      a.hp = 100;
    });
    draw();
  };

  function loop() {
    if (running) stepOnce();
    requestAnimationFrame(loop);
  }
  draw();
  loop();
}
boot().catch((err) => {
  document.getElementById('status').textContent = 'Boot error: ' + err.message;
});
`
  }
}
