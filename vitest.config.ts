import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // tsc's outDir (typecheck-out/) recompiles every src/**/*.ts, including
    // test files — without this exclude, vitest's default discovery picks up
    // those compiled duplicates too and runs every test twice.
    exclude: ['node_modules/**', 'dist/**', 'typecheck-out/**'],
  },
});
