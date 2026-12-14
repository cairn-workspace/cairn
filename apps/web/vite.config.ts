import { readFileSync } from 'node:fs';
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

// On a slow link the desktop app's window kept the previous page's last frame for the whole load of the new host's page
// (12-12, changing hosts, measured on the Mac mini): WebKit paints a new page once it has something to show, and the
// boot screen had to wait for its own script, queued behind the app's preloads, and for the app's stylesheet in the
// head, which holds back every script and paint until it arrives. So the built page carries the boot screen's script
// inline, and the app's stylesheets go at the end of the body. The app's module script still runs only after they
// have loaded, as scripts wait for the document's pending stylesheets, so the app never paints unstyled.
function bootScreenFirst(): Plugin {
  const bootScript = '<script src="/boot-skeleton.js"></script>';
  return {
    name: 'boot-screen-first',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, { path }) {
        if (path !== '/index.html') return html;
        if (!html.includes(bootScript)) throw new Error(`index.html no longer loads ${bootScript}`);
        const source = readFileSync(
          fileURLToPath(new URL('public/boot-skeleton.js', import.meta.url)),
          'utf8',
        );
        const sheets = html.match(/[ \t]*<link rel="stylesheet"[^>]*>\n?/g) ?? [];
        const rest = sheets.reduce((out, sheet) => out.replace(sheet, ''), html);
        const moved = sheets.map((sheet) => `  ${sheet.trim()}\n`).join('');
        return rest
          .replace(
            bootScript,
            () => `<script>\n${source.replaceAll('</script', '<\\/script')}</script>`,
          )
          .replace('</body>', () => `${moved}  </body>`);
      },
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), previewApiReject(), bootScreenFirst()],
  build: {
    modulePreload: {
      resolveDependencies(_filename, deps, { hostType }) {
        if (hostType !== 'html') return deps;
        return deps.filter(
          (dep) =>
            !/(?:^|\/)(?:xterm-vendor|pdf-vendor|docx-vendor|novnc-vendor|genui-parser|react-vendor|router-query-vendor|base-ui-vendor|ui-vendor|zod-vendor)-/.test(
              dep,
            ),
        );
      },
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('preload-helper')) {
            return 'preload-helper';
          }
          if (
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/scheduler/')
          ) {
            return 'react-vendor';
          }
          if (id.includes('/node_modules/@xterm/')) {
            return 'xterm-vendor';
          }
          if (id.includes('/node_modules/pdfjs-dist/')) {
            return 'pdf-vendor';
          }
          if (id.includes('/node_modules/docx-preview/')) {
            return 'docx-vendor';
          }
          if (id.includes('/node_modules/@novnc/')) {
            return 'novnc-vendor';
          }
          if (id.includes('/node_modules/acorn') || id.includes('/node_modules/acorn-jsx/')) {
            return 'genui-parser';
          }
          if (
            id.includes('/node_modules/react-router') ||
            id.includes('/node_modules/@tanstack/')
          ) {
            return 'router-query-vendor';
          }
          if (id.includes('/node_modules/@base-ui/')) {
            return 'base-ui-vendor';
          }
          if (
            id.includes('/node_modules/@radix-ui/') ||
            id.includes('/node_modules/cmdk/') ||
            id.includes('/node_modules/sonner/') ||
            id.includes('/node_modules/clsx/') ||
            id.includes('/node_modules/tailwind-merge/') ||
            id.includes('/node_modules/class-variance-authority/')
          ) {
            return 'ui-vendor';
          }
          if (id.includes('/node_modules/zod/')) {
            return 'zod-vendor';
          }
          return undefined;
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
