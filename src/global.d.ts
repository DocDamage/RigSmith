// Globals set at startup by src/environment.js from the build-time PROCESS_ENV
// define in vite.config.js. Optional because pages that skip environment.js
// (the test harness, the standalone player) never set them.
interface Window {
  CLOUDFLARE_COMMIT_SHA?: string
  CLOUDFLARE_BRANCH?: string
}
