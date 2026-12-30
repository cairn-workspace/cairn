import type { HostToolDefinition } from '@cairn/oar-runtime';
import { helperToolAlwaysLoad } from '@cairn/shared';
import {
  DEFAULT_HELPER_WORKSPACE_MODE,
  type HelperCrewHostTarget,
  type HelperSendMode,
  type HelperWorkspaceMode,
} from './types.js';

function readOptionalString(
  args: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function readRequiredString(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = readOptionalString(args, key);
  if (value === undefined) throw new Error(`${key} must be a non-empty string`);
  return value;
}

export function buildHelperHostTools(manager: HelperCrewHostTarget): readonly HostToolDefinition[] {
  const tools: HostToolDefinition[] = [
    {
      name: 'list_helper_options',
      description:
        'List available runtimes and models from 常用模型 that can be spawned as helpers.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      invoke: async () => ({ options: await manager.listHelperOptions() }),
    },
    {
      name: 'call_helper',
      description: 'Spawn a depth-1 helper agent on this runner to handle a focused subtask.',
      inputSchema: {
        type: 'object',
        properties: {
          runtime: { type: 'string', minLength: 1 },
          task: { type: 'string', minLength: 1 },
          name: { type: 'string', minLength: 1 },
          model: { type: 'string', minLength: 1 },
          effort: { type: 'string', minLength: 1 },
          workspaceMode: {
            type: 'string',
            enum: ['shared', 'worktree'],
            default: DEFAULT_HELPER_WORKSPACE_MODE,
            description:
              'Defaults to "worktree" (isolated git worktree). Pass "shared" explicitly only for read-only review.',
          },
        },
        required: ['runtime', 'task'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const runtime = readRequiredString(args, 'runtime');
        const task = readRequiredString(args, 'task');
        const name = readOptionalString(args, 'name');
        const model = readOptionalString(args, 'model');
        const effort = readOptionalString(args, 'effort');
        const rawMode = args.workspaceMode;
        const workspaceMode: HelperWorkspaceMode | undefined =
          rawMode === 'shared' || rawMode === 'worktree' ? rawMode : undefined;
        return await manager.callHelper({
          runtime,
          task,
          ...(name !== undefined ? { name } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(workspaceMode !== undefined ? { workspaceMode } : {}),
        });
      },
    },
    {
      name: 'wait_helpers',
      description:
        'Wait synchronously for spawned helper(s) to finish and collect their text, outcome, sharedWrite, branch, headSha, and diffstat.',
      inputSchema: {
        type: 'object',
        properties: {
          helperIds: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
          },
          timeoutMs: { type: 'integer', minimum: 0, maximum: 600_000 },
        },
        additionalProperties: false,
      },
      invoke: async (args) => {
        const helperIds = Array.isArray(args.helperIds)
          ? args.helperIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
          : undefined;
        const timeoutMs =
          typeof args.timeoutMs === 'number' &&
          Number.isFinite(args.timeoutMs) &&
          args.timeoutMs >= 0
            ? Math.min(600_000, args.timeoutMs)
            : undefined;
        return await manager.waitHelpers(helperIds, timeoutMs);
      },
    },
    {
      name: 'send_helper',
      description: 'Send a follow-up, steer, or queued message to an existing helper.',
      inputSchema: {
        type: 'object',
        properties: {
          helperId: { type: 'string', minLength: 1 },
          message: { type: 'string', minLength: 1 },
          mode: { type: 'string', enum: ['followup', 'steer', 'queue'] },
        },
        required: ['helperId', 'message'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const helperId = readRequiredString(args, 'helperId');
        const message = readRequiredString(args, 'message');
        const rawMode = args.mode;
        const mode: HelperSendMode =
          rawMode === 'followup' || rawMode === 'steer' || rawMode === 'queue'
            ? rawMode
            : 'followup';
        return await manager.sendHelper(helperId, message, mode);
      },
    },
    {
      name: 'answer_helper',
      description: 'Answer a pending question from a helper so it can continue.',
      inputSchema: {
        type: 'object',
        properties: {
          helperId: { type: 'string', minLength: 1 },
          answer: { type: 'string', minLength: 1 },
        },
        required: ['helperId', 'answer'],
        additionalProperties: false,
      },
      invoke: async (args) =>
        await manager.answerHelper(
          readRequiredString(args, 'helperId'),
          readRequiredString(args, 'answer'),
        ),
    },
    {
      name: 'merge_helper',
      description:
        'Merge a worktree helper branch cleanly into the parent Worker local worktree only (never merges into main or pushes to a remote).',
      inputSchema: {
        type: 'object',
        properties: {
          helperId: { type: 'string', minLength: 1 },
          cleanup: { type: 'boolean' },
        },
        required: ['helperId'],
        additionalProperties: false,
      },
      invoke: async (args) =>
        await manager.mergeHelper(readRequiredString(args, 'helperId'), args.cleanup === true),
    },
    {
      name: 'stop_helper',
      description: 'Interrupt and close a running helper, optionally removing its worktree.',
      inputSchema: {
        type: 'object',
        properties: {
          helperId: { type: 'string', minLength: 1 },
          cleanupWorktree: { type: 'boolean' },
        },
        required: ['helperId'],
        additionalProperties: false,
      },
      invoke: async (args) =>
        await manager.stopHelper(
          readRequiredString(args, 'helperId'),
          args.cleanupWorktree === true,
        ),
    },
    {
      name: 'list_helpers',
      description: 'List all helpers spawned by this Worker session and their current state.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      invoke: () => ({ helpers: manager.listHelpers() }),
    },
  ];
  return tools.map((tool) => ({
    ...tool,
    alwaysLoad: helperToolAlwaysLoad(tool.name),
  }));
}
