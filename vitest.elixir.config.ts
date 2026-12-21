import { defineConfig } from 'vitest/config'

// Tests that need Elixir on PATH. Run with `pnpm test:elixir`.
export default defineConfig({
  test: {
    include: ['test/elixir/**/*.test.ts'],
    setupFiles: ['test/setup-env.ts'],
    testTimeout: 300_000,
  },
})
