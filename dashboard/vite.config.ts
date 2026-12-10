/// <reference types="vitest/config" />
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: { port: 5173, strictPort: false },
  // Single local bundle (Recharts is most of it, about 206 kB gzip). Offline demo, no code splitting needed yet.
  build: { chunkSizeWarningLimit: 800 },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    // Scenario tests simulate up to 10 s of telemetry through the full React tree.
    testTimeout: 30_000,
    // Fake the monotonic clock too: the mock adapter schedules ticks from performance.now().
    fakeTimers: { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'] },
    coverage: {
      provider: 'v8',
      include: ['src/domain/**', 'src/simulation/**', 'src/transport/**', 'src/state/**'],
    },
  },
});
