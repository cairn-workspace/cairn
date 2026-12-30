import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { requestOrigin } from '../lib/request-origin.js';
import { buildInstallRunnerScript } from '../services/machines/install-runner-script.js';
import {
  RUNNER_FEED_PREFIX,
  RUNNER_FEED_TAG,
  RUNNER_MANIFEST_NAME,
  readRunnerPackages,
} from '../services/machines/runner-packages.js';
import type { AppContext } from '../system/context.js';

const FEED_ROOT = `${RUNNER_FEED_PREFIX}/download/${RUNNER_FEED_TAG}`;
const ARCHIVE_NAME = /^cairn-runner-[0-9A-Za-z.+-]+\.tar\.gz$/;

/** Public, like the install script itself: a new computer has no credential yet. */
export function createRunnerInstallRoutes(ctx: AppContext) {
  return new Hono()
    .get('/install-runner.sh', (c) => {
      const script = buildInstallRunnerScript(requestOrigin(c, ctx.webOrigin, ctx.trustedProxies));
      return c.body(script, 200, {
        'content-type': 'text/x-shellscript; charset=utf-8',
        'cache-control': 'no-store',
      });
    })
    .get(`${FEED_ROOT}/:file`, (c) => {
      const packages = readRunnerPackages(ctx.runnerPackagesDir);
      if (!packages.ok) {
        return c.json({ error: `no runner packages: ${packages.reason}` }, 503);
      }
      const file = c.req.param('file');
      if (file === RUNNER_MANIFEST_NAME) {
        return c.json(packages.manifest, 200, { 'cache-control': 'no-cache' });
      }
      const listed = Object.values(packages.manifest.files).some((entry) => entry.name === file);
      const path = ctx.runnerPackagesDir === undefined ? null : join(ctx.runnerPackagesDir, file);
      if (!listed || !ARCHIVE_NAME.test(file) || path === null || !existsSync(path)) {
        return c.json({ error: 'Not found' }, 404);
      }
      return c.body(Readable.toWeb(createReadStream(path)) as ReadableStream, 200, {
        'content-type': 'application/gzip',
        'content-length': String(statSync(path).size),
        'cache-control': 'public, max-age=3600',
      });
    });
}
