import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import globals from 'globals'

export default [
  {
    ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'public/**', 'src/player/player-runtime.bundle.js']
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  /* Browser source. PROCESS_ENV is injected at build time by the `define`
     block in vite.config.js, so it exists at runtime but not in any lib. */
  {
    files: ['src/**/*.{ts,js}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        PROCESS_ENV: 'readonly'
      }
    }
  },

  /* Repo-wide rule tuning.
     - no-explicit-any is a warning, not an error: ~270 existing `any`s are being paid
       down gradually. CI runs `npm run lint:ci`, which caps the warning count, so the
       number can only go down — lower the cap in package.json when you remove some.
     - A leading underscore marks an intentionally unused name (destructured tuple
       slots, interface-mandated parameters). */
  {
    files: ['**/*.{ts,js}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_'
      }]
    }
  },

  /* src/lib/io is a port of three.js's FBXLoader. Keep its upstream idioms
     (`const scope = this`, declarations in case blocks) so diffs against
     upstream stay readable. */
  {
    files: ['src/lib/io/**/*.ts'],
    rules: {
      '@typescript-eslint/no-this-alias': 'off',
      'no-case-declarations': 'off'
    }
  },

  /* Cloudflare Worker — runs in the workerd runtime, not the browser */
  {
    files: ['src/survey-worker.js'],
    languageOptions: {
      globals: { ...globals.serviceworker, ...globals.worker }
    }
  },

  /* Build and test config files run in Node */
  {
    files: ['*.config.js', '*.config.ts'],
    languageOptions: {
      globals: { ...globals.node }
    }
  }
]
