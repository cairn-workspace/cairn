import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createResourceRoutes } from '../src/routes/resources.js';
import { bootServer } from './helpers.js';

const routesDir = resolve(import.meta.dirname, '../src/routes');
const resourcesEntryPath = join(routesDir, 'resources.ts');
const resourcesSubDir = join(routesDir, 'resources');

function countLines(filePath: string): number {
  const text = readFileSync(filePath, 'utf8');
  if (text === '') return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

describe('resources route split contract (#6125)', () => {
  test('keeps resources.ts as a thin facade and bounds each domain sub-module', () => {
    expect(countLines(resourcesEntryPath)).toBeLessThanOrEqual(400);
    const subFiles = readdirSync(resourcesSubDir)
      .filter((name) => name.endsWith('.ts'))
      .sort();
    expect(subFiles).toEqual([
      'accounts.ts',
      'deps.ts',
      'github-oauth.ts',
      'mcp-connectors.ts',
      'providers.ts',
      'schedules-and-machines.ts',
      'secrets.ts',
      'skills.ts',
      'web-search.ts',
    ]);
    for (const file of subFiles) {
      expect(countLines(join(resourcesSubDir, file))).toBeLessThanOrEqual(500);
    }
  });

  test('preserves every resource route family on createResourceRoutes', () => {
    const s = bootServer();
    try {
      const app = createResourceRoutes(s.ctx);
      const registered = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
      const expectedRoutes = [
        'GET /api/schedules',
        'POST /api/schedules',
        'GET /api/search',
        'GET /api/teams/:id/machines',
        'PATCH /api/machines/:id',
        'GET /api/capabilities',
        'GET /api/teams/:id/progress',
        'GET /api/skills',
        'POST /api/teams/:id/skills/reflexion',
        'GET /api/teams/:id/global-instructions',
        'GET /api/teams/:id/machines/:mid/accounts',
        'GET /api/teams/:id/account-syncs',
        'GET /api/teams/:id/subscription-quota/:kind/:accountId',
        'GET /api/teams/:id/providers',
        'POST /api/teams/:id/providers/probe-models',
        'GET /api/teams/:id/harness-versions',
        'GET /api/teams/:id/acp/registry',
        'GET /api/oauth/callback',
        'POST /api/teams/:id/github/oauth/authorize',
        'GET /api/teams/:id/github/connection',
        'GET /api/github/repos',
        'POST /api/teams/:id/mcp-servers/parse-paste',
        'GET /api/teams/:id/mcp-connectors/directory',
        'GET /api/teams/:id/mcp-connectors',
        'POST /api/teams/:id/mcp-connectors/oauth/relay/start',
        'POST /api/teams/:id/mcp-connectors/github/bind',
        'GET /api/teams/:id/secrets',
        'POST /api/teams/:id/secret-requests',
        'GET /api/teams/:id/web-search',
      ];
      for (const route of expectedRoutes) {
        expect(registered.has(route), `missing route: ${route}`).toBe(true);
      }
    } finally {
      s.dispose();
    }
  });
});
