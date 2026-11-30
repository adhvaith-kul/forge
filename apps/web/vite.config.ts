import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type ProxyOptions } from 'vite';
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

export default defineConfig({
  root: __dirname,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '#shared': path.resolve(rootDir, 'packages/shared/src/index.ts'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4317', changeOrigin: true, configure: dropOwnOrigin },
      '/ws': { target: 'ws://127.0.0.1:4317', ws: true, changeOrigin: true, configure: dropOwnOrigin },
      '/mockup-frame': { target: 'http://127.0.0.1:4317', changeOrigin: true, configure: dropOwnOrigin },
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
  },
});
