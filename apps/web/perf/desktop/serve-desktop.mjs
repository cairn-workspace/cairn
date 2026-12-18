#!/usr/bin/env node
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { build } from 'vite';

const [dist, port, mode] = process.argv.slice(2);
const built = await build({
  root: resolve(import.meta.dirname, '../..'),
  logLevel: 'silent',
  build: { write: false, minify: false, lib: { entry: join(import.meta.dirname, 'inject.ts'), formats: ['iife'], name: 'perfInject' } },
});
const bundle = (Array.isArray(built) ? built[0] : built).output[0].code;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const index = readFileSync(join(dist, 'index.html'), 'utf8').replace('<head>', `<head>${process.env.PERF_CSS ? `<style>${process.env.PERF_CSS}</style>` : ''}<script>window.__PERF_MODE=${JSON.stringify(mode)}</script><script>${bundle.replaceAll('</script', '<\\/script')}</script>`);
createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  const file = join(dist, path);
  if (file.startsWith(dist) && existsSync(file) && statSync(file).isFile() && path !== '/index.html') {
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(index);
}).listen(Number(port), '127.0.0.1');
