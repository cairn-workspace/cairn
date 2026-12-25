import {
  CAIRN_API_CLI_DOMAINS,
  CAIRN_API_OPS,
  normalizeRouteTemplate,
} from '@cairn/shared/client-api';
import { describe, expect, test } from 'vitest';
import { createRoutes } from '../src/routes/index.js';
import { bootServer } from './helpers.js';

const RESERVED_SERVER_COMMANDS = new Set([
  'local-api',
  'token',
  'password',
  'pair',
  'docs-search',
  'eval',
]);

function sampleInputForOp(op: (typeof CAIRN_API_OPS)[number]): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(op.params)) {
    if (spec.type === 'number') input[key] = 10;
    else if (spec.type === 'boolean') input[key] = true;
    else if (spec.type === 'json') input[key] = {};
    else input[key] = `sample_${key}`;
  }
  return input;
}

describe('CAIRN_API_OPS ↔ apps/server Hono route contract', () => {
  test('every op matches a real registered Hono method + route pattern with zero duplicates or domain collisions', () => {
    const server = bootServer({});
    const routes = createRoutes(server.ctx).routes;
    const registered = new Set<string>();
    for (const route of routes) {
      if (!route.path.startsWith('/api/')) continue;
      registered.add(`${route.method.toUpperCase()} ${normalizeRouteTemplate(route.path)}`);
    }

    const seenIds = new Set<string>();
    const seenDomainActions = new Set<string>();
    const missing: string[] = [];

    for (const op of CAIRN_API_OPS) {
      expect(seenIds.has(op.id), `duplicate op.id: ${op.id}`).toBe(false);
      seenIds.add(op.id);

      if (op.uiOnly !== true) {
        const da = `${op.domain} ${op.action}`;
        expect(seenDomainActions.has(da), `duplicate domain/action: ${da}`).toBe(false);
        seenDomainActions.add(da);
      }

      const expectedKey = `${op.method} ${normalizeRouteTemplate(op.routeTemplate)}`;
      if (!registered.has(expectedKey)) {
        missing.push(`${op.id}: ${expectedKey}`);
      }

      const samplePath = op.buildPath(sampleInputForOp(op)).split('?', 1)[0] ?? '';
      const templateRegex = new RegExp(
        `^${op.routeTemplate
          .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, '[^/]+')}$`,
      );
      expect(
        templateRegex.test(samplePath),
        `op ${op.id} buildPath("${samplePath}") does not match routeTemplate "${op.routeTemplate}"`,
      ).toBe(true);
    }

    expect(missing, `Unregistered routes in CAIRN_API_OPS:\n${missing.join('\n')}`).toEqual([]);

    for (const domain of CAIRN_API_CLI_DOMAINS) {
      expect(
        RESERVED_SERVER_COMMANDS.has(domain),
        `CLI domain "${domain}" collides with reserved server command`,
      ).toBe(false);
    }
  });
});
