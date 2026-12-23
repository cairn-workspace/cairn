import { z } from 'zod';
import type { RemoteToolDef } from '../agent-backend.js';
import { PROJECT_REPO_KINDS } from '../records/project.js';
import { TOOL_NAMES } from './tool-names.js';
import { toolObjectSchema as obj, toolStringSchema as str } from './tool-parameters.js';

export const COORDINATOR_WORKSPACE_TOOL_NAMES = [
  TOOL_NAMES.bash,
  TOOL_NAMES.read,
  TOOL_NAMES.edit,
  TOOL_NAMES.write,
] as const;
export type CoordinatorWorkspaceTool = (typeof COORDINATOR_WORKSPACE_TOOL_NAMES)[number];

export function isCoordinatorWorkspaceTool(tool: string): tool is CoordinatorWorkspaceTool {
  return (COORDINATOR_WORKSPACE_TOOL_NAMES as readonly string[]).includes(tool);
}

export const coordinatorWorkspaceSchema = z.strictObject({
  conversationId: z.string().min(1).max(256),
  project: z
    .strictObject({
      id: z.string().min(1).max(256),
      repo: z
        .strictObject({
          kind: z.enum(PROJECT_REPO_KINDS),
          cloneUrl: z.string().max(4096),
          baseBranch: z.string().max(256).nullable().optional(),
        })
        .nullable(),
    })
    .optional(),
});
export type CoordinatorWorkspace = z.infer<typeof coordinatorWorkspaceSchema>;

const WHERE =
  "Runs in this conversation's working folder on the Cairn server. Relative paths start there.";

export const COORDINATOR_WORKSPACE_TOOLS: readonly RemoteToolDef[] = [
  {
    name: TOOL_NAMES.bash,
    description: `Run one bash command line and return its output and exit code, or pass cancelCallId to stop a command previously detached to the background. A slow command the user interrupts returns status "running_in_background" and keeps running; it wakes you when it finishes, fails or times out, and if the user asks to stop it, pass its backgroundCallId as cancelCallId. ${WHERE}`,
    parameters: obj({
      command: str('The command line to run with bash (omit when passing cancelCallId).'),
      timeoutMs: {
        type: 'integer',
        description: 'Optional timeout in milliseconds; defaults to five minutes.',
      },
      cancelCallId: str(
        'Optional backgroundCallId from a running_in_background result to cancel that background command.',
      ),
    }),
  },
  {
    name: TOOL_NAMES.read,
    description: `Read a text file, with line numbers, or a PNG, JPEG or WebP image up to about 3 MiB, which comes back as an image you can show the user with attach_file. ${WHERE}`,
    parameters: obj(
      {
        path: str('File path, relative to the working folder or absolute.'),
        offset: { type: 'integer', description: 'Optional first line to read, starting at 1.' },
        limit: { type: 'integer', description: 'Optional number of lines to read.' },
      },
      ['path'],
    ),
    replaySafe: true,
  },
  {
    name: TOOL_NAMES.edit,
    description: `Replace exact text in a file. Each oldText must occur exactly once in the file. ${WHERE} For changes that must land in a project repository branch or PR, use dispatch_task instead; use this tool only for temporary files, drafts, or non-repo work.`,
    parameters: obj(
      {
        path: str('File path, relative to the working folder or absolute.'),
        edits: {
          type: 'array',
          description: 'Replacements applied in order.',
          items: obj(
            {
              oldText: str('Exact text to replace, unique in the file.'),
              newText: str('Replacement text.'),
            },
            ['oldText', 'newText'],
          ),
        },
      },
      ['path', 'edits'],
    ),
  },
  {
    name: TOOL_NAMES.write,
    description: `Create or overwrite a file with the given content, creating parent folders. ${WHERE} For changes that must land in a project repository branch or PR, use dispatch_task instead; use this tool only for temporary files, drafts, or non-repo work.`,
    parameters: obj(
      {
        path: str('File path, relative to the working folder or absolute.'),
        content: str('The full file content.'),
      },
      ['path', 'content'],
    ),
  },
];
