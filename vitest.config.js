import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: false,
    hookTimeout: 30_000,
    testTimeout: 30_000,
    env: {
      NODE_ENV: 'test',
      // Separate database, dropped by the tests. Override with TEST_MONGODB_URI.
      MONGODB_URI: process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017',
      MONGODB_DB: 'nocturne_gold_test',
      JWT_SECRET: 'test-secret-that-is-definitely-long-enough-123',
      STARTING_BALANCE: '10000',
      CLIENT_ORIGIN: 'http://localhost:5173',
    },
  },
})
