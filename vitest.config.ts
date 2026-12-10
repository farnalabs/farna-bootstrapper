import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `tests/cli` runs the built `dist/cli/main.js`, while `tests/unit/assert-pack`
    // and `tests/integration/install` run `npm pack`, whose `prepack`/`prepare`
    // hooks rebuild `dist` with tsc, and `assert-pack` moves `dist` aside while
    // it packs. Those files share one build output, so a parallel worker can
    // observe a half-written or absent `dist` and report a spurious CLI failure.
    // One file at a time costs seconds and removes the race entirely.
    fileParallelism: false,
    // Process and filesystem work is much slower on Windows, where the slower tests
    // overrun the 5s default. CI platforms keep the default.
    testTimeout: process.platform === 'win32' ? 30_000 : 5_000,
    coverage: {
      // V8 is the instrumentation Vitest bundles for Node, so no extra
      // transformer runs over the sources. `text` prints the per-file table
      // (and the summary CI reads); `lcov` writes `coverage/lcov.info` for an
      // external viewer without adding a service or an upload step.
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // Measure the shipped source only. `tests/` exercises it, and `dist/` is
      // the compiled copy, so counting either would inflate the figures.
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
      // Floors are the measured figures rounded down to whole percent, so the
      // gate catches a regression without failing on the noise of a re-run.
      // Raise them deliberately when coverage improves; never lower one to make
      // a red run pass.
      thresholds: {
        statements: 89,
        branches: 80,
        functions: 95,
        lines: 89,
      },
    },
  },
});
