import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

const editorRoot = fileURLToPath(new URL('.', import.meta.url));
const backendUrl = 'http://127.0.0.1:7878';

export default defineConfig(({ command }) => ({
  root: editorRoot,
  base: command === 'build' ? '/editor/' : '/',
  plugins: [
    tailwindcss(),
    svelte({ configFile: fileURLToPath(new URL('./svelte.config.js', import.meta.url)) }),
  ],
  server: {
    fs: { allow: [editorRoot] },
    watch: {
      // Ignore build outputs, temporary comparison artifacts, and the transient dist-lib/styles/
      // directory removed by build-styles.mjs; keep the rest of dist-lib/ watched so examples/host/
      // picks up fresh pnpm package outputs without restarting Vite.
      ignored: ['**/dist/**', '**/ui-comparison/**', '**/dist-lib/styles/**'],
    },
    proxy: {
      '/api': backendUrl,
      '/demo': backendUrl,
    },
  },
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
  },
}));
