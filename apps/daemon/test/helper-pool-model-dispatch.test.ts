import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHomeAcpRuntime } from '@cairn/oar-runtime/acp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildHelperSpawnOptions,
  createHelperRuntimeRegistry,
  normalizeHelperTarget,
} from '../src/engine/oar/helper-crew/readonly-runtime.js';
import { HelperCrewManager } from '../src/engine/oar/helper-crew.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('helper pool model id normalization and runtime parity (#9059)', () => {
  it('strips redundant runtime prefix for single-provider pool model ids while preserving pi and opencode provider prefixes', () => {
    const codebuddyDeepseek = buildHelperSpawnOptions({
      input: {
        runtime: 'codebuddy',
        model: 'codebuddy/deepseek-v4.1-flash',
        task: 'probe',
      },
      workspaceMode: 'shared',
      targetCwd: '/tmp/repo',
      depth: 0,
      parentSessionId: 'parent-1',
    });
    expect(codebuddyDeepseek.runtime).toBe('codebuddy');
    expect(codebuddyDeepseek.model).toBe('deepseek-v4.1-flash');

    const codebuddyGlm = buildHelperSpawnOptions({
      input: {
        runtime: 'codebuddy',
        model: 'codebuddy/glm-5.3-flash',
        task: 'probe',
      },
      workspaceMode: 'shared',
      targetCwd: '/tmp/repo',
      depth: 0,
      parentSessionId: 'parent-1',
    });
    expect(codebuddyGlm.runtime).toBe('codebuddy');
    expect(codebuddyGlm.model).toBe('glm-5.3-flash');

    const opencodeModel = buildHelperSpawnOptions({
      input: {
        runtime: 'opencode',
        model: 'opencode/glm-4.7-free',
        task: 'probe',
      },
      workspaceMode: 'shared',
      targetCwd: '/tmp/repo',
      depth: 0,
      parentSessionId: 'parent-1',
    });
    expect(opencodeModel.runtime).toBe('opencode');
    expect(opencodeModel.model).toBe('opencode/glm-4.7-free');

    const piModel = buildHelperSpawnOptions({
      input: {
        runtime: 'pi',
        model: 'anthropic/claude-sonnet-4',
        task: 'probe',
      },
      workspaceMode: 'shared',
      targetCwd: '/tmp/repo',
      depth: 0,
      parentSessionId: 'parent-1',
    });
    expect(piModel.runtime).toBe('pi');
    expect(piModel.model).toBe('anthropic/claude-sonnet-4');
  });

  it('normalizes doubao and acp:doubao pool entries to acp runtime with doubao wire model', () => {
    expect(normalizeHelperTarget('doubao', 'acp:doubao/person-kimi-k3-2-flash')).toEqual({
      runtime: 'acp',
      model: 'doubao/person-kimi-k3-2-flash',
    });
    expect(normalizeHelperTarget('acp:doubao', 'acp:doubao/person-kimi-k3-2-flash')).toEqual({
      runtime: 'acp',
      model: 'doubao/person-kimi-k3-2-flash',
    });
    expect(normalizeHelperTarget('acp', 'acp:doubao/person-kimi-k3-2-flash')).toEqual({
      runtime: 'acp',
      model: 'doubao/person-kimi-k3-2-flash',
    });
    expect(normalizeHelperTarget('doubao', 'person-kimi-k3-2-flash')).toEqual({
      runtime: 'acp',
      model: 'doubao/person-kimi-k3-2-flash',
    });

    const spawnOpts = buildHelperSpawnOptions({
      input: {
        runtime: 'acp:doubao',
        model: 'acp:doubao/person-kimi-k3-2-flash',
        task: 'probe',
      },
      workspaceMode: 'shared',
      targetCwd: '/tmp/repo',
      depth: 0,
      parentSessionId: 'parent-1',
    });
    expect(spawnOpts.runtime).toBe('acp');
    expect(spawnOpts.model).toBe('doubao/person-kimi-k3-2-flash');
  });

  it('registers acp in createHelperRuntimeRegistry and ensures every listHelperOptions entry resolves in the same registry', async () => {
    const home = makeTempDir('cairn-helper-acp-');
    const registry = createHelperRuntimeRegistry(createHomeAcpRuntime(home, { autoDetect: false }));
    expect(registry.get('acp')).toBeDefined();
    expect(registry.get('codebuddy')).toBeDefined();

    const manager = new HelperCrewManager({
      parentSessionId: 'parent-1',
      parentCwd: home,
      subagentsOptions: { cwd: home, runtimes: registry },
      listOptions: () => [
        { runtime: 'codebuddy', available: true, models: ['codebuddy/deepseek-v4.1-flash'] },
        { runtime: 'doubao', available: true, models: ['acp:doubao/person-kimi-k3-2-flash'] },
        { runtime: 'nonexistent-runtime', available: true, models: ['foo'] },
      ],
    });
    try {
      const options = await manager.listHelperOptions();
      expect(options.map((opt) => opt.runtime)).toEqual(['codebuddy', 'acp']);
      for (const opt of options) {
        const target = normalizeHelperTarget(opt.runtime, opt.models?.[0]);
        expect(registry.get(target.runtime)).toBeDefined();
      }
    } finally {
      await manager.closeAll();
    }
  });
});
