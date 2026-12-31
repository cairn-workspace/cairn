import { describe, expect, test } from 'vitest';
import {
  ACTION_PROPOSAL_TTL_MS,
  ACTION_SURFACES,
  actionByToolName,
  CHIEF_REMOTE_TOOLS,
  connectorActionEntry,
  connectorActionForId,
  MCP_TOOL_REGISTRY,
  OWNER_ONLY_EXCEPTION_IDS,
  projectArchiveAction,
  projectDeleteAction,
  projectUnarchiveAction,
  SLICE1_ACTIONS,
  todoDeleteAction,
} from '../src/index.js';

describe('slice 1 action registry', () => {
  test('owner-only exception list is exact and no surfaced entry is owner-only', () => {
    expect([...OWNER_ONLY_EXCEPTION_IDS]).toEqual([
      'set_secret',
      'delete_secrets',
      'merge_builds',
      'rest.eval-ruler',
    ]);
    expect(SLICE1_ACTIONS.filter((entry) => entry.class === 'owner-only')).toEqual([]);
    for (const entry of SLICE1_ACTIONS) {
      if (entry.class === 'owner-only') expect(entry.surfaces).toEqual([]);
    }
  });

  test('slice 1 entries are not offered on mcp or cli, and delete has no standing grant', () => {
    expect(SLICE1_ACTIONS.map((entry) => entry.surfaces)).toEqual([
      ['app', 'coordinator'],
      ['app', 'coordinator'],
      ['app', 'coordinator'],
      [],
    ]);
    expect(SLICE1_ACTIONS.map((entry) => entry.id)).not.toContain('settings.favorite-model.add');
    expect(projectDeleteAction.standingGrant).toBe(false);
    expect(projectDeleteAction.class).toBe('confirm-once');
    expect(projectDeleteAction.inverse).toBeNull();
    expect(ACTION_PROPOSAL_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(ACTION_SURFACES as readonly string[]).not.toContain('web');
    expect(ACTION_SURFACES).toEqual(['app', 'coordinator', 'mcp', 'cli']);
  });

  test('delete_project is absent from MCP_TOOL_REGISTRY and CHIEF_REMOTE_TOOLS', () => {
    expect(MCP_TOOL_REGISTRY.map((entry) => entry.name)).not.toContain('delete_project');
    expect(CHIEF_REMOTE_TOOLS.map((entry) => entry.name)).not.toContain('delete_project');
    expect(CHIEF_REMOTE_TOOLS.map((entry) => entry.name)).not.toContain('archive_project');
    expect(CHIEF_REMOTE_TOOLS.map((entry) => entry.name)).not.toContain('unarchive_project');
    expect(CHIEF_REMOTE_TOOLS.map((entry) => entry.name)).not.toContain('delete_tasks');
  });

  test('every slice 1 action forbids standing grants, resolves by tool name, and enforces delete output schema', () => {
    for (const entry of [
      projectArchiveAction,
      projectUnarchiveAction,
      projectDeleteAction,
      todoDeleteAction,
    ]) {
      expect(entry.standingGrant).toBe(false);
    }
    expect(actionByToolName('archive_project')).toBe(projectArchiveAction);
    expect(actionByToolName('unarchive_project')).toBe(projectUnarchiveAction);
    expect(actionByToolName('delete_project')).toBe(projectDeleteAction);
    expect(actionByToolName('delete_tasks')).toBe(todoDeleteAction);
    expect(actionByToolName('delete_todos')).toBeUndefined();
    expect(actionByToolName('nonexistent_tool')).toBeUndefined();

    expect(
      projectDeleteAction.outputSchema.safeParse({ projectId: 'proj-1', deleted: true }).success,
    ).toBe(true);
    expect(
      projectDeleteAction.outputSchema.safeParse({ projectId: 'proj-1', deleted: false }).success,
    ).toBe(false);
  });

  test('connector actions classify hints, disallow standing grants, and validate connector action ids', () => {
    const readOnly = connectorActionEntry('github', 'list_issues', { readOnlyHint: true });
    expect(readOnly.class).toBe('free');
    expect(readOnly.standingGrant).toBe(false);
    expect(readOnly.id).toBe('connector.github.list_issues');
    expect(readOnly.toolName).toBe('connector_github__list_issues');

    const destructive = connectorActionEntry('github', 'delete_repo', { destructiveHint: true });
    expect(destructive.class).toBe('submit');
    expect(destructive.standingGrant).toBe(false);

    const write = connectorActionEntry('github', 'create_issue', {
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(write.class).toBe('send');
    expect(connectorActionEntry('github', 'comment', undefined).class).toBe('send');

    const resolved = connectorActionForId('connector.github.create_issue');
    expect(resolved?.id).toBe('connector.github.create_issue');
    expect(resolved?.class).toBe('send');
    expect(resolved?.standingGrant).toBe(false);

    expect(connectorActionForId('project.archive')).toBeUndefined();
    expect(connectorActionForId('connector..tool')).toBeUndefined();
    expect(connectorActionForId('connector.github.')).toBeUndefined();
    expect(connectorActionForId('connector.nodot')).toBeUndefined();
  });
});
