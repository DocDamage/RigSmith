import { resolve } from 'path'
import { type Plugin } from 'vite'

/**
 * Compiles `src/player/StandalonePlayerMain.ts` into `src/player/player-runtime.bundle.js`
 * before Vite dev/build transforms `PortablePlayerPackager.ts` (`?raw` import), ensuring
 * exported playable web packages always embed the latest real Three.js + MotionRuntime bundle.
 */
export function standalone_player_plugin (): Plugin {
  const compile = async (rootDir: string): Promise<void> => {
    const esbuild = await import('esbuild')
    await esbuild.build({
      entryPoints: [resolve(rootDir, 'src/player/StandalonePlayerMain.ts')],
      bundle: true,
      format: 'esm',
      minify: true,
      outfile: resolve(rootDir, 'src/player/player-runtime.bundle.js'),
      target: 'es2020'
    })
  }

  return {
    name: 'mesh2motion-standalone-player-bundle',
    async buildStart () {
      await compile(process.cwd())
    }
  }
}
