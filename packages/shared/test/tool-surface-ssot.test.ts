import { describe, expect, test } from 'vitest';
import * as shared from '../src/index.js';

describe('Tool Surface SSOT and unified watch tool', () => {
  test('TOOL_NAMES exposes watch and readAttachment and removes legacy wake and attachment aliases', () => {
    const names = shared.TOOL_NAMES as Record<string, string>;
    expect(names.watch).toBe('watch');
    expect(names.readAttachment).toBe('read_attachment');
    expect(names.attachment).toBeUndefined();
    expect(names.sendLater).toBeUndefined();
    expect(names.subscribePr).toBeUndefined();
    expect(names.watchUrl).toBeUndefined();
    expect(names.unwatchUrl).toBeUndefined();
  });

  test('exports layered Tool Surface SSOT registry and shared watch schema', () => {
    const mod = shared as Record<string, unknown>;
    expect(mod.L0_SHARED_TOOL_NAMES).toEqual([
      'ask_user',
      'watch',
      'read_attachment',
      'web_search',
      'web_fetch',
    ]);
    expect(Array.isArray(mod.COORDINATOR_CORE_TOOL_NAMES_SSOT)).toBe(true);
    expect(Array.isArray(mod.WORKER_CORE_TOOL_NAMES_SSOT)).toBe(true);
    expect(mod.WATCH_TOOL_INPUT_SCHEMA).toBeDefined();
    expect(mod.COORDINATOR_WATCH_TOOL_INPUT_SCHEMA).toBeDefined();
    expect(mod.READ_ATTACHMENT_TOOL_INPUT_SCHEMA).toBeDefined();

    const layerOf = mod.toolSurfaceLayerOf as (name: string) => string | null;
    expect(layerOf('ask_user')).toBe('L0_shared');
    expect(layerOf('watch')).toBe('L0_shared');
    expect(layerOf('read_attachment')).toBe('L0_shared');
    expect(layerOf('dispatch_task')).toBe('L1_coordinator');
    expect(layerOf('attach_file')).toBe('L1_worker');
    expect(layerOf('read_mention')).toBe('L1_worker');
    expect(layerOf('connector_github__list_issues')).toBe('L2_worker_mcp');

    const isCoordAllowed = mod.isCoordinatorToolAllowed as (name: string) => boolean;
    expect(isCoordAllowed('watch')).toBe(true);
    expect(isCoordAllowed('read_attachment')).toBe(true);
    expect(isCoordAllowed('attach_file')).toBe(false);
    expect(isCoordAllowed('read_mention')).toBe(false);
    expect(isCoordAllowed('connector_github__list_issues')).toBe(false);
  });

  test('classifyMcpToolCategory maps watch to wake and no longer relies on legacy wake names', () => {
    expect(shared.classifyMcpToolCategory('watch')).toBe('watch');
  });
});
