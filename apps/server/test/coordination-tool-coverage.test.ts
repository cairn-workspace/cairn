import {
  COORDINATION_TOOL_REGISTRY,
  COORDINATOR_L1_TOOL_NAMES,
  coordinatorToolAlwaysLoad,
  HELPER_FAMILY_TOOL_NAMES,
  helperToolAlwaysLoad,
} from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { FORBIDDEN_COORDINATOR_TOOL_NAMES } from '../src/services/coordinator/agent-settings-control-plane.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0).reverse()) dispose();
});

describe('Single-source coordination tool registry coverage (#7973)', () => {
  test('declares unique tool entries per role, matches every mounted Coordinator built-in tier, and enforces L1 budgets', () => {
    const seenRoleKeys = new Set<string>();
    for (const spec of COORDINATION_TOOL_REGISTRY) {
      const key = `${spec.mountRole}:${spec.name}`;
      expect(seenRoleKeys.has(key), `duplicate registry entry ${key}`).toBe(false);
      seenRoleKeys.add(key);
    }

    const coordinatorSpecs = COORDINATION_TOOL_REGISTRY.filter(
      (spec) => spec.mountRole !== 'worker',
    );
    const coordinatorSpecByName = new Map(coordinatorSpecs.map((spec) => [spec.name, spec]));

    expect(COORDINATOR_L1_TOOL_NAMES).toEqual(COORDINATOR_CORE_TOOL_NAMES);
    expect(COORDINATOR_L1_TOOL_NAMES.length).toBe(14);
    expect(COORDINATOR_L1_TOOL_NAMES.length).toBeLessThanOrEqual(16);

    // Helper family split: 5 L1 + 3 L2 = 8 total
    const helperSpecs = COORDINATION_TOOL_REGISTRY.filter((spec) => spec.helperFamily === true);
    expect(helperSpecs.map((s) => s.name)).toEqual([...HELPER_FAMILY_TOOL_NAMES]);
    expect(
      helperSpecs
        .filter((s) => s.tier === 'L1')
        .map((s) => s.name)
        .sort(),
    ).toEqual([
      'call_helper',
      'list_helper_options',
      'list_helpers',
      'merge_helper',
      'wait_helpers',
    ]);
    expect(
      helperSpecs
        .filter((s) => s.tier === 'L2')
        .map((s) => s.name)
        .sort(),
    ).toEqual(['answer_helper', 'send_helper', 'stop_helper']);
    for (const spec of helperSpecs) {
      expect(helperToolAlwaysLoad(spec.name)).toBe(spec.tier === 'L1');
      expect(
        coordinatorSpecByName.has(spec.name),
        `helper tool ${spec.name} must never appear on Coordinator`,
      ).toBe(false);
    }

    // Boot a real server and verify EVERY mounted Coordinator built-in is declared in the registry with matching alwaysLoad
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const mounted = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      convHub: s.convHub,
      hub: s.hub,
      user: s.user,
      dataDir: s.dataDir,
      teamId: s.team.id,
      sessionId: 'coord-coverage-test',
      threadId: 'chief-coverage-test',
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
    });

    const mountedNames = new Set(mounted.map((t) => t.name));
    expect(mountedNames.size).toBe(mounted.length);
    for (const tool of mounted) {
      expect(FORBIDDEN_COORDINATOR_TOOL_NAMES.has(tool.name)).toBe(false);
      expect(tool.name).not.toBe('notify_owner');
      expect(tool.name).not.toBe('notify_user');
      const spec = coordinatorSpecByName.get(tool.name);
      expect(
        spec,
        `mounted Coordinator tool ${tool.name} must be declared in TOOL_REGISTRY`,
      ).toBeDefined();
      expect(tool.alwaysLoad, `${tool.name} alwaysLoad must match registry tier`).toBe(
        spec?.tier === 'L1',
      );
      expect(coordinatorToolAlwaysLoad(tool.name)).toBe(spec?.tier === 'L1');
    }

    // Every registered Coordinator spec must actually be mounted when default groups are active
    for (const spec of coordinatorSpecs) {
      expect(
        mountedNames.has(spec.name),
        `registered Coordinator tool ${spec.name} must be mounted by buildCoordinatorMcpTools`,
      ).toBe(true);
    }
  });
});
