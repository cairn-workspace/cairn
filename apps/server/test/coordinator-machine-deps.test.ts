import { describe, expect, test } from 'vitest';
import { coordinatorMachineDeps } from '../src/services/coordinator/coordinator-machine-deps.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';

registerChiefHarness();

describe('coordinatorMachineDeps', () => {
  test('carries box and deferred workspacesDir into the coordinator machine deps', () => {
    let workspace = '/first/workspaces';
    const deps = coordinatorMachineDeps({
      ...toolDeps(),
      workspacesDirOf: () => workspace,
    });
    expect(deps.box).toBe(H.s.secretBox);
    expect(deps.db).toBe(H.s.db);
    expect(deps.workspacesDir).toBe('/first/workspaces');
    workspace = '/second/workspaces';
    expect(deps.workspacesDir).toBe('/second/workspaces');
  });
});
