import path from 'node:path';
import { retendSSG } from 'retend-server/plugin';
import { retend } from 'retend-web/plugins/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  resolve: {
    alias: { '@': path.resolve(__dirname, './source') },
    dedupe: ['retend', 'retend-web'],
  },
  plugins: [
    retend(),
    retendSSG({
      pages: ['/'],
      routerModulePath: './source/router.tsx',
      rootSelector: '#root',
    }),
  ],
});
