import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/protocol/tool-names.js';
import {
  COORDINATOR_CORE_TOOL_NAMES_SSOT,
  COORDINATOR_WATCH_TOOL_INPUT_SCHEMA,
  isCoordinatorToolAllowed,
  isWorkerToolAllowed,
  L0_SHARED_TOOL_NAMES,
  L1_COORDINATOR_CORE_TOOL_NAMES,
  L1_WORKER_CORE_TOOL_NAMES,
  READ_ATTACHMENT_TOOL_INPUT_SCHEMA,
  toolSurfaceLayerOf,
  WATCH_ACTIONS,
  WATCH_KINDS,
  WATCH_TOOL_INPUT_SCHEMA,
  WEB_FETCH_TOOL_INPUT_SCHEMA,
  WEB_SEARCH_TOOL_INPUT_SCHEMA,
  WORKER_CORE_TOOL_NAMES_SSOT,
} from '../src/tools/tool-surface.js';

describe('tool-surface classification and allowlists', () => {
  it('classifies L0 shared, L1 coordinator, L1 worker, L2 connector, and unknown tools', () => {
    for (const name of L0_SHARED_TOOL_NAMES) {
      expect(toolSurfaceLayerOf(name)).toBe('L0_shared');
    }

    expect(toolSurfaceLayerOf('connector_github_list_prs')).toBe('L2_worker_mcp');
    expect(toolSurfaceLayerOf('connector_')).toBe('L2_worker_mcp');

    for (const name of [
      ...L1_COORDINATOR_CORE_TOOL_NAMES,
      TOOL_NAMES.searchHistory,
      TOOL_NAMES.readHistory,
      TOOL_NAMES.cairnDocsSearch,
      'get_settings_snapshot',
      'reply',
      TOOL_NAMES.notifyUser,
    ]) {
      expect(toolSurfaceLayerOf(name)).toBe('L1_coordinator');
    }

    for (const name of [
      TOOL_NAMES.requestApproval,
      TOOL_NAMES.noActionNeeded,
      TOOL_NAMES.attachFile,
      TOOL_NAMES.readMention,
      TOOL_NAMES.getSecret,
      TOOL_NAMES.offerApp,
      TOOL_NAMES.messageCoordinator,
      TOOL_NAMES.callHelper,
      TOOL_NAMES.listHelpers,
      TOOL_NAMES.readHelper,
      'machine_exec',
      'browser_open',
    ]) {
      expect(toolSurfaceLayerOf(name)).toBe('L1_worker');
    }

    expect(toolSurfaceLayerOf('')).toBeNull();
    expect(toolSurfaceLayerOf('bash')).toBeNull();
    expect(toolSurfaceLayerOf('unknown_tool')).toBeNull();
  });

  it('enforces coordinator allowlist and blocks worker-only tools and prefixes', () => {
    expect(new Set(COORDINATOR_CORE_TOOL_NAMES_SSOT).size).toBe(
      COORDINATOR_CORE_TOOL_NAMES_SSOT.length,
    );
    for (const name of [
      ...L0_SHARED_TOOL_NAMES,
      ...COORDINATOR_CORE_TOOL_NAMES_SSOT,
      TOOL_NAMES.searchHistory,
      TOOL_NAMES.readHistory,
      TOOL_NAMES.cairnDocsSearch,
      'get_settings_snapshot',
      'reply',
      TOOL_NAMES.notifyUser,
    ]) {
      expect(isCoordinatorToolAllowed(name)).toBe(true);
    }

    for (const forbidden of [
      TOOL_NAMES.attachFile,
      TOOL_NAMES.readMention,
      TOOL_NAMES.offerApp,
      TOOL_NAMES.requestApproval,
      TOOL_NAMES.noActionNeeded,
      TOOL_NAMES.getSecret,
      TOOL_NAMES.messageCoordinator,
      TOOL_NAMES.callHelper,
      TOOL_NAMES.listHelpers,
      TOOL_NAMES.readHelper,
      'connector_slack_send',
      'machine_shell',
      'browser_click',
      '',
      'unknown',
    ]) {
      expect(isCoordinatorToolAllowed(forbidden)).toBe(false);
    }
  });

  it('enforces worker allowlist and blocks coordinator-only tools', () => {
    expect(new Set(WORKER_CORE_TOOL_NAMES_SSOT).size).toBe(WORKER_CORE_TOOL_NAMES_SSOT.length);
    for (const name of [
      ...L0_SHARED_TOOL_NAMES,
      ...L1_WORKER_CORE_TOOL_NAMES,
      ...WORKER_CORE_TOOL_NAMES_SSOT,
      TOOL_NAMES.messageTask,
      TOOL_NAMES.callHelper,
      TOOL_NAMES.listHelpers,
      TOOL_NAMES.readHelper,
      'connector_linear_get',
      'machine_read',
      'browser_snapshot',
    ]) {
      expect(isWorkerToolAllowed(name)).toBe(true);
    }

    for (const forbidden of [
      TOOL_NAMES.dispatchTask,
      TOOL_NAMES.inspectTask,
      TOOL_NAMES.listTasks,
      TOOL_NAMES.stopTask,
      TOOL_NAMES.shipTask,
      TOOL_NAMES.archiveTodos,
      TOOL_NAMES.listModels,
      TOOL_NAMES.listMachines,
      TOOL_NAMES.getRuntimeInfo,
      TOOL_NAMES.createProject,
      TOOL_NAMES.updateProject,
      TOOL_NAMES.requestSecret,
      TOOL_NAMES.requestCode,
      TOOL_NAMES.memorySearch,
      TOOL_NAMES.memoryWrite,
      TOOL_NAMES.automations,
      TOOL_NAMES.cairnDocsSearch,
      'get_settings_snapshot',
      'reply',
      TOOL_NAMES.notifyUser,
      '',
      'unknown',
    ]) {
      expect(isWorkerToolAllowed(forbidden)).toBe(false);
    }
  });

  it('keeps strict closed-object input schemas and coordinator-only watch fields', () => {
    expect(WATCH_ACTIONS).toEqual(['create', 'cancel']);
    expect(WATCH_KINDS).toEqual(['timer', 'pr', 'webhook']);

    for (const schema of [
      READ_ATTACHMENT_TOOL_INPUT_SCHEMA,
      WEB_SEARCH_TOOL_INPUT_SCHEMA,
      WEB_FETCH_TOOL_INPUT_SCHEMA,
      WATCH_TOOL_INPUT_SCHEMA,
      COORDINATOR_WATCH_TOOL_INPUT_SCHEMA,
    ]) {
      expect(schema.type).toBe('object');
      expect(schema.additionalProperties).toBe(false);
    }

    expect(READ_ATTACHMENT_TOOL_INPUT_SCHEMA.required).toEqual(['attachmentId']);
    expect(WEB_SEARCH_TOOL_INPUT_SCHEMA.required).toEqual(['query']);
    expect(WEB_FETCH_TOOL_INPUT_SCHEMA.required).toEqual(['url']);
    expect(WATCH_TOOL_INPUT_SCHEMA.required).toEqual(['action']);
    expect(COORDINATOR_WATCH_TOOL_INPUT_SCHEMA.required).toEqual(['action']);

    expect('targetThreadId' in WATCH_TOOL_INPUT_SCHEMA.properties).toBe(false);
    expect('taskId' in WATCH_TOOL_INPUT_SCHEMA.properties).toBe(false);
    expect('targetThreadId' in COORDINATOR_WATCH_TOOL_INPUT_SCHEMA.properties).toBe(true);
    expect('taskId' in COORDINATOR_WATCH_TOOL_INPUT_SCHEMA.properties).toBe(true);
  });
});
