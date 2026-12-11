import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `copyPublicDir` is off because everything under public/assets/ is already
// imported through import.meta.glob (hashed into dist/assets/); copying
// public/ as well would ship every image twice. The few files that must keep
// a fixed URL (web app manifest, icons, favicon) sit directly in public/ and
// are copied by this plugin: top-level files only, dotfiles skipped, never
// public/assets/. In dev, Vite serves public/ as usual.
function copyPublicRootFiles() {
  return {
    name: 'copy-public-root-files',
    apply: 'build',
    generateBundle() {
      const dir = path.resolve(__dirname, 'public');
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith('.')) continue;
        const file = path.join(dir, name);
        if (!fs.statSync(file).isFile()) continue;
        this.emitFile({ type: 'asset', fileName: name, source: fs.readFileSync(file) });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), copyPublicRootFiles()],
  server: {
    port: 3000,
    host: true,
    cors: true,
    allowedHosts: true
  },
  build: {
    copyPublicDir: false,
  },
});
