import { z } from 'zod';
import { recordId } from '../records/common.js';
import type { RemoteToolDef } from './chief-tools.js';
import { TOOL_NAMES } from './tool-names.js';

export const REQUEST_CODE_TOOL = TOOL_NAMES.requestCode;
export const CODE_REQUEST_DESCRIPTION_MAX_CHARS = 300;

export const REQUEST_CODE_TOOL_DEF = {
  name: REQUEST_CODE_TOOL,
  description:
    'Post a card in the chat where the owner picks the folder or GitHub repository that holds the code of a project that has none linked. Use it when the work the owner asked for changes or reads existing code and its project has no repository, instead of asking for a path in chat or sending the owner to settings. Do not use it for work that needs no existing code (research, writing, a new small page or script): dispatch that directly, the project keeps its own folder for it. Returns at once; you are woken when the owner links the code or declines, then continue the work that needed it.',
  parameters: {
    type: 'object',
    properties: {
      projectId: { type: 'string', description: 'Id of the project that has no repository.' },
      description: {
        type: 'string',
        description: `What you will do once the code is linked, in the owner's language, at most ${CODE_REQUEST_DESCRIPTION_MAX_CHARS} characters.`,
      },
    },
    required: ['projectId', 'description'],
  },
} satisfies RemoteToolDef;

export const codeRequestParamsSchema = z.strictObject({
  projectId: recordId.min(1),
  description: z.string().trim().min(1).max(CODE_REQUEST_DESCRIPTION_MAX_CHARS),
});

export const codeCardContentSchema = z.object({
  kind: z.literal(REQUEST_CODE_TOOL),
  requestId: z.string().min(1),
  status: z.enum(['waiting', 'linked', 'declined']),
  projectId: recordId,
  projectName: z.string(),
  description: z.string(),
  linked: z.object({ repoKind: z.enum(['github', 'local']), label: z.string() }).optional(),
  askedFor: z.array(z.string().min(1)),
  settledAt: z.number().int().optional(),
});
export type CodeCardContent = z.infer<typeof codeCardContentSchema>;

export function codeCardOf(content: unknown): CodeCardContent | null {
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
    (value as Record<string, unknown>).kind !== REQUEST_CODE_TOOL
  ) {
    return null;
  }
  const card = codeCardContentSchema.safeParse(value);
  return card.success ? card.data : null;
}

export const codeRequestAnswerSchema = z.discriminatedUnion('decision', [
  z.strictObject({
    decision: z.literal('link'),
    requestId: z.string().min(1),
    repository: z.discriminatedUnion('repoKind', [
      z.strictObject({ repoKind: z.literal('github'), githubRepo: z.string().trim().min(1) }),
      z.strictObject({
        repoKind: z.literal('local'),
        localPath: z.string().trim().min(1),
        localMachineId: recordId.nullish(),
      }),
    ]),
  }),
  z.strictObject({ decision: z.literal('cancel'), requestId: z.string().min(1) }),
]);
export type CodeRequestAnswer = z.infer<typeof codeRequestAnswerSchema>;

export const CODE_REQUEST_POSTED =
  'The card is in the conversation. Do not wait for it: go on with work that does not need this code, or end your turn. You are woken with the outcome when the owner links the code or declines, however much later that is.';

export function codeRequestLinked(card: Pick<CodeCardContent, 'projectName'>, label: string) {
  return `The owner linked ${label} to the project "${card.projectName}". Continue the work that needed it: tasks you dispatch in this project now get this code.`;
}

export function codeRequestDeclined(card: Pick<CodeCardContent, 'projectName'>) {
  return `The owner chose not to link code to the project "${card.projectName}" now. Go on with what is possible without it or say what stays blocked, and do not ask again unless they bring it up.`;
}
