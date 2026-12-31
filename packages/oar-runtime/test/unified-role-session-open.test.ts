import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { prepareRoleSessionOpen } from '../src/engine/role-profile.js';
import type { McpServer } from '../src/harnesses/runtimes.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

describe('unified coordinator and worker session-opening policy seam (#8987)', () => {
  test('coordinator and worker flow through prepareRoleSessionOpen and differ strictly by cwd, mcpServers, and appendSystemPrompt', () => {
    const coordMcp: readonly McpServer[] = [
      {
        name: 'cairn-coordinator',
        command: 'node',
        args: ['coord.js'],
      },
    ];
    const workerMcp: readonly McpServer[] = [
      {
        name: 'cairn-worker',
        command: 'node',
        args: ['worker.js'],
      },
    ];

    for (const runtime of ['claude', 'codex', 'pi', 'acp'] as const) {
      const coord = prepareRoleSessionOpen({
        runtime,
        role: 'coordinator',
        sessionInput: {
          cwd: '/tmp/cairn-coordinator-empty',
          appendSystemPrompt: 'Coordinator system prompt',
          model: 'test-model',
          effort: 'medium',
        },
        mcpServers: coordMcp,
      });
      const worker = prepareRoleSessionOpen({
        runtime,
        role: 'worker',
        sessionInput: {
          cwd: '/tmp/cairn-worker-repo',
          appendSystemPrompt: 'Worker system prompt',
          model: 'test-model',
          effort: 'medium',
        },
        mcpServers: workerMcp,
      });

      expect(coord.roleProfile.role).toBe('coordinator');
      expect(worker.roleProfile.role).toBe('worker');
      expect(coord.toolPolicy.disallowedTools).toEqual(worker.toolPolicy.disallowedTools);
      expect(coord.toolPolicy.sessionDisallowedTools).toEqual(
        worker.toolPolicy.sessionDisallowedTools,
      );
      expect(coord.allowRefusedDisallowedTools).toBe(worker.allowRefusedDisallowedTools);

      const {
        cwd: coordCwd,
        mcpServers: coordServers,
        appendSystemPrompt: coordPrompt,
        ...coordRest
      } = coord.sessionOptions;
      const {
        cwd: workerCwd,
        mcpServers: workerServers,
        appendSystemPrompt: workerPrompt,
        ...workerRest
      } = worker.sessionOptions;

      expect(coordCwd).toBe('/tmp/cairn-coordinator-empty');
      expect(workerCwd).toBe('/tmp/cairn-worker-repo');
      expect(coordServers).toEqual(coordMcp);
      expect(workerServers).toEqual(workerMcp);
      expect(coordPrompt).toContain('Coordinator system prompt');
      expect(workerPrompt).toContain('Worker system prompt');
      expect(coordRest).toEqual(workerRest);
    }
  });

  test('oneshot role strips host MCP servers and omits owned disallowedTools when no explicit denylist is supplied', () => {
    const prepared = prepareRoleSessionOpen({
      runtime: 'codex',
      role: 'oneshot',
      sessionInput: { cwd: '/tmp/cairn-oneshot', appendSystemPrompt: 'Return JSON only' },
      mcpServers: [{ name: 'cairn-host', command: 'node', args: [] }],
    });

    expect(prepared.effectiveMcpServers).toEqual([]);
    expect(prepared.sessionOptions.mcpServers).toBeUndefined();
    expect(prepared.sessionOptions.disallowedTools).toBeUndefined();
    expect(prepared.sessionOptions.appendSystemPrompt).toBe('Return JSON only');
    expect(prepared.toolPolicy.sessionDisallowedTools).toBeUndefined();
  });

  test('both adapter-lifecycle-open and oar-coordinator-runtime route through prepareRoleSessionOpen', () => {
    const adapterOpen = readFileSync(
      resolve(REPO_ROOT, 'packages/oar-runtime/src/engine/adapter-lifecycle-open.ts'),
      'utf8',
    );
    const coordRuntime = readFileSync(
      resolve(REPO_ROOT, 'apps/server/src/runtime/coordinator/oar-coordinator-runtime.ts'),
      'utf8',
    );

    expect(adapterOpen).toContain('prepareRoleSessionOpen(');
    expect(coordRuntime).toContain('prepareRoleSessionOpen(');
    expect(coordRuntime).not.toContain('oarSessionOptions(');
  });
});
