import { z } from 'zod';
import { recordId } from '../records/common.js';
import type { RemoteToolDef } from './chief-tools.js';
import { TOOL_NAMES } from './tool-names.js';

export const CREATE_PROJECT_TOOL = TOOL_NAMES.createProject;
const NAME_LIMIT = 120;
const DESCRIPTION_LIMIT = 300;

export const CREATE_PROJECT_TOOL_DEF = {
  name: CREATE_PROJECT_TOOL,
  description:
    'Post a confirmation card in the chat asking the owner to approve creating a new project. Only accepts name and an optional short description; the owner can edit the name and optionally attach a GitHub repository or local folder on the card. Returns at once; you are woken when the owner creates the project or declines.',
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: `Proposed project name, at most ${NAME_LIMIT} characters.`,
      },
      description: {
        type: 'string',
        description: `Optional short summary of what this project is for, in the owner's language, at most ${DESCRIPTION_LIMIT} characters.`,
      },
    },
    required: ['name'],
  },
} satisfies RemoteToolDef;

export const projectCreateRequestParamsSchema = z.strictObject({
  name: z.string().trim().min(1).max(NAME_LIMIT),
  description: z.string().trim().min(1).max(DESCRIPTION_LIMIT).optional(),
});

const projectCreateCardContentSchema = z.object({
  kind: z.literal(CREATE_PROJECT_TOOL),
  requestId: z.string().min(1),
  status: z.enum(['waiting', 'created', 'declined']),
  proposedName: z.string(),
  description: z.string().optional(),
  created: z
    .object({
      projectId: recordId,
      projectName: z.string(),
      linked: z.object({ repoKind: z.enum(['github', 'local']), label: z.string() }).optional(),
    })
    .optional(),
  askedFor: z.array(z.string().min(1)),
  settledAt: z.number().int().optional(),
});
export type ProjectCreateCardContent = z.infer<typeof projectCreateCardContentSchema>;

export function projectCreateCardOf(content: unknown): ProjectCreateCardContent | null {
  let value = content;
  if (typeof content === 'string') {
    if (!content.startsWith('{')) return null;
    try {
      value = JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (
    !value ||
    typeof value !== 'object' ||
    (value as Record<string, unknown>).kind !== CREATE_PROJECT_TOOL
  ) {
    return null;
  }
  const parsed = projectCreateCardContentSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const githubRepoChoice = z.strictObject({
  repoKind: z.literal('github'),
  githubRepo: z.string().trim().min(1),
});
const localRepoChoice = z.strictObject({
  repoKind: z.literal('local'),
  localPath: z.string().trim().min(1),
  localMachineId: recordId.nullish(),
});

export const projectCreateAnswerSchema = z.discriminatedUnion('decision', [
  z.strictObject({
    decision: z.literal('create'),
    requestId: z.string().min(1),
    name: z.string().trim().min(1).max(NAME_LIMIT),
    repository: z.discriminatedUnion('repoKind', [githubRepoChoice, localRepoChoice]).optional(),
  }),
  z.strictObject({ decision: z.literal('cancel'), requestId: z.string().min(1) }),
]);
export type ProjectCreateAnswer = z.infer<typeof projectCreateAnswerSchema>;

export const PROJECT_CREATE_POSTED =
  'The confirmation card is in the conversation. Do not wait for it: go on with work that does not need this project, or end your turn. You are woken with the outcome when the owner creates the project or declines.';

export function projectCreateApproved(
  created: NonNullable<ProjectCreateCardContent['created']>,
  settingsUrl: string,
) {
  const repoSuffix =
    created.linked !== undefined
      ? ` linked to ${created.linked.label}`
      : ' without a linked repository';
  return `The owner created project "${created.projectName}" (id: ${created.projectId}${repoSuffix}, settings: ${settingsUrl}). Continue the work that needed it.`;
}

export function projectCreateDeclined(card: Pick<ProjectCreateCardContent, 'proposedName'>) {
  return `The owner chose not to create project "${card.proposedName}". Go on with what is possible without it or say what stays blocked, and do not ask again unless they bring it up.`;
}
