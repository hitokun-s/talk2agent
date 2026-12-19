import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Tests must not write to the diagnostic log of whoever runs them.
  test: { include: ['test/**/*.test.ts'], env: { T2A_LOG: '0' } },
});
