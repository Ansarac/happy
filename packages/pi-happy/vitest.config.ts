import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    setupFiles: ['tests/setup.ts'],
    include: [
      'vendor/**/*.test.ts',
      'extensions/**/*.test.ts',
      'tests/**/*.test.ts'
    ]
  }
});
