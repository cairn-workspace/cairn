import {
  redactSecrets,
  type StreamRecord,
  type VerificationCheck,
  type VerificationSummary,
} from '@cairn/shared';
import {
  firstNumberField,
  firstStringField,
  type PlainObject,
  plainObject,
} from './run-timeline.js';
import {
  toolArgumentsOfPayload,
  toolNameOfPayload,
  toolOutputOfPayload,
} from './run-timeline-shared.js';

export const VERIFICATION_COMMAND_MAX_CHARS = 160;
export const VERIFICATION_CHECKS_MAX = 20;

const VERIFICATION_CMD_RE =
  /(?:^|[;&|]\s*|\s)(?:(?:pnpm|npm|yarn|bun)(?:\s+--?[a-z-]+(?:\s+\S+)?)*\s+(?:run\s+)?(?:test|vitest|jest|build|typecheck|check|lint|verify)|vitest\b|jest\b|mocha\b|pytest\b|node\s+--test\b|tsx\s+--test\b|tsc\b|biome\s+(?:check|lint)\b|eslint\b|cargo\s+(?:test|check|clippy|build)\b|go\s+(?:test|vet|build)\b|nsh\s+(?:check|test|build)\b|make\s+(?:test|check|lint|verify)\b)/i;

const EXIT_CODE_TEXT_PATTERNS = [
  /\bexited with code (-?\d+)\b/i,
  /\bexit(?:ed)?[\s_-]?code[:=\s]+(-?\d+)\b/i,
  /\bEXIT_CODE=(-?\d+)\b/,
] as const;

export function isVerificationCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === '') return false;
  return VERIFICATION_CMD_RE.test(trimmed);
}

function parseExitCodeFromText(text: string): number | null {
  for (const re of EXIT_CODE_TEXT_PATTERNS) {
    const match = re.exec(text);
    if (match?.[1] !== undefined) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isInteger(parsed)) return parsed;
    }
  }
  return null;
}

function extractIntegerField(obj: PlainObject): number | null {
  const num = firstNumberField(obj, ['exitCode', 'exit_code', 'code']);
  if (num !== null && Number.isInteger(num)) return num;
  return null;
}

/**
 * Extract an explicit integer exit code from a tool stream record payload.
 * Never fabricates a numeric exit code when none is present in the record.
 */
export function extractExitCode(payload: PlainObject): number | null {
  const direct = extractIntegerField(payload);
  if (direct !== null) return direct;

  for (const key of ['result', 'output', 'response', 'metadata']) {
    const nested = plainObject(payload[key]);
    if (nested !== null) {
      const nestedCode = extractIntegerField(nested);
      if (nestedCode !== null) return nestedCode;
    }
  }

  const output = toolOutputOfPayload(payload);
  if (typeof output === 'string') {
    const fromOutput = parseExitCodeFromText(output);
    if (fromOutput !== null) return fromOutput;
  }
  if (typeof payload.error === 'string') {
    const fromError = parseExitCodeFromText(payload.error);
    if (fromError !== null) return fromError;
  }
  return null;
}

function extractCommandText(args: unknown): string | null {
  const obj = plainObject(args);
  if (obj === null) return null;
  return firstStringField(obj, ['command', 'cmd', 'CommandLine', 'script']);
}

function sanitizeAndClipCommand(command: string): string {
  const redacted = String(redactSecrets(command).value ?? '');
  const singleLine = redacted.replace(/\s+/g, ' ').trim();
  const chars = Array.from(singleLine);
  if (chars.length <= VERIFICATION_COMMAND_MAX_CHARS) return singleLine;
  return `${chars.slice(0, VERIFICATION_COMMAND_MAX_CHARS).join('')}…`;
}

function statusOfExitCode(exitCode: number | null): VerificationCheck['status'] {
  if (exitCode === 0) return 'passed';
  if (exitCode !== null) return 'failed';
  return 'unknown';
}

export function extractVerificationSummary(records: readonly StreamRecord[]): VerificationSummary {
  const openByCallId = new Map<string, { command: string; toolName: string; at: number }>();
  const rawChecks: VerificationCheck[] = [];

  for (const record of records) {
    if (record.kind !== 'tool') continue;
    const payload = plainObject(record.payload);
    if (payload === null) continue;
    const callId =
      firstStringField(payload, ['callId', 'call_id', 'id']) ??
      `${record.sessionId}:${record.globalSeq}`;
    const stage = firstStringField(payload, ['stage']);
    const args = toolArgumentsOfPayload(payload);
    const command = extractCommandText(args);
    const toolName = toolNameOfPayload(payload);
    const ended =
      stage === 'ended' ||
      payload.result === 'ok' ||
      payload.result === 'failed' ||
      (stage === null && toolOutputOfPayload(payload) !== null) ||
      extractIntegerField(payload) !== null;

    if (!ended) {
      if (command !== null && isVerificationCommand(command)) {
        openByCallId.set(callId, { command, toolName, at: record.at });
      }
      continue;
    }

    const pending = openByCallId.get(callId);
    const effectiveCommand = command ?? pending?.command ?? null;
    if (pending !== undefined) openByCallId.delete(callId);
    if (effectiveCommand === null || !isVerificationCommand(effectiveCommand)) continue;

    const exitCode = extractExitCode(payload);
    rawChecks.push({
      command: sanitizeAndClipCommand(effectiveCommand),
      exitCode,
      status: statusOfExitCode(exitCode),
      at: pending?.at ?? record.at,
      toolName: toolName === 'tool' && pending ? pending.toolName : toolName,
    });
  }

  for (const pending of openByCallId.values()) {
    rawChecks.push({
      command: sanitizeAndClipCommand(pending.command),
      exitCode: null,
      status: 'unknown',
      at: pending.at,
      toolName: pending.toolName,
    });
  }

  const truncated = rawChecks.length > VERIFICATION_CHECKS_MAX;
  const checks = truncated ? rawChecks.slice(0, VERIFICATION_CHECKS_MAX) : rawChecks;
  let passed = 0;
  let failed = 0;
  let unknown = 0;
  for (const check of checks) {
    if (check.status === 'passed') passed += 1;
    else if (check.status === 'failed') failed += 1;
    else unknown += 1;
  }

  return {
    checks,
    total: checks.length,
    passed,
    failed,
    unknown,
    truncated,
  };
}

export function formatVerificationEvidenceLine(
  summary: VerificationSummary | null | undefined,
): string | null {
  if (!summary || summary.total === 0) return null;
  const preview = summary.checks
    .slice(0, 5)
    .map((c) => `\`${c.command}\` (exit ${c.exitCode === null ? 'unknown' : String(c.exitCode)})`)
    .join(', ');
  const suffix = summary.truncated ? '（已截断）' : '';
  return `客观验证证据：共 ${summary.total} 条（通过 ${summary.passed}，失败 ${summary.failed}，未知 ${summary.unknown}）${suffix}：${preview}`;
}
