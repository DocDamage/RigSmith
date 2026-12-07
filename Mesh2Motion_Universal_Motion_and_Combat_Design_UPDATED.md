# Mesh2Motion: Universal Motion and Combat Tool

## Standalone architecture and implementation blueprint

**Prepared for:** Doc  
**Date:** December 7, 2026  
**Repository:** [DocDamage/mesh2motion-app](https://github.com/DocDamage/mesh2motion-app)  
**Verified main commit:** `342da14956893dab0d2a4687588c2ce09f423e01`  
**Status:** Proposed design. No application code, dependencies, or repository files were changed. No runtime validation has been performed.

## 1. Product decision

Build a standalone character, animation, and combat authoring tool on the existing Mesh2Motion application. The application itself must execute foot planting, tail dynamics, melee detection, attack transitions, damage, blocking, and reactions. A user must be able to complete the core workflow without installing or running Unreal, Unity, Godot, or any marketplace plugin.

This document extends the earlier Tail Rigging and Secondary Motion blueprint. Its standalone runtime requirement supersedes any interpretation that combat can only be configured here and tested inside Unreal. The earlier rig identity, skinning, topology history, source-pose isolation, and baking requirements remain applicable.

The product should support this complete workflow:

1. Import a character and animation clips.
2. Create or reuse a rig, including a tail where the mesh already contains tail geometry.
3. Map support limbs, attachment points, and secondary chains.
4. Detect and edit foot/paw contact intervals.
5. Run actual grounding, leg IK, and tail dynamics in the viewport.
6. Attach weapons or define attacks using fists, feet, jaws, horns, or tails.
7. Configure hit volumes, attack timing, combos, defense, and reactions.
8. Play the character against test targets using the application's own runtime.
9. Save an editable project, bake visual motion, or export a playable runtime package.

The first complete product is a focused motion and combat workbench. Full game worlds, quest systems, online networking, and large production AI systems are separate extensions. They are not prerequisites for functional local combat.

## 2. Which requested capabilities make sense?

| Reference | Value inside this application | Recommended implementation |
| --- | --- | --- |
| KawaiiPhysics | Secondary motion for tails and later accessory chains | A credited, versioned TypeScript adaptation with actual browser simulation and baking |
| Foot Contact Curves | Detecting when feet should support the character | Editable contact tracks plus an app-owned grounding and IK solver |
| Melee Trace | Configuring where and when an animated weapon or limb can hit | Anchor/shape authoring plus actual local swept-collision and hit resolution |
| Hyper Combat Framework | Organizing actions, equipment, combos, defense, and reactions | An independent combat definition format and executable local combat runtime |

The source products inform feature requirements. Their engine-specific objects should not become the application's canonical data types.

For secondary motion, retain the earlier design's pinned KawaiiPhysics reference, credited adaptation, and independent browser solver version. [U11]

The Foot Contact Curves listing describes generation of per-foot contact gates; the matching public README describes minimum-height and vertical-speed classification. Melee Trace exposes socket-based traces, shapes, and activation through animation events. Hyper's documentation describes a broader runtime connecting animation, equipment, damage, and replication. These are materially different scopes. [U1–U4]

Public FootContactCurves and MeleeTrace repositories carry MIT licenses. Keep copyright and license notices with any adapted code. Implement the application's own combat model; this plan does not depend on copying or distributing Hyper's product assets. [U2, U3]

## 3. Meaning of universal

Universal means:

- The authoring application and local runtime work independently of a commercial game engine.
- Rig capabilities are described through mappings and profiles, rather than one mandatory bone-naming scheme.
- Characters can have a variable number of support limbs, attachments, hurtboxes, and secondary chains.
- Data has an owned, versioned format with declared units and coordinate conventions.
- Standard rigged assets and baked motion can be exported.
- Interactive behavior can run in the supplied JavaScript runtime, with optional adapters for other engines later.

It does not promise that every arbitrary skeleton receives a correct gait automatically. A two-segment human leg, a digitigrade animal leg, and a tentacle require different solving rules. The app should show which capabilities a mapped rig supports and which additional mappings or solvers it needs.

A plain FBX or GLB also cannot carry a complete portable executable combat system. Baked visual results and interactive behavior are distinct outputs; both can be produced without Unreal. [U10]

## 4. Architecture: one runtime used everywhere

Retain the current TypeScript, Three.js, Vite, import/retarget tools, weight painting, and export paths. The inspected dependencies already provide the application's rendering and animation foundation. Extend the project incrementally. [U5]

| Layer | Responsibility | Examples |
| --- | --- | --- |
| Project definitions | Durable, portable authoring data | Rig profiles, contacts, attachments, attacks, colliders, scenes |
| Shared runtime | Evaluate and execute the definitions | Pose sampling, locomotion, IK, dynamics, action state, collision, damage |
| Editor | Change definitions and inspect results | Panels, timeline tracks, selection, gizmos, diagnostics |
| Playtest | Run the same runtime interactively | Controls, moving targets, combat outcomes, replay |
| Baker/exporter | Record or package that same runtime | Bone clips, behavior package, standalone player, later engine adapters |

Do not implement one approximation for the editor and another combat system for playtest. The same definition loaded into the same runtime should govern both.

### Suggested technical components

- **Three.js:** rendering, imported scene representation, and animation sampling through a narrow pose adapter.
- **App-owned animation/IK services:** contact state, stable limb constraints, pelvis coordination, and chain simulation.
- **Rapier 3D:** proposed world-collision, ground-query, sensor, and character-movement backend.
- **TypeScript combat runtime:** action transitions, input buffers, attack windows, hit policies, health, defense, and reactions.
- **Versioned JSON and asset bundle:** editable and executable project data.

Rapier has JavaScript/WebAssembly distribution and ray/shape queries, making it a practical browser backend. It supplies collision primitives, not a completed foot solver or combat framework. Its standard shape cast follows a straight path, and its built-in character controller does not solve rotational movement. Validate those limitations in the adapter rather than assuming a rotating weapon is covered by one query. [U6–U8]

Package runtime dependencies with the application/player. Once its code and project assets are available locally, evaluation should not require a paid API, cloud inference, or an engine process. Optional desktop packaging can follow the working web runtime; it does not require a second implementation.

## 5. Rig profiles, identity, and tail support

Use stable IDs for rigs, bones, skins, clips, anchors, chains, actions, and collision groups. Persist references by ID and export a final-name map for conventional animation bindings. Runtime Three.js UUIDs, raw joint indices, and display names are not interchangeable identities.

Joint indices belong to each skin/skeleton binding. If two meshes share bone objects but have differently ordered joint arrays, remap each binding independently. Preserve bind transforms and existing weights when merely enabling behavior.

A `RigCapabilityProfile` should contain:

- Character root and body/pelvis references.
- A list of support limbs, each with its chain, bend direction, limits, and contact markers.
- Secondary-motion chain definitions.
- Equipment and anatomical attachment anchors.
- Hurtbox definitions.
- Available animation/action mappings and validation status.

### Preserve the earlier tail design

Create a new tail along an editable curve only when tail geometry exists. Use region-limited weighting and preview manual bends before dynamics. Generated rigs can use deforming bones named `tail_01`, `tail_02`, and so on, plus a distinct unweighted terminal `tail_tip`.

Imported endpoint roles take precedence over names. A weighted leaf named `tip` remains a deforming bone. Use either a separate real terminal or a saved virtual endpoint offset beyond the final deforming bone; do not add both accidentally.

Tail creation, deletion, resampling, and reparenting must be complete undoable transactions covering hierarchy, rest transforms, weights, per-binding indices, and affected metadata. Refresh helpers, animation bindings, IK mappings, collider attachments, and simulation registrations after commit or restore.

Start with one authored linear tail and validated support-limb profiles. Store chain lists from the beginning so later multi-tail and wing-tip support does not require a format rewrite. Main wing flaps remain deliberate animation; tip dynamics can be added after that motion.

## 6. Contacts and grounding

### Contact authoring

Add a **Contacts** panel beside the animation preview. The workflow is:

1. Identify the support limb and its sole, heel, and toe markers where applicable.
2. Select root-motion, in-place locomotion, or stationary-action interpretation.
3. Establish scale, ground/reference height, and the intended travel path or speed.
4. Detect proposed support intervals.
5. Display them as editable timeline ranges with uncertain sections highlighted.
6. Enable grounding and inspect the corrected pose.
7. Save the editable contacts and optionally bake the correction.

Use a generic list of limb IDs, with optional export aliases such as `contact_l` and `contact_r`. Do not restrict the internal model to exactly two feet.

### Detection rules

The public FootContactCurves algorithm is a useful starting reference. Improve it for this application by separating the contact estimate from actual ground support:

- Evaluate the retargeted base pose before IK, so solved feet do not feed back into detection.
- Use sole/heel/toe positions rather than assuming an ankle pivot lies on the ground.
- Use declared units for height and speed thresholds.
- Use different contact-entry and release thresholds, minimum duration, and manual corrections to reduce flicker.
- Treat a clip's minimum foot height as a candidate reference, not universal evidence of ground.
- Require an explicit airborne/jump interpretation when appropriate.
- Inspect loop boundaries without interpreting a reset root position as physical motion.

The limitations of a minimum-height/vertical-speed detector are straightforward: a low horizontal glide can satisfy those conditions, and a jump-only clip still has a lowest foot position. Automatic intervals must remain editable estimates. [U1, U2]

### Root motion and in-place clips

For a root-motion clip, include its root trajectory when measuring motion and solving support. Extract/apply root displacement once, then use the resolved character trajectory.

For an in-place walk, stance feet intentionally move backward relative to the stationary root. Introduce a virtual travel trajectory using a user-set or estimated speed. Solve the moving character against ground in that frame; transform the result back if exporting an in-place animation. A treadmill view can keep the character centered for inspection.

Do not lock a backward-moving stance foot to the static viewport floor while keeping the body stationary. That would change the intended gait into a distortion.

### Actual browser grounding

Grounding must visibly alter the pose, not just display colored contact bars:

1. Probe the selected support surface near the sole/heel/toe locations.
2. Accept support only within reach and surface-angle limits.
3. On contact entry, capture a support anchor.
4. Keep the anchor stable during stance; on a moving support, store it in that support's local frame.
5. Adjust pelvis/body height within bounded limits so the selected limbs can reach.
6. Solve leg joints using stable bend/pole directions and preserve segment lengths.
7. Blend foot orientation toward the surface while retaining allowed toe roll/pivot.
8. Release or fade on lift-off, support loss, excessive reach, teleport, or action policy.

Begin with an analytic two-segment leg solver, a plane or static test ground, and bounded pelvis adjustment. Three.js also offers CCD IK as a building block for evaluating other chains; that add-on alone does not implement ground detection, anchor state, or pelvis coordination. [U9]

A locomotion capsule and grounded feet have different jobs. Resolve character movement against the environment before foot IK. When movement speed disagrees with the clip's stride, adjust playback/stride within allowed limits or report the mismatch. Pulling feet indefinitely with IK does not solve an incompatible gait.

## 7. Melee authoring and actual local hits

### Authoring controls

Add an **Attachments and Traces** section with:

- A named attachment parent and local transform.
- Weapon grip alignment and optional offhand target.
- Trace endpoints or a chain of sample anchors.
- Shape dimensions, orientation offset, and coverage visualization.
- Active ranges on the attack timeline.
- Hurtboxes for targets and optional defensive volumes.
- Team/owner filters and a hit-repeat policy.

A trace can belong to a sword, hammer, fist, foot, jaw, horn, or tail. Anchors can reference a separate rigid weapon node or an anatomical bone. Each reference records its space and units.

Start with swept spheres distributed along a weapon segment. They give useful coverage with a clear diagnostic display. Add oriented capsules/boxes after validating angular-motion handling. The Melee Trace listing's wider shape set is a useful destination, not a reason to ship incorrect box sweeps first. [U3]

### Trace execution

The app's runtime must perform actual collision and state updates:

1. Determine the portion of the simulation interval during which a strike is active.
2. Evaluate attachment and target-hurtbox motion over that same interval.
3. Generate sufficient spatial samples along the striking region.
4. Subdivide time for fast movement or rotation, using intermediate poses or a conservative motion bound.
5. Query collisions and collect candidates.
6. Apply owner, team, invulnerability, block/parry, and environmental-occlusion rules.
7. Deduplicate according to the attack instance and hit group.
8. Apply the result to health, hitstun, interruption state, and response events.

Spatial density along a blade and temporal sampling of its swing are separate controls. A straight sweep from a sword's old tip to its new tip does not cover its full curved arc. Testing against only a target's final position can also miss two moving objects crossing between samples. Rapier's ordinary straight-line shape queries are building blocks for this layer. [U7]

Intermediate collision samples must follow the resolved authoritative trajectory: actual root movement after obstacle resolution, active contact/IK state, and any gameplay-authoritative tail output. Resampling only the raw animation would omit those corrections. Derive these queries from immutable pose/state snapshots and validated interpolation or conservative bounds; never advance a stateful contact or tail solver a second time merely to query a strike. If accuracy cannot be met within the sample budget, report it or use an explicit conservative fallback.

Default to one damaging hit per victim per strike group. Explicitly support repeated hits through separate windows or a configured rearm interval. Multiple blade samples touching the same target must not multiply damage accidentally.

Reset previous trace history after a teleport, seek, rig edit, or attachment change. A discontinuity must never generate a sweeping attack across the scene.

### One hit resolver

Each action selects one trace provider and one combat resolver. The resolver owns damage application. The referenced Hyper framework already documents a melee-damage path, so combining independent implementations without ownership would risk duplicate outcomes. In this standalone design, the app owns that path. [U4]

## 8. Combat authoring and playtest

Build an independent combat system with the useful Hyper-style capabilities, expressed in application-owned definitions.

| Capability | Initial useful behavior |
| --- | --- |
| Actions | Animation reference, startup, active ranges, recovery, movement and interruption rules |
| Equipment | Main-hand/offhand or anatomical attachments, grip offsets, action sets |
| Combos | Input buffering, transition windows, permitted next actions, optional branching conditions |
| Defense | Directional blocking, timed parry, optional invulnerability intervals |
| Hit response | Health, hitstun, interruption priority, reaction clip, optional knockback policy |
| Test control | Player control, stationary/moving targets, scripted attacks/defense, reset/replay |

Add optional stamina and costs as data-driven preview rules; do not require a full inventory/economy system to test a sword combo.

The core attack state machine must execute. A combo should consume a buffered input only during its allowed transition, change the playing action, close the previous strike's active state, and initialize the next action. Hitstun or a permitted cancel must interrupt reliably. A stopped animation cannot leave an active hit volume behind.

Define damage ordering and ties explicitly. Capture candidate contacts before mutating actors, order by time-of-impact and stable identifiers, then revalidate each candidate against authoritative state as outcomes are committed. An earlier parry, death, or interruption must suppress later candidates from the canceled action in the same tick. Define simultaneous-contact trade rules separately; actor iteration order must not determine who wins.

The first combat laboratory needs functional targets with actual hurtboxes and health. Include scripted moving and blocking targets; a stationary capsule alone cannot expose timing, movement, and defense problems. Functional diagnostic geometry is appropriate for the test ground, ramps, steps, and collision overlays. Use supplied character/weapon/animation assets for visual validation.

Ranged attacks, projectile simulation, charged abilities, more equipment types, and richer opponents can extend the same action system later. Full multiplayer, production AI navigation, a world editor, quests, and inventory UI are separate product milestones.

## 9. Simulation order and authority

Use one app-owned scheduler. The runtime, not individual panels or plugin-like modules, advances the world.

### Proposed fixed-tick order

1. Consume recorded/live inputs and evaluate allowed action transitions.
2. Sample complete base animation and deliberate tail/limb targets.
3. Derive root/controller movement and resolve it against the world.
4. Build the resulting world pose.
5. Read authored support intent, probe ground, adjust pelvis, and solve leg IK.
6. Solve any secondary chains explicitly designated as gameplay-authoritative.
7. Refresh attachment matrices and hurtboxes for all actors, and synchronize the collision query representation.
8. Sweep active strikes through the relevant interval, resolve candidates, and commit combat outcomes at the documented boundary.
9. Apply visual-only secondary motion and presentation effects to the display pose.
10. Render, record a replay sample, or bake the requested motion.

Do not allow multiple modules to write the same bones without explicit ownership and blend order. Body/pelvis correction must precede dependent tail simulation. Source-pose buffers remain independent of solved output.

### Tail attacks

Decorative tail sway and a damaging tail strike need an explicit relationship:

- Default combat policy: the authored tail action owns the damaging chain. Blend decorative dynamics down before its active window, keeping the visible strike aligned with its hit geometry.
- Optional physical-tail policy: solve that tail in the authoritative fixed-step state, then derive traces from its solved pose. Include its particle history in replay snapshots.

Never derive damaging traces from render-only physics that the combat simulation does not own. This applies equally to hair, wings, equipment straps, and other cosmetic chains.

The local runtime is authoritative for local playtests. Online networking would require a separately designed authority/validation model; it is not necessary to run the requested tool locally.

## 10. Time, editing, and replay

Maintain three explicit clocks:

- Simulation time for world progression.
- Action time for an attack or response, including playback-rate changes and any later hitstop.
- Source-clip time for trimming, looping, retargeted clips, and time remapping.

Author windows in a declared time domain, normally source seconds with stable clip identity. Frame numbers are a UI view of those times. Evaluate intervals crossed, not just the latest sampled time, so short windows do not disappear between ticks. Clip motion to the active portion of the interval.

Three.js documents that `AnimationMixer.setTime()` is affected by its `timeScale`. The pose adapter must control that behavior rather than treating mixer time as an unquestioned gameplay clock. [U9]

Use a fixed initial simulation rate of 60 Hz, with bounded live catch-up. When overloaded, slow or pause the playtest with a diagnostic rather than silently skipping combat intervals. Offline baking and recorded replay must process all required simulation steps. Contact and attack boundary evaluation can sample intermediate poses without changing the fixed integration contract.

### Timeline modes

| Mode | Behavior |
| --- | --- |
| Inspect | Scrub poses, contacts, and trace paths without applying gameplay damage or spawning effects |
| Playtest | Execute inputs, actions, collision, and combat state |
| Replay | Restore initial state or a validated checkpoint and replay recorded inputs/events |
| Bake | Evaluate a frozen project/scenario snapshot and record motion deterministically within measured tolerances |

On edits, invalidate dependent state: contact detection after retarget/rest/scale changes; trace paths after animation or equipment changes; bakes after any affecting input changes. Preserve the user's authored ranges where possible, but flag stale derived data.

Rewind must restore health, action state, planted anchors, chain histories, hit ledgers, and input buffers. Merely rewinding a mixer does not rewind combat.

Looping contacts merge across the seam without double footstep events. Root trajectories are unwrapped across repeated locomotion cycles. Non-grid bake endpoints use the earlier blueprint's fixed-state interpolation rule; looping endpoints use the continuously simulated next cycle rather than a held endpoint pose.

## 11. Interface integration

Extend the current workflow with contextual panels and a dedicated Test mode. Keep the existing import, rigging, weighting, and animation tools.

### Animation workspace

Use one shared timeline with optional tracks for:

- Base animation and root trajectory.
- Each support limb's contact intervals.
- Tail/secondary-motion influence.
- Attack startup, active ranges, and recovery.
- Combo, cancel, block, and parry windows.
- Reaction/effect cues.

Selecting a track opens its settings. Avoid permanently showing every system's controls at once.

### Test mode

Expose a focused set of controls:

- Walk/turn/run and play selected actions.
- Attach a chosen weapon or use a mapped anatomical attack.
- Select target behavior: stationary, crossing, blocking, or scripted attack.
- Show contact anchors, IK targets, trace volumes, hit results, and event reasons.
- Pause, single-step, slow motion, reset, record, and replay.
- Toggle corrections to compare source and evaluated results.

Presets should create editable configuration. They must not hide unsupported mappings or claim that every rig fits a mannequin template.

## 12. Durable data contracts

The following types are proposed, not existing repository implementations.

| Record | Required contents |
| --- | --- |
| `MotionProject` | Schema/runtime versions, asset references, rig registry, unit/basis convention, clips, profiles, actions, scenes |
| `RigCapabilityProfile` | Body/root, support limbs, secondary chains, attachment and hurtbox references, validated capabilities |
| `SupportLimb` | Ordered bone IDs, solver type, pole/bend reference, joint limits, sole/heel/toe offsets, reach settings |
| `ContactTrack` | Limb and clip IDs, time domain, intervals/curves, detection settings, manual edits, confidence/validation state |
| `SecondaryMotionProfile` | Chain IDs, solver version, parameters, spaces, units, reset policy, authoritative/cosmetic role |
| `AttachmentAnchor` | Parent asset/node/bone ID, local transform, semantic role, final export-name mapping |
| `TraceDefinition` | Anchor references, shape/dimensions, spatial coverage, temporal accuracy policy, query filters |
| `HurtboxDefinition` | Owner/bone reference, local shape, hit group, defense/response routing |
| `ActionDefinition` | Clip/time mapping, movement policy, active trace windows, transition/cancel windows, response/cost settings |
| `CombatProfile` | Available actions, equipment associations, block/parry rules, damage/repeat policy, starting test stats |
| `TestScenario` | Ground/obstacles, actors, trajectories or input script, initial conditions, seeded choices |
| `ReplaySnapshot` | Runtime state and version: ticks, transforms, contacts, chains, actions, health, buffers, hit ledger |
| `BakeRecord` | Input hashes, runtime version, sample interval, baked bones, surface/path assumptions, validation results |

Persist ordinary serializable data. Keep live Three.js objects, physics handles, DOM objects, and mutable caches outside the project format. Gameplay tags and action names belong to the app; engine-specific names are adapter mappings.

Changing clip duration, trim, speed, mirroring, or retarget mappings must transform or invalidate associated contact/action data deliberately. A left/right mirror swaps semantic limbs and attachment roles as well as animation transforms. No name-only heuristic should silently rebind a saved attack to a different weapon.

## 13. Outputs without an engine dependency

### Editable project

Save `.m2m.zip` containing processed model/animation assets and the versioned project manifest. Include the data needed for contact detection, grounding, secondary motion, attacks, and test scenes. Settings must survive save/reopen before a feature is considered complete.

### Baked motion

Export conventional FBX or GLB with evaluated local bone tracks. A bake can include foot correction, pelvis motion, and tail dynamics for a chosen ground/path or recorded scenario. Preserve source clips and editable settings separately.

A foot plant baked on one floor does not adapt automatically to a different hill. A baked attack animation does not apply damage by itself. These exports preserve the visible result for their authored conditions. The behavior package preserves the live rules. [U10]

### Playable package

Export a small web player with the app's reusable runtime, compiled dependencies, project data, assets, and optional replay/test scenario. This package can perform live foot planting, dynamics, and combat without the full editor. Provide a documented local launcher or supported static hosting path; do not assume every browser will load asset/WASM files correctly by double-clicking an HTML file.

Keep the player versioned against the project/runtime schema. Verify it in a fresh instance that loads the exported bundle, not against the editor's in-memory state.

### Optional other-engine adapters

Unity, Godot, Unreal, and custom-engine integrations can translate the same definitions later. Each needs explicit handling of assets, units, root motion, collision shapes, time, and gameplay callbacks. A generic JSON file alone does not guarantee native behavior.

An optional Hyper adapter must target a verified installed version. The linked Fab listing says v4 while the publisher's current product page describes V5; do not use either as an assumed universal schema. This version issue has no effect on the independent app-owned runtime. [U4]

## 14. Implementation modules

Keep the existing central engine as an orchestrator. Suggested boundaries:

| Area | Responsibilities |
| --- | --- |
| `src/lib/rigging/` | Persistent identity, chain construction, reversible topology, capability mapping |
| `src/lib/motion-runtime/` | Shared clock, pose buffers, source evaluation, runtime lifecycle |
| `src/lib/contacts/` | Detection, interval editing, support anchors, leg IK, pelvis coordination |
| `src/lib/secondary-motion/` | Versioned chain solver, constraints, collider adapters, role/blend policy |
| `src/lib/world/` | Rapier adapter, character movement, ground queries, hurtbox synchronization |
| `src/lib/combat/` | Actions, equipment, input buffers, trace sampling, hit resolution, reactions |
| `src/lib/playtest/` | Scenario setup, actor control, diagnostics, record/replay |
| `src/lib/automation/` | Recipe schemas, dependency-aware job runner, batch queue, previews/diffs, rollback, reports |
| `src/lib/asset-analysis/` | Animation metrics, contact candidate generation, region/geometry inspection, weapon axes and collider suggestions |
| `src/lib/asset-validation/` | glTF Transform integration, glTF Validator adapter, project-specific rig/combat validation |
| `src/lib/animation-bake/` | Isolated bake jobs, exact sampling, cancellation, output validation |
| `src/lib/project/` | Schema, persistence, migrations, portable runtime packaging |
| Existing process/UI directories | Focused panels using current event/lifecycle conventions |

Start as modules in the existing repository. Extract the reusable runtime package after the internal boundary works; a premature repository or build-system split is unnecessary.

## 15. Implementation sequence

| Milestone | Working deliverable | Completion gate |
| --- | --- | --- |
| 0. Shared foundations | Stable rig/binding identity, common source-pose contract, reversible topology, project schema, safe export snapshots | Existing rigging, animation, weighting, and export continue to work |
| 1. Rig and local world | Tail creation/reuse, validated support-limb mapping, world-query adapter, minimal ground and actor movement | Correct manual tail deformation and stable movement; save/reopen preserves the setup |
| 2. Grounding and dynamics | Editable contacts, foot/pelvis IK, tail solver, shared preview/bake | Walk on a floor/ramp, inspect planted feet and tail response, export/reload corrected motion |
| 3. Local melee | Weapon/anatomical anchors, hurtboxes, swept strikes, active windows, health/hit reactions | One attack hits a moving target correctly, with no repeated damage from extra samples |
| 4. Combat authoring | Combo buffers/transitions, block/parry, interruption rules, scripted target behavior, replay | A complete local combat test works and reproduces after save/reload |
| 5. Portable player | Runtime package export and fresh-instance loading | Exported test scene runs without the Mesh2Motion editor or a game engine |
| 6. Expansion | More rig profiles, quad/digitigrade solvers as needed, more weapons, wing tips, ranged/projectiles, optional adapters | Each extension has validated assets and its own acceptance criteria |

Milestones are implementation order, not elapsed-time estimates. Foot-contact detection is relatively contained; robust grounding, continuous collision, and a combat runtime are larger engineering tasks. Do not call the standalone combat feature complete after only producing metadata.

## 15A. Approved automation additions — priorities 1–4 (December 7, 2026)

**Decision:** Implement the following four automation features in the existing standalone TypeScript/Three.js application. These are committed scope for the development plan, not completed implementations. Preserve manual editing and all tail/grounding/combat functionality; the automation layer proposes inspectable changes and does not silently overwrite authored work. No Unreal installation, plugin, or proprietary asset is required.

### A1 — Saved recipes and batch processing (priority 1)

- Introduce versioned `AutomationRecipe` and `AutomationJob` data models. Recipe stages: import inspection → rig/capability mapping → skinning/weight suggestions (where available) → animation normalization → contact analysis → proposed colliders/attachments → validation → selected outputs.
- Allow stage enable/disable, presets, selected clips/models, per-stage thresholds, and explicit override/skip decisions. Provide UI controls for **Analyze**, **Preview changes**, **Apply selected**, **Undo**, **Save Recipe**, and **Run Batch**.
- Execute an ordered dependency graph: a change to skeleton/weights invalidates dependent mapping, colliders, and contact caches; motion/timing changes invalidate subsequent event analyses and bakes. Store source-content hashes, algorithm/version, parameter snapshot, and provenance so stale suggestions are rejected.
- Run CPU-heavy jobs in Web Workers with bounded concurrency, progress, cancellation, per-item errors, retries, and no partial mutation on failure. For batch processing, work on isolated document snapshots and commit only reviewed results; keep original assets immutable.
- Add machine-readable JSON reports (successes, failures, warnings, changed files, validation score), a per-asset review queue, and versioned `.m2m.zip` persistence for recipes plus manual overrides.
- Expose internal typed commands (`analyze`, `preview`, `apply`, `batch`, `validate`) to the app's UI and future agent adapters. The current `/api` is read-only static JSON; do **not** imply this new command service already exists or create an unauthenticated network write API.
- **Gate:** Repeat a recipe over 10+ representative clips; cancellation leaves no modified originals, manual corrections persist, and deterministic reruns do not duplicate events or edits.

### A2 — Automatic foot-contact analysis and locomotion cleanup (priority 2)

- Extend the existing contact-authoring system with a reusable analyzer using mapped support bones, ground-relative foot height, foot velocity/acceleration, and motion phase, inspired by the public FootContactCurves approach. Support humanoid and configurable quadruped mappings; flag unknown/low-confidence regions.
- Infer candidate stance intervals, left/right footstep event timestamps, slide magnitude, foot penetration/floating, and in-place travel-speed suggestions. Distinguish in-place versus root-motion clips. Do not mistake jumps, pivots, deliberate slides, or airborne motion for firm planted contacts.
- Provide before/after visualization, confidence/issue overlays, adjustable thresholds, side-by-side preview, and **Apply Selected**. Persist user-edited intervals separately as protected overrides; re-analysis cannot silently erase them.
- Feed verified contact windows to the shared grounding/IK solver; generate events in the portable project schema and bake the resulting corrected motion only for a declared terrain/path.
- **Gate:** Batch process walk/run/turn/jump clips, confirm contact proposals and preserved overrides, validate foot-slip metrics and no double root-motion application, and reproduce results after save/reopen.

### A3 — Automatic collider fitting and guided weapon preparation (priority 3)

- Add geometry/skin-influence region segmentation and optional Three.js BVH acceleration (`three-mesh-bvh`) to inspect mesh surfaces. Propose editable spheres, capsules, or boxes for tail/body physics, hurtboxes, grounded contacts, and weapon trace volumes. Never conflate physics colliders with combat hurtboxes or attack traces.
- Map suggested shapes to stable bone/attachment IDs, calculate in bind-local units, and verify coverage over representative animations; detect implausible sizing, clipping, missing bindings, and shape collisions. Preserve user edits on repeated generation.
- Provide `Prepare Weapon`: user confirms grip, direction/tip, striking region, and weapon class; estimate a rigid principal axis, attachment transform, support-hand target, and evenly spaced swept-trace anchors, then preview through attack clips. Nonuniform or asymmetric models require manual confirmation; speed peaks can only **suggest** active attack windows.
- Support anatomical attacks (claws, fists, wings, horns, dragon tails) without a separate weapon model. Reuse the single hit resolver and maintain source-authoritative attack pose to avoid secondary-motion double hits.
- **Gate:** Generate and review collider/trace candidates for a human, a dragon tail, and short/long weapons. Confirm stable attachment under animation, moving-target traces, and save/reopen fidelity.

### A4 — Automatic GLB/glTF optimization and validation (priority 4)

- Integrate the JavaScript/TypeScript `@gltf-transform/core`/functions workflow with a **character-safe** preservation profile; run Khronos `glTF-Validator` for GLB/glTF. Do not claim these utilities validate FBX: FBX must use export/reimport structural checks and applicable app-specific tests.
- Generate a preflight report before exporting: skin indices and inverse-bind compatibility per mesh, missing bones, duplicate names/track targets, invalid/non-increasing key times, NaN transforms, unresolved sockets, dropped events, animation end times, and missing custom runtime metadata.
- Only apply safe selected optimizations (e.g., deduplication, intentional pruning and animation reduction with error tolerances). Protect tail endpoints, rigid weapon sockets, manual weights, contact markers, attack windows, and app-specific metadata; avoid pruning required helper nodes. Keep a pristine source snapshot.
- Reimport generated GLB, compare hierarchy, weighted mesh deformation, bone motion, foot events, attack binding, and metadata against pre-export expected results. Export a validation JSON alongside the selected artifact.
- **Gate:** Known-bad fixtures produce actionable errors; optimized files pass Khronos validation, preserve required semantic data, and retain motion within tolerance. Existing FBX/GLB export paths remain operational when optimization is switched off.

### Implementation dependencies and ordering

1. Build **A1's recipe schema and job-runner foundation** after milestone 0 (stable identities, immutable snapshots, save/reopen); initially wrap existing capabilities rather than waiting on all other analyzers.
2. Implement **A2 alongside grounding milestone 2**; run its analyzer as an optional recipe stage and expose editable contacts first.
3. Implement **A3 with local melee milestone 3**, reusing primitive body proxies from grounding/tail physics and extending them to weapon/attack authoring.
4. Implement **A4 as a preflight validation gate from milestone 0 onward**; add optional optimization and full export/reimport round-trip later, before the standalone player milestone 5.
5. Finish A1 batch orchestration after A2–A4 are callable through stable typed interfaces; support independent one-click runs while the full pipeline evolves.

**Dependencies to evaluate, not blindly install:** `three-mesh-bvh` (spatial analysis), glTF Transform (optimization), glTF Validator (formal validation). Confirm current package/license compatibility before pinning versions. FootContactCurves is a source/algorithm reference, not a drop-in browser module. UniRig, experimental voxel weighting, video pose capture, and other proposed tools remain **outside the approved priorities 1–4** unless separately authorized.

### Additional automation acceptance tests

- Same input plus same recipe produces equivalent reports and outcomes after save/reopen; manual overrides always take precedence.
- Multi-mesh characters preserve per-mesh skeleton indices, skin matrices, and bone attachments after any proposed optimization.
- Batch errors identify the exact character/clip/stage and never corrupt prior successful assets or the loaded editor scene.
- All automated changes have an inspectable provenance record and an explicit reversible commit.
- The core app works offline after installation with no Unreal dependency and no external inference service.

## 16. Acceptance criteria

- Import a supported character, create/reuse a tail, bind correctly, and undo/reapply without losing body weights.
- Save/reopen the project with its rig, contacts, dynamics, equipment, attacks, and test scene intact.
- On a validated walk, contact intervals correspond to visible support; manual edits survive reanalysis as explicit overrides.
- Root-motion and in-place previews use the correct travel frame; no double application of root displacement.
- Foot support holds within measured tolerance, releases correctly, and preserves leg lengths and stable bend direction.
- Grounding runs before dependent tail dynamics; toggling it produces no stale pelvis/attachment state.
- A fast rotating strike and a moving target are tested between render frames, including activation shorter than a frame.
- One strike group damages each victim once unless explicit repeat rules say otherwise.
- Blocking/parrying, interruption, action completion, and reset close all affected active traces.
- A damaging tail uses its declared authoritative pose; decorative motion does not silently alter hit logic.
- Scrubbing in Inspect mode causes no gameplay damage. Replay restores all relevant simulation state.
- Equivalent input recordings at different render rates produce equivalent outcomes within documented tolerances, without promising cross-engine bit identity.
- Export/reimport preserves visual motion for the specified ground/path, with exact clip endpoints and valid tracks.
- The standalone player loads exported data in a fresh environment and runs the same local rules.
- Core workflows require no Unreal executable, installation, plugin, or licensed marketplace content.

Use focused tests for identity remapping, contact-state transitions, time boundaries, hit deduplication, action interruptions, and export round trips. Use actual character/weapon animations to assess artistic quality. Synthetic geometry is useful for collision tests, not proof that a final character deforms well.

## 17. Assets for a meaningful first implementation

Use assets already available to the user or properly licensed fixtures. Useful validation inputs are:

1. A human with a neutral pose plus idle/walk/run clips.
2. A tailed creature, ideally the intended dragon, with a walk or flight clip and a deliberate tail attack if available.
3. A weapon model plus one attack and a short two-action combo.
4. Block/parry and hit-reaction clips if those should be visually evaluated in the first combat pass.
5. Known approximate scale and intended movement speed.

An imported character can be reused as the second test actor. Simple authored ground/ramp/step geometry serves a diagnostic function. No purchased Hyper package is required for the proposed independent runtime.

## 18. IDE handoff directive

> Extend the existing DocDamage/mesh2motion-app into a standalone motion and combat authoring tool. Preserve its architecture and existing workflows. Implement a shared TypeScript runtime used by preview, interactive playtest, baking, and an exportable web player. Add tail rigging and credited Kawaii-style secondary motion; editable contact detection plus actual ground probes, pelvis/leg IK, and foot locking; weapon/anatomical anchors plus swept melee detection; and executable attack, combo, block/parry, damage, and reaction rules. Use stable rig/binding identities and versioned engine-independent project data. Separate source pose, authoritative gameplay pose, cosmetic output, and runtime state. Do not make Unreal or marketplace plugins necessary to run or validate the core workflow. Follow the staged gates and acceptance criteria in this blueprint, including approved automation work A1–A4: saved recipes/batch jobs, automatic contact analysis, collider/weapon setup assistance, and glTF optimization/validation. Preserve earlier tail-design skinning, undo, identity, and deterministic-baking requirements.

## 19. Primary source record

Product facts are sourced here; the implementation architecture above is a proposal.

- **U1 — Foot Contact Curves listing:** [Fab](https://www.fab.com/listings/77ec5738-63e6-43b6-805f-888e22167749).
- **U2 — Public contact implementation reference:** [README](https://github.com/thecodebrozilla/FootContactCurves/blob/main/README.md), [MIT license](https://github.com/thecodebrozilla/FootContactCurves/blob/main/LICENSE). The published detection algorithm was reviewed; no claim of tested browser parity is made.
- **U3 — Melee Trace:** [Fab listing](https://www.fab.com/listings/62565d62-8067-4c34-a3b2-19f74ef6f857), [official repository](https://github.com/rlewicki/MeleeTrace), [wiki](https://github.com/rlewicki/MeleeTrace/wiki), [MIT license](https://github.com/rlewicki/MeleeTrace/blob/master/LICENSE).
- **U4 — Hyper scope and version context:** [linked Fab listing](https://www.fab.com/listings/36478bd2-e827-4381-9b82-c3e20a3c59b0), [publisher combat documentation](https://gamesbyhyper.com/docs/combat/combat-framework/), [current publisher product page](https://gamesbyhyper.com/product/combat-framework/).
- **U5 — Existing stack:** [pinned application package](https://github.com/DocDamage/mesh2motion-app/blob/342da14956893dab0d2a4687588c2ce09f423e01/package.json).
- **U6 — Browser collision runtime:** [Rapier JavaScript setup](https://rapier.rs/docs/user_guides/javascript/getting_started_js/), [project overview and Apache 2.0 license statement](https://www.rapier.rs/docs/).
- **U7 — Collision queries:** [Rapier scene queries](https://rapier.rs/docs/user_guides/javascript/scene_queries/).
- **U8 — Character movement:** [Rapier character controller](https://rapier.rs/docs/user_guides/javascript/character_controller/).
- **U9 — Animation/IK building blocks:** [Three.js CCDIKSolver](https://threejs.org/docs/pages/CCDIKSolver.html), [Three.js AnimationMixer](https://threejs.org/docs/pages/AnimationMixer.html).
- **U10 — Asset/runtime distinction:** [glTF specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html), [application data](https://github.com/KhronosGroup/glTF/blob/main/specification/2.0/Specification.adoc#specifying-application-data).
- **U11 — Secondary-motion reference:** [KawaiiPhysics pinned README](https://github.com/pafuhana1213/KawaiiPhysics/blob/82fd57ec0efd761f38218260de58007f2690206b/README.md), [pinned MIT license](https://github.com/pafuhana1213/KawaiiPhysics/blob/82fd57ec0efd761f38218260de58007f2690206b/LICENSE).


- **U12 — Automation integration candidates:** [Mesh2Motion existing auto mapper](https://github.com/DocDamage/mesh2motion-app/blob/342da14956893dab0d2a4687588c2ce09f423e01/src/retarget/bone-automap/BoneAutoMapper.ts), [FootContactCurves](https://github.com/thecodebrozilla/FootContactCurves), [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh), [glTF Transform](https://gltf-transform.dev/), [glTF Validator](https://github.com/KhronosGroup/glTF-Validator). Use project-specific tests and audit versions/licenses before integration.
