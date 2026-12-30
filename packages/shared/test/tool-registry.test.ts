import { describe, expect, it } from 'vitest';
import {
  COORDINATION_TOOL_REGISTRY,
  COORDINATOR_L1_TOOL_NAMES,
  coordinatorToolAlwaysLoad,
  HELPER_FAMILY_TOOL_NAMES,
  helperToolAlwaysLoad,
} from '../src/coordination/tool-registry.js';
import { TOOL_NAMES } from '../src/protocol/tool-names.js';

const EXPECTED_COORDINATOR_L1: readonly string[] = [
  'reply_to_owner',
  'no_action_needed',
  TOOL_NAMES.askUser,
  TOOL_NAMES.dispatchTask,
  TOOL_NAMES.steerTask,
  TOOL_NAMES.inspectTask,
  TOOL_NAMES.listTasks,
  TOOL_NAMES.shipTask,
  TOOL_NAMES.stopTask,
  TOOL_NAMES.archiveTodos,
  TOOL_NAMES.requestSecret,
  TOOL_NAMES.requestCode,
  TOOL_NAMES.memorySearch,
  TOOL_NAMES.memoryWrite,
];

const EXPECTED_HELPER_L1: readonly string[] = [
  'list_helper_options',
  'call_helper',
  'wait_helpers',
  'merge_helper',
  'list_helpers',
];

const EXPECTED_HELPER_L2: readonly string[] = ['send_helper', 'answer_helper', 'stop_helper'];

const EXPECTED_HELPER_FAMILY: readonly string[] = [...EXPECTED_HELPER_L1, ...EXPECTED_HELPER_L2];

describe('COORDINATION_TOOL_REGISTRY', () => {
  it('assigns unique tool names and preserves curated Coordinator L1 order', () => {
    const names = COORDINATION_TOOL_REGISTRY.map((spec) => spec.name);
    expect(new Set(names).size).toBe(names.length);
    expect(COORDINATOR_L1_TOOL_NAMES).toEqual(EXPECTED_COORDINATOR_L1);
    expect(COORDINATOR_L1_TOOL_NAMES.indexOf(TOOL_NAMES.inspectTask)).toBe(
      COORDINATOR_L1_TOOL_NAMES.indexOf(TOOL_NAMES.listTasks) - 1,
    );
  });

  it('derives coordinatorToolAlwaysLoad strictly from non-worker L1 registry entries', () => {
    for (const name of EXPECTED_COORDINATOR_L1) {
      expect(coordinatorToolAlwaysLoad(name)).toBe(true);
    }
    const coordinatorL2Samples = [
      TOOL_NAMES.listModels,
      TOOL_NAMES.findThread,
      TOOL_NAMES.searchHistory,
      'get_settings_snapshot',
    ];
    for (const name of coordinatorL2Samples) {
      expect(coordinatorToolAlwaysLoad(name)).toBe(false);
    }
    for (const name of EXPECTED_HELPER_FAMILY) {
      expect(coordinatorToolAlwaysLoad(name)).toBe(false);
    }
    expect(coordinatorToolAlwaysLoad('unknown_tool')).toBe(false);
  });

  it('marks all 8 worker helper-management tools in HELPER_FAMILY_TOOL_NAMES', () => {
    expect(HELPER_FAMILY_TOOL_NAMES).toEqual(EXPECTED_HELPER_FAMILY);
    const helperSet = new Set(EXPECTED_HELPER_FAMILY);
    for (const spec of COORDINATION_TOOL_REGISTRY) {
      if (helperSet.has(spec.name)) {
        expect(spec.helperFamily).toBe(true);
        expect(spec.mountRole).toBe('worker');
      } else {
        expect(spec.helperFamily).toBeUndefined();
      }
    }
  });

  it('derives helperToolAlwaysLoad strictly from L1 helper-family entries', () => {
    for (const name of EXPECTED_HELPER_L1) {
      expect(helperToolAlwaysLoad(name)).toBe(true);
    }
    for (const name of EXPECTED_HELPER_L2) {
      expect(helperToolAlwaysLoad(name)).toBe(false);
    }
    for (const name of EXPECTED_COORDINATOR_L1) {
      expect(helperToolAlwaysLoad(name)).toBe(false);
    }
    expect(helperToolAlwaysLoad('unknown_tool')).toBe(false);
  });
});
