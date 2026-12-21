import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // test/elixir needs Elixir; it runs under `pnpm test:elixir`.
    exclude: ['test/fixtures/**', 'test/elixir/**', 'node_modules/**'],
    setupFiles: ['test/setup-env.ts'],
    testTimeout: 60_000,
  },
})
