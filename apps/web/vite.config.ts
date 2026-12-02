import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

/**
 * The server accepts an Origin only when it names the address the request was sent to, and the proxy sends it to
 * another one. The Origin is dropped when it is this dev server's own; any other stays, and the server refuses it.
 */
const dropOwnOrigin: ProxyOptions['configure'] = (proxy) => {
  const drop = (proxyReq: { removeHeader(name: string): void }, req: { headers: { origin?: string; host?: string } }) => {
    if (req.headers.origin === `http://${req.headers.host}`) proxyReq.removeHeader('origin');
  };
  proxy.on('proxyReq', drop);
  proxy.on('proxyReqWs', drop);
};

/**
 * The diff library's own build flag for code that runs in its worker: there it is handed its grammars and themes, so
 * the bundle of every one of them that the same code can load elsewhere is left out.
 */
const diffWorkerFlag: Plugin = {
  name: 'al-diff-worker-flag',
  transform(code, id) {
    if (!id.includes('/@pierre/diffs/dist/worker/')) return null;
    return code.replaceAll('typeof __DIFFS_WORKER__ !== "undefined" ? __DIFFS_WORKER__ : isWorkerContext()', 'true');
  },
};

export default defineConfig({
  root: __dirname,
  plugins: [react(), tailwindcss()],
  resolve: {
    // `file:` links resolve to the chassis folder, which has a React of its own: one copy only.
    dedupe: ['react', 'react-dom'],
    alias: {
      '#shared': path.resolve(rootDir, 'packages/shared/src/index.ts'),
    },
  },
  // Linked packages are served as they are (live edits), not pre-bundled.
  optimizeDeps: { exclude: ['@chassis/chat'] },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4317', changeOrigin: true, configure: dropOwnOrigin },
      '/ws': { target: 'ws://127.0.0.1:4317', ws: true, changeOrigin: true, configure: dropOwnOrigin },
      '/mockup-frame': { target: 'http://127.0.0.1:4317', changeOrigin: true, configure: dropOwnOrigin },
    },
  },
  // The diff highlighter's worker loads its grammar engine on demand, which only module workers can.
  worker: { format: 'es', plugins: () => [diffWorkerFlag] },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
  },
});
