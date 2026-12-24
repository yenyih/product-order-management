import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores(['**/dist/', '**/coverage/', '**/.next/', '**/test-results/', '**/src/generated/', '**/next-env.d.ts']),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      'no-await-in-loop': 'error',
    },
  },
  { files: ['apps/web/**/*.{ts,tsx}'], ...reactHooks.configs.flat.recommended },
);
