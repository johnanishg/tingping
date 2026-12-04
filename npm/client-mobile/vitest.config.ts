import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@tingping/client-core': fileURLToPath(new URL('../client-core/src/index.ts', import.meta.url)),
      '@tingping/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
      // React Native itself is not installed; tests drive AppState/Platform through a mock.
      'react-native': fileURLToPath(new URL('./tests/react-native-mock.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.{ts,tsx}'],
    testTimeout: 15_000,
  },
});
