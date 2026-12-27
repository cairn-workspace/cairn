import { z } from 'zod';
import { recordId } from '../records/common.js';
import { secretNameSchema } from '../records/secret.js';
import { WEB_SEARCH_SECRET_NAMES, webProviderSchema } from '../web-search.js';
import type { RemoteToolDef } from './chief-tools.js';
import { TOOL_NAMES } from './tool-names.js';

export const REQUEST_SECRET_TOOL = TOOL_NAMES.requestSecret;
export const SECRET_REQUEST_SCOPES = ['team', 'project'] as const;
export const SECRET_REQUEST_DESCRIPTION_MAX_CHARS = 300;
export const SECRET_REQUEST_VALUE_MAX_CHARS = 4096;

const CONTROL_CHARACTER = /\p{Cc}/u;

export const REQUEST_SECRET_TOOL_DEF = {
  name: REQUEST_SECRET_TOOL,
  description: `Post a secret card in the chat so the owner pastes a value only they have (an API key, a license, a token) straight into the Cairn secret store. You never see the value: the result says only whether it was saved. Use it instead of asking for the value in chat, putting it in set_secret, or sending the owner to settings. Returns at once; you are woken when the owner saves or declines, then continue the work that needed it (for example retry the call that asked for it). For web search use the key names Cairn already knows (${Object.values(WEB_SEARCH_SECRET_NAMES).join(', ')}) with scope team: the key is tested before it is kept, and searches use it from then on.`,
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Secret name, an env var name: capital letters, digits and _.',
      },
      scope: {
        type: 'string',
        description: `One of ${SECRET_REQUEST_SCOPES.join(', ')}. team: every project can use it. project: only the project in projectId.`,
      },
      projectId: { type: 'string', description: 'Project id; required when scope is project.' },
      description: {
        type: 'string',
        description: `What the secret is for and where the owner gets it, in the owner's language, at most ${SECRET_REQUEST_DESCRIPTION_MAX_CHARS} characters.`,
      },
    },
    required: ['name', 'scope', 'description'],
  },
} satisfies RemoteToolDef;

export const secretRequestParamsSchema = z
  .strictObject({
    name: secretNameSchema,
    scope: z.enum(SECRET_REQUEST_SCOPES),
    projectId: recordId.optional(),
    description: z.string().trim().min(1).max(SECRET_REQUEST_DESCRIPTION_MAX_CHARS),
  })
  .refine((params) => (params.scope === 'project') === (params.projectId !== undefined), {
    message: 'projectId is required for scope project and not allowed for scope team',
  });
export type SecretRequestParams = z.infer<typeof secretRequestParamsSchema>;

export const secretCardContentSchema = z.object({
  kind: z.literal(REQUEST_SECRET_TOOL),
  requestId: z.string().min(1),
  status: z.enum(['waiting', 'saved', 'declined']),
  name: secretNameSchema,
  label: z.string().min(1),
  projectId: recordId.nullable(),
  description: z.string(),
  engine: webProviderSchema.optional(),
  check: z
    .union([
      z.object({ ok: z.literal(true), latencyMs: z.number().int().nonnegative() }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ])
    .optional(),
  askedFor: z.array(z.string().min(1)),
  settledAt: z.number().int().optional(),
});
export type SecretCardContent = z.infer<typeof secretCardContentSchema>;

export function secretCardOf(content: unknown): SecretCardContent | null {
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
    (value as Record<string, unknown>).kind !== REQUEST_SECRET_TOOL
  ) {
    return null;
  }
  const card = secretCardContentSchema.safeParse(value);
  return card.success ? card.data : null;
}

export const secretRequestAnswerSchema = z.discriminatedUnion('decision', [
  z.strictObject({
    decision: z.literal('save'),
    requestId: z.string().min(1),
    value: z
      .string()
      .trim()
      .min(1, 'the value is empty')
      .max(
        SECRET_REQUEST_VALUE_MAX_CHARS,
        `the value is longer than ${SECRET_REQUEST_VALUE_MAX_CHARS} characters`,
      )
      .refine((value) => !CONTROL_CHARACTER.test(value), 'the value holds a control character'),
  }),
  z.strictObject({ decision: z.literal('cancel'), requestId: z.string().min(1) }),
]);
export type SecretRequestAnswer = z.infer<typeof secretRequestAnswerSchema>;

export const secretRequestAnsweredSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('settled'), card: secretCardContentSchema }),
  z.strictObject({ outcome: z.literal('rejected'), error: z.string() }),
]);
export type SecretRequestAnswered = z.infer<typeof secretRequestAnsweredSchema>;

export const SECRET_REQUEST_POSTED =
  'The card is in the conversation. Do not wait for it: go on with work that does not need this secret, or end your turn. You are woken with the outcome when the owner saves or declines, however much later that is.';

export function secretRequestSaved(name: string, scope: 'team' | 'project'): string {
  return `The owner saved ${name} as a ${scope} secret. Continue the work that needed it; you never see the value.`;
}

export function secretRequestDeclined(name: string): string {
  return `The owner chose not to provide ${name}. Tell the owner what stays blocked without it, and do not ask for it again unless they bring it up.`;
}
