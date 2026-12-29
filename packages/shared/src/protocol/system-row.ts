import { z } from 'zod';
import { stripAnsiEscapes } from '../tools/ansi.js';
import {
  LEGACY_CLOSE_PAREN,
  LEGACY_CREDENTIAL,
  LEGACY_ETC_SUFFIX,
  LEGACY_FAILURE_FILES_LABEL,
  LEGACY_FAILURE_HEAD,
  LEGACY_FAILURE_LABELS,
  LEGACY_FAILURE_NO_CHANGES,
  LEGACY_FAILURE_PR_LABEL,
  LEGACY_FAILURE_REASON_LABEL,
  LEGACY_FILE_COUNT_RE,
  LEGACY_FILES_LINE,
  LEGACY_LIST_SEPARATOR,
  LEGACY_OPEN_PAREN,
  LEGACY_REWORK_REASON,
} from '../tools/chinese-detection-patterns.js';
import type { GitCredentialSource } from '../tools/git-ops.js';
import { lastLineStart } from '../tools/linear-text.js';
import { redactSecrets } from '../tools/secret-redaction.js';
import type { WorkspaceHookNoteData } from './executor.js';
import {
  type RetryFailureClass,
  type RetryReasonCode,
  type StepFailureDetail,
  stepFailureDetailSchema,
} from './task-failure.js';
import { retryFailureClassSchema, retryReasonCodeSchema } from './todo.js';

export const WORKSPACE_HOOK_ROW_KIND = 'workspace-hook';
export const GIT_CREDENTIAL_ROW_KIND = 'git-credential-source';
export const BUILD_FAILURE_ROW_KIND = 'build-failure';
export const AUTOMATIC_RETRY_ROW_KIND = 'automatic-retry';
export const COMPACTION_BOUNDARY_ROW_KIND = 'compaction-boundary';
const AUTOMATIC_RETRY_PRIOR_ERROR_MAX_CHARS = 400;

const workspaceHookRowSchema = z.object({
  kind: z.literal(WORKSPACE_HOOK_ROW_KIND),
  name: z.string(),
  status: z.enum(['ok', 'failed', 'timeout']),
  exitCode: z.number().int().nullable(),
  ms: z.number().nonnegative(),
  output: z.string(),
  omittedChars: z.number().int().nonnegative(),
});

const gitCredentialRowSchema = z.object({
  kind: z.literal(GIT_CREDENTIAL_ROW_KIND),
  source: z.enum(['integration', 'machine']),
});

const buildFailureRowSchema = z.object({
  kind: z.literal(BUILD_FAILURE_ROW_KIND),
  reason: z.string(),
  files: z.array(z.string()).nullable(),
  fileCount: z.number().int().nonnegative().nullable(),
  commits: z.array(z.string()),
  pr: z.object({ number: z.number().int(), url: z.string().nullable() }).nullable(),
  autoRetry: z.boolean().optional(),
});

const automaticRetryRowSchema = z.object({
  kind: z.literal(AUTOMATIC_RETRY_ROW_KIND),
  attempt: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive().nullable(),
  reasonCode: retryReasonCodeSchema,
  failureClass: retryFailureClassSchema,
  detail: stepFailureDetailSchema.nullable(),
  priorError: z.string().max(AUTOMATIC_RETRY_PRIOR_ERROR_MAX_CHARS).nullable(),
});

const compactionBoundaryRowSchema = z.object({
  kind: z.literal(COMPACTION_BOUNDARY_ROW_KIND),
  trigger: z.enum(['auto', 'manual']).optional(),
  preTokens: z.number().int().nonnegative().optional(),
});

const systemRowSchema = z.discriminatedUnion('kind', [
  workspaceHookRowSchema,
  gitCredentialRowSchema,
  buildFailureRowSchema,
  automaticRetryRowSchema,
  compactionBoundaryRowSchema,
]);

export type WorkspaceHookRow = z.infer<typeof workspaceHookRowSchema>;
export type GitCredentialRow = z.infer<typeof gitCredentialRowSchema>;
export type BuildFailureRow = z.infer<typeof buildFailureRowSchema>;
export type AutomaticRetryRow = z.infer<typeof automaticRetryRowSchema>;
export type CompactionBoundaryRow = z.infer<typeof compactionBoundaryRowSchema>;
export type SystemRow = z.infer<typeof systemRowSchema>;

function sanitizePriorError(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const cleaned = String(redactSecrets(stripAnsiEscapes(raw)).value).trim();
  if (cleaned === '') return null;
  if (cleaned.length <= AUTOMATIC_RETRY_PRIOR_ERROR_MAX_CHARS) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length > AUTOMATIC_RETRY_PRIOR_ERROR_MAX_CHARS - 1) break;
    out += ch;
  }
  return `${out}…`;
}

export function automaticRetryRowContent(args: {
  attempt: number;
  maxAttempts: number | null;
  reasonCode: RetryReasonCode;
  failureClass: RetryFailureClass;
  detail?: StepFailureDetail | null;
  priorError?: string | null;
}): string {
  const row: AutomaticRetryRow = {
    kind: AUTOMATIC_RETRY_ROW_KIND,
    attempt: args.attempt,
    maxAttempts: args.maxAttempts,
    reasonCode: args.reasonCode,
    failureClass: args.failureClass,
    detail: args.detail ?? null,
    priorError: sanitizePriorError(args.priorError),
  };
  return JSON.stringify(row);
}

export function workspaceHookRowContent(hook: WorkspaceHookNoteData, output = hook.output): string {
  const row: WorkspaceHookRow = {
    kind: WORKSPACE_HOOK_ROW_KIND,
    name: hook.name,
    status: hook.status,
    exitCode: hook.exitCode,
    ms: hook.ms,
    output: output.trimEnd(),
    omittedChars: Math.max(0, hook.totalChars - hook.output.length),
  };
  return JSON.stringify(row);
}

export function gitCredentialRowContent(source: GitCredentialSource): string {
  const row: GitCredentialRow = { kind: GIT_CREDENTIAL_ROW_KIND, source };
  return JSON.stringify(row);
}

export function buildFailureRowContent(args: {
  reason: string;
  commits?: readonly string[];
  files?: readonly string[];
  pr: { number: number; url: string | null } | null;
  autoRetry?: boolean;
}): string {
  const row: BuildFailureRow = {
    kind: BUILD_FAILURE_ROW_KIND,
    reason: args.reason,
    files: args.files === undefined ? null : [...args.files],
    fileCount: args.files === undefined ? null : args.files.length,
    commits: [...(args.commits ?? [])],
    pr: args.pr,
    ...(args.autoRetry === true ? { autoRetry: true } : {}),
  };
  return JSON.stringify(row);
}

export function failureReasonKey(reason: string): string {
  return stripAnsiEscapes(reason).trim();
}

const LEGACY_HOOK =
  /^\.agents\/(\S+) hook (?:ok \((\d+)ms\)|timed out after (\d+)s[^\n]*|failed \(exit (-?\d+|null)\))(?:\n([\s\S]*))?$/;
const LEGACY_RETRY_COUNTS = /^Automatic retry (\d+)\/(\d+)$/;
const LEGACY_RETRY_COUNT = /^Automatic retry (\d+)$/;

function legacyFailureField(text: string, label: string): string | null {
  const start = text.indexOf(`\n- ${label}`);
  if (start < 0) return null;
  const from = start + label.length + 3;
  const ends = LEGACY_FAILURE_LABELS.filter((other) => other !== label)
    .map((other) => text.indexOf(`\n- ${other}`, from))
    .filter((at) => at >= 0);
  return text.slice(from, ends.length > 0 ? Math.min(...ends) : undefined).trim();
}

function legacyListedFiles(field: string): string[] | undefined {
  if (!field.endsWith(LEGACY_CLOSE_PAREN)) return undefined;
  const body = field.slice(0, -LEGACY_CLOSE_PAREN.length);
  const open = body.indexOf(LEGACY_OPEN_PAREN, lastLineStart(body));
  if (open < 0) return undefined;
  const listed = body.slice(open + 1);
  return (
    listed.endsWith(LEGACY_ETC_SUFFIX) ? listed.slice(0, -LEGACY_ETC_SUFFIX.length) : listed
  ).split(LEGACY_LIST_SEPARATOR);
}

function legacySystemRow(text: string): SystemRow | null {
  const hook = LEGACY_HOOK.exec(text);
  if (hook !== null) {
    const exit = hook[4];
    return {
      kind: WORKSPACE_HOOK_ROW_KIND,
      name: hook[1] ?? '',
      status: hook[2] !== undefined ? 'ok' : hook[3] !== undefined ? 'timeout' : 'failed',
      exitCode:
        hook[2] !== undefined ? 0 : exit !== undefined && exit !== 'null' ? Number(exit) : null,
      ms:
        hook[2] !== undefined
          ? Number(hook[2])
          : hook[3] !== undefined
            ? Number(hook[3]) * 1000
            : 0,
      output: (hook[5] ?? '').trimEnd(),
      omittedChars: 0,
    };
  }
  const credential = LEGACY_CREDENTIAL.exec(text);
  if (credential !== null) {
    return { kind: GIT_CREDENTIAL_ROW_KIND, source: credential[1] as GitCredentialSource };
  }
  if (text.startsWith(LEGACY_FAILURE_HEAD)) {
    const files = legacyFailureField(text, LEGACY_FAILURE_FILES_LABEL);
    const fileList = files === null ? null : legacyListedFiles(files);
    const unrecorded = files === null || files === LEGACY_FAILURE_NO_CHANGES;
    const pr = /^#(\d+)(?: (\S+))?$/.exec(legacyFailureField(text, LEGACY_FAILURE_PR_LABEL) ?? '');
    return {
      kind: BUILD_FAILURE_ROW_KIND,
      reason: legacyFailureField(text, LEGACY_FAILURE_REASON_LABEL) ?? '',
      files: unrecorded ? null : (fileList ?? []),
      fileCount: unrecorded ? null : Number(LEGACY_FILE_COUNT_RE.exec(files)?.[1] ?? 0),
      commits: text
        .slice(Math.max(0, text.indexOf(LEGACY_FILES_LINE)))
        .split('\n')
        .filter((line) => line.startsWith('- Commit: '))
        .map((line) => line.slice('- Commit: '.length).trim()),
      pr: pr === null ? null : { number: Number(pr[1]), url: pr[2] ?? null },
    };
  }
  if (text === 'Automatic retry after rate limit') {
    return {
      kind: AUTOMATIC_RETRY_ROW_KIND,
      attempt: 0,
      maxAttempts: null,
      reasonCode: 'rate_limit',
      failureClass: 'rate_limit',
      detail: null,
      priorError: null,
    };
  }
  const retryCounts = LEGACY_RETRY_COUNTS.exec(text);
  if (retryCounts !== null) {
    return {
      kind: AUTOMATIC_RETRY_ROW_KIND,
      attempt: Number(retryCounts[1]),
      maxAttempts: Number(retryCounts[2]),
      reasonCode: 'unknown',
      failureClass: 'unknown',
      detail: null,
      priorError: null,
    };
  }
  const retryCount = LEGACY_RETRY_COUNT.exec(text);
  if (retryCount !== null) {
    return {
      kind: AUTOMATIC_RETRY_ROW_KIND,
      attempt: Number(retryCount[1]),
      maxAttempts: null,
      reasonCode: 'unknown',
      failureClass: 'transient',
      detail: null,
      priorError: null,
    };
  }
  return null;
}

export function systemRowOf(content: unknown): SystemRow | null {
  if (typeof content !== 'string') return null;
  if (content.startsWith('{')) {
    try {
      const parsed = systemRowSchema.safeParse(JSON.parse(content));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
  return legacySystemRow(content);
}

export function reworkNoteWithoutReason(text: string): string {
  const at = text.indexOf(LEGACY_REWORK_REASON);
  return at < 0 ? text : text.slice(0, at);
}
