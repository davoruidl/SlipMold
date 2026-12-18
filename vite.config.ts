import { defineConfig } from 'vite';

export default defineConfig({
  // Relative links, so it also runs from a subfolder such as GitHub Pages.
  base: './',
  worker: { format: 'es' },
  // These load their own .wasm files, which pre-bundling would break.
  optimizeDeps: { exclude: ['manifold-3d'], include: ['occt-import-js'] },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
});
