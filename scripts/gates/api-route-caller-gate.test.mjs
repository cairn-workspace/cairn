import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compare,
  pathsIn,
  reaches,
  routesIn,
  routesWithoutCaller,
} from './api-route-caller-gate.mjs';

const GATE = join(dirname(fileURLToPath(import.meta.url)), 'api-route-caller-gate.mjs');

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'route-callers-'));
  for (const dir of ['apps', 'packages', 'infra', 'scripts', 'eval', 'integration'])
    mkdirSync(join(root, dir));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test('a route whose last caller is gone is reported, its sibling with a caller is not', () => {
  const root = repo({
    'apps/server/src/routes/a.ts':
      "app.get('/api/things/:id', h).post('/api/things/:id/undo', h).get('/api/plain', h)",
    'apps/nsh/src/api.ts':
      'fetch(`/api/things/${encodeURIComponent(id)}?full=1`); // fetch(`/api/things/${id}/undo`)\nfetch("/api/plain")',
    'apps/nsh/src/api.test.ts': 'fetch(`/api/things/${id}/undo`)',
  });
  try {
    assert.deepEqual(routesWithoutCaller(root), {
      total: 3,
      unused: ['POST /api/things/:id/undo'],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a path is read out of nested templates, a host and a base in front of it', () => {
  const [nested] = pathsIn("`/api/teams/${enc(id, 'teamId')}/skills/${enc(`${a}/b`)}/lock`").slice(
    -1,
  );
  assert.equal(nested, '/api/teams/*/skills/*/lock');
  assert.ok(reaches('*/api/teams/*/skills', 'GET /api/teams/:id/skills'));
  assert.ok(reaches('*/composio/connect', 'POST /api/teams/:id/mcp-connectors/composio/connect'));
  assert.ok(reaches('/api/teams/*/skills*', 'GET /api/teams/:id/skills'));
  assert.ok(!reaches('/api/teams/*/skills', 'GET /api/teams/:id/skills/:sid'));
  assert.ok(!reaches('*/*', 'GET /api/teams/:id'));
  assert.deepEqual(routesIn("  .delete(\n '/api/x/:id', h)"), ['DELETE /api/x/:id']);
});

test('the list refuses new entries, entries that are done and reasons left empty', () => {
  const list = { kept: { 'GET /api/hook': '', 'GET /api/back': 'soon' }, unused: ['GET /api/old'] };
  assert.deepEqual(compare(['GET /api/hook', 'GET /api/new'], list), [
    'say why it stays: GET /api/hook',
    'take it off "kept": GET /api/back',
    'gone or called again, take it off "unused": GET /api/old',
    'nothing calls this route: GET /api/new',
  ]);
});

test('every route of this repository has a caller or is on the list', () => {
  assert.match(execFileSync(process.execPath, [GATE], { encoding: 'utf8' }), /routes=\d+/);
});
