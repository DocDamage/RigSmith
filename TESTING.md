# Testing Guide

Run these checks from the repository root using the Node.js version in `.nvmrc`.

```sh
npm ci
npm run typecheck
npm test -- --run
npm run lint:ci
npm run build
git diff --exit-code -- src/player/player-runtime.bundle.js
```

GitHub Actions runs these checks for pushes to `main` and pull requests targeting `main`. If the build updates `src/player/player-runtime.bundle.js`, include the regenerated bundle with the player changes. `npm run lint:ci` checks the full codebase and enforces the warning cap in `package.json`.

## Browser tests

Vitest also runs Playwright tests for exported standalone player packages and the Auto-Rigger workflow, including marker undo and redo, draft recovery, skinning in a worker, and animated GLB export. The export test checks the downloaded asset with the Khronos glTF Validator.

The tests look for a locally installed Chromium-family browser or a Playwright-managed Chromium. Set `M2M_E2E_BROWSER` to an executable path to select a specific browser. Browser tests skip locally if none is found and fail in CI if the browser is missing.

```sh
npm test -- --run src/e2e src/player/StandalonePlayer.e2e.test.ts
```

## Focused work

- Run `npm test` for watch mode, or `npm test -- --run <path>` for a one-off run of matching tests.
- Run `npm run test:coverage -- --run` for V8 coverage reports.
- Find Vitest defaults in `vitest.config.ts`. Tests default to jsdom and browser suites launch Chromium from the Node environment.
- Find models for automated tests and manual upload checks in `tests/fixtures/models/`. Vite deploys `static/`, which contains the animation library and models the app loads at runtime.
