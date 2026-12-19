import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Tests must not write to the diagnostic log of whoever runs them.
  test: { env: { T2A_LOG: '0' } },
});
