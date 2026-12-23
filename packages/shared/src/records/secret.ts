import { z } from 'zod';
import { ENV_VAR_NAME_RE } from '../patterns.js';
import { WEB_BRAVE_KEY_SECRET, WEB_EXA_KEY_SECRET } from '../web-search.js';
import { recordId } from './common.js';

export const COMPOSIO_API_KEY_SECRET = 'composio.api-key';
export const COMPOSIO_SECRET_PREFIX = 'composio.';

export function isComposioSecretName(name: string): boolean {
  const folded = name
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .trim()
    .toLowerCase();
  return folded.startsWith(COMPOSIO_SECRET_PREFIX);
}

export const SECRET_DELIVERIES = ['plaintext', 'http'] as const;
export const secretDeliverySchema = z.enum(SECRET_DELIVERIES);
export type SecretDelivery = z.infer<typeof secretDeliverySchema>;

export const SECRET_KINDS = ['secret', 'env'] as const;
export const secretKindSchema = z.enum(SECRET_KINDS);
export type SecretKind = z.infer<typeof secretKindSchema>;

export const SECRET_NAME_MAX_CHARS = 128;
export const SECRET_DESCRIPTION_MAX_CHARS = 500;
export const SECRET_NAME_PATTERN = ENV_VAR_NAME_RE;
export const SECRET_NAME_RULE =
  'name must use capital letters, digits and _, not starting with a digit';
export const secretNameSchema = z
  .string()
  .max(SECRET_NAME_MAX_CHARS, `name must be at most ${SECRET_NAME_MAX_CHARS} characters`)
  .regex(SECRET_NAME_PATTERN, SECRET_NAME_RULE);
export const secretDescriptionSchema = z
  .string()
  .max(
    SECRET_DESCRIPTION_MAX_CHARS,
    `description must be at most ${SECRET_DESCRIPTION_MAX_CHARS} characters`,
  )
  .nullish();

export const RESERVED_SECRET_ENV_PREFIXES = ['CAIRN_', 'OTEL_'] as const;

export const RESERVED_SECRET_ENV_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'PWD',
  'OLDPWD',
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
  'BASH_ENV',
  'ENV',
  'IFS',
  'SSH_AUTH_SOCK',
  'OAR_SUBAGENT_DEPTH',
  'CLAUDECODE',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
]);

export function isReservedSecretEnvName(name: string): boolean {
  const upper = name.trim().toUpperCase();
  return (
    RESERVED_SECRET_ENV_NAMES.has(upper) ||
    RESERVED_SECRET_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

export const SECRET_TEMPLATE_SLOT = '{secret}';

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHARACTER = /\p{Cc}/u;
const IPV4_LITERAL = /^\d+(\.\d+){3}$/;
const FORBIDDEN_SECRET_HEADERS: readonly string[] = [
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
  'expect',
];

export function normalizeSecretOrigin(input: string): string | null {
  if (input.includes('*') || !URL.canParse(input)) return null;
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  if (url.port !== '' || url.hostname === '') return null;
  if (IPV4_LITERAL.test(url.hostname) || url.hostname.startsWith('[')) return null;
  const folded = input.toLowerCase();
  return folded === url.origin || folded === `${url.origin}:443` ? url.origin : null;
}

export function isSecretHeaderName(name: string): boolean {
  const folded = name.toLowerCase();
  return (
    HTTP_TOKEN.test(name) &&
    !FORBIDDEN_SECRET_HEADERS.includes(folded) &&
    !folded.startsWith('proxy-')
  );
}

export function isSecretHeaderTemplate(template: string): boolean {
  return template.split(SECRET_TEMPLATE_SLOT).length === 2 && !CONTROL_CHARACTER.test(template);
}

export function isHttpSecretValue(value: string): boolean {
  return value !== '' && !CONTROL_CHARACTER.test(value);
}

const CREDENTIAL_NAME =
  /SECRET|TOKEN|PRIVATE|APIKEY|BEARER|MNEMONIC|TOTP|AUTHORIZATION|(^|_)(PASS|CRED|CERT|PEM|SEED|SESSION|OTP)|(^|_)(KEYS?|PATS?|AUTH|PINS?)(_|$)/;

export function isCredentialSecretName(name: string): boolean {
  return CREDENTIAL_NAME.test(name);
}

export function isDaemonReadSecretName(name: string): boolean {
  return name === WEB_EXA_KEY_SECRET || name === WEB_BRAVE_KEY_SECRET || isComposioSecretName(name);
}

export const secretHttpPolicySchema = z.strictObject({
  origin: z
    .string()
    .refine(
      (value) => normalizeSecretOrigin(value) !== null,
      'origin must be https://host on port 443',
    ),
  header: z.string().refine(isSecretHeaderName, 'header cannot carry a secret'),
  template: z
    .string()
    .refine(
      isSecretHeaderTemplate,
      'template needs exactly one {secret} slot and no control characters',
    ),
});
export type SecretHttpPolicy = z.infer<typeof secretHttpPolicySchema>;

export const secretRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  projectId: recordId.nullable(),
  name: z.string(),
  description: z.string().nullable(),
  delivery: secretDeliverySchema.optional(),
  http: secretHttpPolicySchema.nullish(),
  policyRevision: z.number().int().positive().optional(),
  kind: secretKindSchema.optional(),
  updatedAt: z.number().int().nullish(),
});
export type SecretRecord = z.infer<typeof secretRecordSchema>;

export const secretListEntrySchema = secretRecordSchema.extend({
  value: z.string().optional(),
});
export type SecretListEntry = z.infer<typeof secretListEntrySchema>;

export const setSecretBodySchema = z.object({
  name: secretNameSchema,
  description: secretDescriptionSchema,
  value: z.string(),
  kind: secretKindSchema.optional(),
  projectId: recordId.nullish(),
  delivery: secretDeliverySchema.optional(),
  http: secretHttpPolicySchema.optional(),
});
export type SetSecretBody = z.infer<typeof setSecretBodySchema>;

export const SECRET_MIN_CLI_VERSION = '0.1.28';

export const secretAuditOutcomeSchema = z.enum(['granted', 'denied']);
export type SecretAuditOutcome = z.infer<typeof secretAuditOutcomeSchema>;

export const secretAuditRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  name: z.string(),
  sessionId: recordId,
  projectId: recordId.nullable(),
  machineId: recordId.nullable(),
  outcome: secretAuditOutcomeSchema,
  createdAt: z.number().int(),
});
export type SecretAuditRecord = z.infer<typeof secretAuditRecordSchema>;
