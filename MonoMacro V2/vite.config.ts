import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const src = resolve(import.meta.dirname, 'src');

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  resolve: {
    alias: { '@core': resolve(src, 'core'), '@shared': resolve(src, 'shared'), '@': src }
  },
  server: {
    port: 5183,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**', '**/crates/**', '**/target/**'] }
  },
  // WebView2 is evergreen Chromium.
  build: { target: 'chrome120', chunkSizeWarningLimit: 1500 },
  test: { include: ['tests/**/*.test.ts'], environment: 'node' }
});
