import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const here = import.meta.dirname;
const web = resolve(here, '../../../apps/web');
const fromWeb = createRequire(resolve(web, 'package.json'));
const { build } = await import(pathToFileURL(fromWeb.resolve('vite')));
process.chdir(web);
await build({
  root: web,
  configFile: false,
  publicDir: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  resolve: {
    dedupe: ['react', 'react-dom', 'lucide-react'],
    alias: [
      { find: '@', replacement: resolve(web, 'src') },
      { find: /^cn$/, replacement: resolve(web, 'src/lib/cn.ts') },
    ],
  },
  build: {
    outDir: resolve(here, '../../public/home-demo'),
    emptyOutDir: true,
    rolldownOptions: {
      onLog(level, log, emit) {
        if (log.code !== 'MODULE_LEVEL_DIRECTIVE') emit(level, log);
      },
    },
    lib: {
      entry: resolve(here, 'demo.jsx'),
      formats: ['iife'],
      name: 'CairnDemo',
      fileName: () => 'render.js',
      cssFileName: 'product',
    },
  },
});
