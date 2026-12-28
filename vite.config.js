import { defineConfig } from 'vite';

export default defineConfig({
  // Caminhos relativos: funciona tanto em localhost quanto em/<repo>/ no GitHub Pages
  base: './',
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    allowedHosts: true,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
    strictPort: true,
    allowedHosts: true,
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
  },
});
