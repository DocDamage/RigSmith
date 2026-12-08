import { resolve } from 'path'
import { defineConfig } from 'vite'
import glsl from 'vite-plugin-glsl' // allows us to use external shaders files to be imported into our materials
import { static_api_plugin } from './src/api/vite-plugin-static-api'
import { standalone_player_plugin } from './src/player/vite-plugin-standalone-player'
import { unreal_animation_import_plugin } from './src/api/vite-plugin-unreal-animations'

const is_code_sandbox = 'SANDBOX_URL' in process.env || 'CODESANDBOX_HOST' in process.env

export default defineConfig({
  root: 'src/',
  publicDir: '../static/',
  base: './',
  define: {
    // Allowlist only: this is inlined into the public bundle, and the CI env holds secrets (CLOUDFLARE_API_TOKEN).
    PROCESS_ENV: JSON.stringify({
      WORKERS_CI_COMMIT_SHA: process.env.WORKERS_CI_COMMIT_SHA,
      WORKERS_CI_BRANCH: process.env.WORKERS_CI_BRANCH
    })
  },
  server:
    {
      host: true,
      open: !is_code_sandbox // Open window if it's not a CodeSandbox
    },
  build:
    {
      outDir: '../dist',
      // bundled JS/CSS go here instead of the default 'assets', which is the asset library folder in static/
      assetsDir: 'bundle',
      emptyOutDir: true,
      sourcemap: true,
      rollupOptions: {
        input: {
          main: resolve(__dirname, 'src/index.html'),
          quickStart: resolve(__dirname, 'src/quick-start.html'),
          create: resolve(__dirname, 'src/create.html'),
          retarget: resolve(__dirname, 'src/retarget/index.html'),
          composer: resolve(__dirname, 'src/composer/index.html')
        },
        output: {
          // The chunk shared by index.html and create.html otherwise takes the name of whichever
          // module comes first in it (it used to ship as "mixamo-theme-*.js", a CSS file's name).
          chunkFileNames (chunk) {
            if (chunk.moduleIds.some((id) => /[\\/]src[\\/]Mesh2MotionEngine\.ts$/.test(id))) {
              return 'bundle/engine-[hash].js'
            }
            return 'bundle/[name]-[hash].js'
          },
          // Vendor chunks. Higher priority captures first, so three.js always lands in its own
          // chunk instead of being pulled into whichever group depends on it. Import three.js only
          // as 'three' (never 'three/src/...'): deep imports bundle a second copy of its classes.
          codeSplitting: {
            groups: [
              // module ids are normalized to forward slashes, including on Windows
              { name: 'three-core', test: /node_modules\/three\/(build|src)\//, priority: 40 },
              { name: 'three-extras', test: /node_modules\/three\/examples\//, priority: 30 },
              { name: 'fbx-exporter', test: /node_modules\/(@comfyorg\/fbx-exporter-three|fflate)\//, priority: 20 },
              { name: 'jszip', test: /node_modules\/jszip\//, priority: 20 }
            ]
          }
        }
      }
    },
  plugins:
    [
      standalone_player_plugin(),
      unreal_animation_import_plugin(),
      glsl(),
      // static JSON API under /api. M2M_API_BASE_URL sets the URL prefix inside the JSON (empty = root-relative)
      static_api_plugin(process.env.M2M_API_BASE_URL ?? '')
    ]
})
