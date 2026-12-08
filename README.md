<img src="docs/rigsmith-wordmark.webp" alt="RigSmith" width="560" />

# RigSmith

RigSmith is a browser-based studio for rigging 3D characters, editing and retargeting animation, and testing motion and combat. Import a character or start with a built-in humanoid or creature, then export animated GLB or FBX files or a playable web package.

## Feature tour

### Characters and Animation Studio

Browse built-in characters and creature rigs, or bring a character you rigged yourself. Search and preview clips, adjust playback, attach props to either hand, and animate or export the character. Pro mode adds batch export, bone-naming options, and animation extraction from imported humanoid and creature rigs.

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

Import a GLB or FBX model. For glTF or COLLADA models with external assets, upload a ZIP containing the model, buffers, and textures. Orient the mesh, choose a skeleton, and place the joints. Pro mode exposes direct bone editing and an optional weight-painting step, where you can inspect and adjust deformation before export.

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

Open **Motion & Combat** in Studio to use these workspaces.

| Workspace | What you can do |
| --- | --- |
| Rig & AI | Inspect rig anatomy and capabilities, edit bones, and set up tails, wings, or secondary motion. |
| Anim Editor | Layer and bake clip edits, preview the timeline, and build a motion-matching database. |
| Locomotion | Detect foot contacts, preview grounding and leg IK, calibrate gaits, and bake motion. |
| Combat Graph | Connect combo actions and fit colliders for combat and equipped props. |
| Studio & Test | Launch a test arena, inspect diagnostics, and record or replay inputs. |
| Export & Auto | Validate assets, run batch automation, save RigSmith projects, and export playable web packages. |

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

Export a playable web package from the Workbench and serve the extracted folder with a static web server to play the exported scenario in a browser.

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
