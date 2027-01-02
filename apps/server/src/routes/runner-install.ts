import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { requestOrigin } from '../lib/request-origin.js';
import { buildInstallRunnerScript } from '../machines/install-runner-script.js';
import {
  RUNNER_ARCHIVE_NAME,
  RUNNER_FEED_PREFIX,
  RUNNER_FEED_TAG,
  RUNNER_MANIFEST_NAME,
  readRunnerPackages,
} from '../machines/runner-packages.js';
import {
  hydrateRunnerArchive,
  hydrateRunnerManifest,
} from '../machines/runner-packages-upstream.js';
import type { AppContext } from '../system/context.js';

const FEED_ROOT = `${RUNNER_FEED_PREFIX}/download/${RUNNER_FEED_TAG}`;

function allowUpstreamHydration(ctx: AppContext): boolean {
  return ctx.runnerFeedFetch !== undefined || process.env.NODE_ENV !== 'test';
}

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
    .get(`${FEED_ROOT}/:file`, async (c) => {
      let packages = readRunnerPackages(ctx.runnerPackagesDir);
      if (!packages.ok) {
        if (packages.reason !== 'missing' || !allowUpstreamHydration(ctx)) {
          return c.json({ error: `no runner packages: ${packages.reason}` }, 503);
        }
        packages = await hydrateRunnerManifest({
          dir: ctx.runnerPackagesDir,
          fetchImpl: ctx.runnerFeedFetch,
          upstreamBase: ctx.runnerFeedUpstreamBase,
        });
        if (!packages.ok) {
          return c.json({ error: `no runner packages: ${packages.reason}` }, 503);
        }
      }
      const file = c.req.param('file');
      if (file === RUNNER_MANIFEST_NAME) {
        return c.json(packages.manifest, 200, { 'cache-control': 'no-cache' });
      }
      const dir = ctx.runnerPackagesDir;
      const entry = Object.values(packages.manifest.files).find((item) => item.name === file);
      const path = dir === undefined ? null : join(dir, file);
      if (
        entry === undefined ||
        !RUNNER_ARCHIVE_NAME.test(file) ||
        path === null ||
        dir === undefined
      ) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (!existsSync(path)) {
        if (!allowUpstreamHydration(ctx)) {
          return c.json({ error: 'Not found' }, 404);
        }
        const archived = await hydrateRunnerArchive({
          dir,
          entry,
          fetchImpl: ctx.runnerFeedFetch,
          upstreamBase: ctx.runnerFeedUpstreamBase,
        });
        if (!archived.ok) {
          return c.json({ error: `no runner packages: ${archived.reason}` }, 503);
        }
      }
      return c.body(Readable.toWeb(createReadStream(path)) as ReadableStream, 200, {
        'content-type': 'application/gzip',
        'content-length': String(statSync(path).size),
        'cache-control': 'public, max-age=3600',
      });
    });
}
