import { z } from 'zod';
import { recordId } from '../records/common.js';
import { TOOL_NAMES } from './tool-names.js';

export const CREATE_PROJECT_TOOL = TOOL_NAMES.createProject;
export const PROJECT_CREATE_NAME_MAX_CHARS = 120;
export const PROJECT_CREATE_DESCRIPTION_MAX_CHARS = 300;

export const projectCreateRequestParamsSchema = z.strictObject({
  name: z.string().trim().min(1).max(PROJECT_CREATE_NAME_MAX_CHARS),
  description: z.string().trim().max(PROJECT_CREATE_DESCRIPTION_MAX_CHARS).optional(),
});

export const createProjectCardContentSchema = z.object({
  kind: z.literal(CREATE_PROJECT_TOOL),
  requestId: z.string().min(1),
  status: z.enum(['waiting', 'created', 'declined']),
  suggestedName: z.string().min(1),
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
export type CreateProjectCardContent = z.infer<typeof createProjectCardContentSchema>;

export function createProjectCardOf(content: unknown): CreateProjectCardContent | null {
  let value = content;
  if (typeof content === 'string') {
    if (!content.startsWith('{')) return null;
    try {
      value = JSON.parse(content);
    } catch {
      return null;
    }
  }
  const card = createProjectCardContentSchema.safeParse(value);
  return card.success ? card.data : null;
}

export const projectCreateRequestAnswerSchema = z.discriminatedUnion('decision', [
  z.strictObject({
    decision: z.literal('create'),
    requestId: z.string().min(1),
    name: z.string().trim().min(1).max(PROJECT_CREATE_NAME_MAX_CHARS),
    repository: z
      .discriminatedUnion('repoKind', [
        z.strictObject({ repoKind: z.literal('github'), githubRepo: z.string().trim().min(1) }),
        z.strictObject({
          repoKind: z.literal('local'),
          localPath: z.string().trim().min(1),
          localMachineId: recordId.nullish(),
        }),
      ])
      .optional(),
  }),
  z.strictObject({ decision: z.literal('cancel'), requestId: z.string().min(1) }),
]);
export type ProjectCreateRequestAnswer = z.infer<typeof projectCreateRequestAnswerSchema>;

export const PROJECT_CREATE_REQUEST_POSTED =
  'A confirmation card has been posted in the conversation so the owner can approve, rename, or optionally attach code to the project. No project was created yet. Do not retry create_project; wait for the owner to respond and end your turn.';

export function projectCreateRequestCreated(
  projectId: string,
  projectName: string,
  linkedLabel?: string,
) {
  const repoNote = linkedLabel ? ` with ${linkedLabel} linked` : '';
  return `The owner approved creating the project "${projectName}" (projectId=${projectId})${repoNote}. Continue the work that needed this project.`;
}

export function projectCreateRequestDeclined(suggestedName: string) {
  return `The owner chose not to create the project "${suggestedName}" now. Go on without creating a project or explain what stays blocked, and do not ask again unless they bring it up.`;
}
