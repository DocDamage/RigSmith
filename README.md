<img src="docs/rigsmith-wordmark.webp" alt="RigSmith" width="560" />

# RigSmith

RigSmith is a browser-based studio for rigging 3D characters, editing and retargeting animation, and testing motion and combat. Import a character or start with a built-in humanoid or creature, then export animated GLB or FBX files or a playable web package.

Open **Quick Start** to choose a task, try a bundled example, or continue a project. **Basic** shows guided controls. **Pro** reveals precision controls while keeping the project, selection, and active Workbench jobs in place.

## Feature tour

### Characters and Animation Studio

Browse built-in characters and creature rigs, or bring a character you rigged yourself. Search and preview clips, adjust playback, attach props to either hand, and animate or export the character. Pro mode adds batch export, bone-naming options, and animation extraction from imported humanoid and creature rigs.

Choose **Import Animation Folder** in Animation Studio to scan a folder and its subfolders for FBX, GLB, glTF, and ZIP files. RigSmith saves usable clips to the active rig's library and groups them by source pack, subfolder, or shared action names. Use **All packs** to browse a specific group. For glTF, keep its companion files in the same folder tree.

RigSmith fits imported humanoid motion to the active character's bind pose and limb proportions. It uses the source clip's foot clearance to ground floor contacts while preserving the original vertical travel. Saved imports retain the original skeleton and keyframes so RigSmith can refit them when you change characters. If an older saved clip has only its baked motion, import its source once to enable refitting.

To import raw Unreal animation assets, open RigSmith locally with `npm run dev -- --host 127.0.0.1`. Select a folder containing the `.uasset` animation sequences and their source skeletons, along with any companion package files. RigSmith converts them on your computer using a standalone decoder, with no Unreal Engine installation. The first conversion may need the .NET SDK and network access to build the decoder. The hosted app supports the standard animation formats listed above.

![Character library with creature rig filters and a 3D preview](docs/screenshots/character-library.webp)

![Animation Studio playing a selected clip with playback controls and export options](docs/screenshots/animation-studio.webp)

<table>
  <tr><th>Hand props</th><th>Animation extraction</th></tr>
  <tr>
    <td><img src="docs/screenshots/prop-attachments.webp" alt="Studio with the hand prop controls open" /></td>
    <td><img src="docs/screenshots/animation-extractor.webp" alt="Animation Extractor showing clips from an imported rig" /></td>
  </tr>
</table>

### Auto-Rigger and weight painting

Import a GLB or FBX model. Upload a ZIP for OBJ, FBX, glTF, or Collada models with external assets. Include the model, textures, and any referenced material or buffer files. Use **Prepare Character** to align an upright humanoid and suggest joints. Check the joints, bind the mesh, and try the reference motions before opening Studio. Creature templates use the 3D joint editor. Pro exposes template and scale settings, direct bone editing, weight painting, and multi-clip export.

<table>
  <tr><th>Orient the model</th><th>Place joint markers</th></tr>
  <tr>
    <td><img src="docs/screenshots/auto-rigger-orient.webp" alt="Imported model in the Auto-Rigger orientation step" /></td>
    <td><img src="docs/screenshots/auto-rigger-markers.webp" alt="Auto-Rigger displaying draggable joint markers over the model" /></td>
  </tr>
  <tr><th>Edit bones in 3D</th><th>Paint skin weights</th></tr>
  <tr>
    <td><img src="docs/screenshots/auto-rigger-bones.webp" alt="Pro skeleton editor displaying the bones inside the model" /></td>
    <td><img src="docs/screenshots/weight-painting.webp" alt="Weight painter showing bone influences and brush controls" /></td>
  </tr>
</table>

Choose **Resume** when you return to the Auto-Rigger to recover a draft saved in your browser. Use `Ctrl`/`Cmd` + `Z` to undo and `Ctrl`/`Cmd` + `Shift` + `Z` to redo in the active editor.

<img src="docs/screenshots/rig-draft-restore.webp" alt="Auto-Rigger offering to resume or discard an unfinished rig" width="340" />

### Retarget and Remix

**Retarget** maps RigSmith clips onto an existing skeleton. Auto-map the bones or edit the mapping manually, then preview and download the result. **Remix** combines the upper-body motion of one clip with the lower-body motion of another and exports a new clip.

![Retarget showing source and target bone mappings beside an imported rig](docs/screenshots/retarget.webp)

![Remix with different animations assigned to the upper and lower body slots](docs/screenshots/remix.webp)

### Motion & Combat Workbench

Open **Motion & Combat** in Studio to use these workspaces. Use the arrow keys to move between tabs and `Ctrl`/`Cmd` + `K` to find an action while the Workbench is open.

| Workspace | What you can do |
| --- | --- |
| Rig & Creatures | Review anatomy and set up tails and wings. Drag tail handles in the viewport. Pro adds bone-chain editing, numeric tail direction, and manual wing roots. |
| Animation | Layer, compare repair previews, and bake clips. Pro adds limb targets and pose guides, key simplification, and motion-matching analysis. |
| Foot Placement | Find and review foot plants, preview grounding, calibrate gaits, and bake motion. Pro adds direct editing of plant intervals. |
| Combat | Attach a prop, adjust the grip and tip in the viewport, and set an attack window. Pro reveals numeric anchors and graph compilation. |
| Studio & Test | Launch a test arena, inspect diagnostics, and record or replay inputs. |
| Save & Export | Check assets, preview named batch recipes, and export by destination. Pro adds recipe stages, contact thresholds, clip scope, and direct format choice. |

Workbench checkpoints save in the current browser and appear in **Quick Start**. Use **Save Project ZIP** for a portable copy. If a ZIP and a browser checkpoint share a project, RigSmith asks which version to open.

In Studio, Pro also exposes animation selection for batch download, mirroring, the prop dock, naming, and FBX presets. Retarget and Remix remain available in both modes. Essential rig mapping and export checks are visible regardless of mode. The Actions dialog includes shortcut and panel layout settings.

<table>
  <tr><th>Rig &amp; AI</th><th>Animation Editor</th></tr>
  <tr>
    <td><img src="docs/screenshots/workbench-rig.webp" alt="Workbench rig analysis and secondary motion tools" /></td>
    <td><img src="docs/screenshots/workbench-animation-editor.webp" alt="Workbench animation editor with a layered clip and timeline" /></td>
  </tr>
  <tr><th>Locomotion</th><th>Combat Graph</th></tr>
  <tr>
    <td><img src="docs/screenshots/workbench-locomotion.webp" alt="Workbench foot contacts, grounding, and gait calibration" /></td>
    <td><img src="docs/screenshots/workbench-combat.webp" alt="Workbench combat graph with connected combo actions" /></td>
  </tr>
  <tr><th>Studio &amp; Test</th><th>Export &amp; Automation</th></tr>
  <tr>
    <td><img src="docs/screenshots/workbench-playtest.webp" alt="Workbench test arena with player and target diagnostics" /></td>
    <td><img src="docs/screenshots/workbench-export.webp" alt="Workbench export validation and automation options" /></td>
  </tr>
</table>

### Standalone Player

Choose **Playable browser demo** in the Workbench and select **Test Export Here** to run the verified package inside RigSmith. After downloading, extract the ZIP and run `python launch-player.py` with Python 3. The package also includes static-server instructions in `README-PLAYER.txt`.

![An exported RigSmith scenario open in the standalone browser player](docs/screenshots/standalone-player.webp)

## Run locally

Use the Node.js version in [`.nvmrc`](.nvmrc).

```sh
npm ci
npm run dev
```

Open `http://localhost:5173`. To build the production site into `dist/`, run `npm run build`. With Docker Compose, run `docker compose up -d` and open `http://localhost:3000`.

## Development references

- [Testing and CI](TESTING.md)
- [Rig and animation asset API](API.md)
- [Universal Motion and Combat design](docs/Mesh2Motion_Universal_Motion_and_Combat_Design_UPDATED.md)
- [Animation preview generator](src/preview-generator/README.md)

## Credits and licenses

RigSmith builds on [Mesh2Motion](https://mesh2motion.org/). Blender source files and upstream art contributions live in the [Mesh2Motion assets repository](https://github.com/Mesh2Motion/mesh2motion-assets). The application code is [MIT-licensed](LICENSE-MIT.MD), and the model, rig, and animation assets are [CC0](LICENSE-CC0.MD).

Connect with the upstream community on [Discord](https://discord.gg/UChE936q7y) or [support the Mesh2Motion project](https://support.mesh2motion.org/).
