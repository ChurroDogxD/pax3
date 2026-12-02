import { defineConfig } from 'vitest/config';

// Relative base so the build works at any path (e.g. https://<user>.github.io/Pax3Web/).
export default defineConfig({
  base: './',
  build: { target: 'es2020' },
  test: { environment: 'node' },
});
