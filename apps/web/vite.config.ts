import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const devWebPort = Number(process.env.CAIRN_DEV_WEB_PORT) || 5173;
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const insideClaudeDir = (file: string) =>
  file.startsWith(repoRoot)
    ? file.slice(repoRoot.length).includes('/.claude/')
    : file.includes('/.claude/');

function previewApiReject(): Plugin {
  const PREFIXES = ['/api'];
  const isApiPath = (url: string) =>
    PREFIXES.some((p) => url === p || url.startsWith(`${p}/`) || url.startsWith(`${p}?`));
  return {
    name: 'preview-api-reject',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!isApiPath(req.url ?? '')) {
          next();
          return;
        }
        res.statusCode = 404;
        res.setHeader('content-type', 'application/json');
        res.end('{"error":"not found"}');
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), previewApiReject()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/scheduler/')
          ) {
            return 'react-vendor';
          }
        },
      },
      ...(mode === 'fixture' ? { input: { main: 'index.html', design: 'design.html' } } : {}),
    },
  },
  resolve: {
    alias: [
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      { find: /^cn$/, replacement: fileURLToPath(new URL('./src/lib/cn.ts', import.meta.url)) },
    ],
  },
  server: {
    port: devWebPort,
    strictPort: true,
    allowedHosts: true,
    watch: { ignored: insideClaudeDir },
    proxy: {
      '/api/computer-screen': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        ws: true,
        changeOrigin: false,
      },
      '/api/machine/computer-screen': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        ws: true,
        changeOrigin: false,
      },
      // Which runner is on the computer this page is open on: the server matches the page's address, so this one
      // request carries it (the rest keep the proxy's loopback address, which the server's own-computer auth reads).
      '^/api/teams/[^/]+/machines/here': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        changeOrigin: false,
        xfwd: true,
      },
      '/api/teams': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        ws: true,
        changeOrigin: false,
      },
      '/api': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        changeOrigin: false,
      },
      '/git': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        changeOrigin: true,
      },
    },
  },
  preview: {
    proxy: {},
  },
}));
