import type { OarBufferedRecord } from '@cairn/oar-runtime';
import {
  type RunVerificationCheck,
  type RunVerificationSummary,
  redactSecrets,
} from '@cairn/shared';
import { firstStringField, plainObject, toolIsErrorFromPayload } from './run-timeline.js';
import {
  toolArgumentsOfPayload,
  toolNameOfPayload,
  toolOutputOfPayload,
} from './run-timeline-shared.js';

const MAX_VERIFICATION_CHECKS = 20;
const MAX_COMMAND_CHARS = 160;

const VERIFICATION_COMMAND_RE =
  /(?:^|[\s;&|()])(?:(?:pnpm|npm|yarn|bun|npx|uv|poetry)\s+(?:run\s+|exec\s+)?(?:test|typecheck|check|lint|build|verify|vitest|jest|pytest|biome|tsc|eslint|playwright|cypress)\b|(?:vitest|jest|pytest|mocha|rspec|phpunit|playwright|cypress|tsc|biome|eslint|ruff|mypy|flake8)\b|cargo\s+(?:test|check|clippy|build)\b|go\s+(?:test|vet|build)\b|node\s+--(?:test|check)\b|nsh\s+(?:test|check)\b|make\s+(?:test|check|lint|verify)\b|dotnet\s+(?:test|build)\b|(?:mvn|gradle)\s+test\b|[\w./-]*ratchet[\w.-]*\.m?js\b|[\w./$-]*(?:macmini|ios)-nsh-(?:verify\.mjs|(?:screenshot|record)\.sh)\b)/i;

const NATIVE_DEVICE_VISUAL_VERIFY_RE =
  /(?:^|[\s;&|()/$-])(?:macmini|ios)-nsh-(?:verify\.mjs|(?:screenshot|record)\.sh)\b/i;

const EXIT_CODE_TEXT_RE =
  /(?:process exited with code|exit(?:ed)?(?:\s+with)?\s+code|exit_code|exitCode)\s*[:=]?\s*(-?\d+)\b/i;

function extractCommandString(payload: Record<string, unknown>): string | null {
  const args = plainObject(toolArgumentsOfPayload(payload));
  if (args) {
    const cmd = firstStringField(args, ['command', 'cmd', 'script', 'bash_command']);
    if (cmd && cmd.trim() !== '') return cmd;
  }
  const direct = firstStringField(payload, ['command', 'cmd']);
  if (direct && direct.trim() !== '') return direct;
  return null;
}

function isShellLikeTool(toolName: string, command: string | null): boolean {
  if (!command) return false;
  const lower = toolName.toLowerCase();
  if (
    lower === 'bash' ||
    lower === 'shell' ||
    lower === 'exec' ||
    lower === 'terminal' ||
    lower === 'powershell' ||
    lower === 'cmd' ||
    lower.includes('bash') ||
    lower.includes('shell') ||
    lower.includes('exec') ||
    lower.includes('command') ||
    lower.includes('terminal')
  ) {
    return true;
  }
  return true;
}

function normalizeAndClipCommand(raw: string): string {
  const redacted = String(redactSecrets(raw).value).replace(/\s+/g, ' ').trim();
  if (redacted.length <= MAX_COMMAND_CHARS) return redacted;
  return `${redacted.slice(0, MAX_COMMAND_CHARS - 1)}…`;
}

function parseFiniteInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  return null;
}

function extractRealExitCode(payload: Record<string, unknown>, output: unknown): number | null {
  const fromPayload =
    parseFiniteInt(payload.exitCode) ??
    parseFiniteInt(payload.exit_code) ??
    parseFiniteInt(payload.statusCode === undefined ? payload.code : undefined);
  if (fromPayload !== null) return fromPayload;

  const outObj = plainObject(output);
  if (outObj) {
    const fromOutObj = parseFiniteInt(outObj.exitCode) ?? parseFiniteInt(outObj.exit_code);
    if (fromOutObj !== null) return fromOutObj;
    const nestedText = firstStringField(outObj, ['stderr', 'stdout', 'output', 'text', 'message']);
    if (nestedText) {
      const m = EXIT_CODE_TEXT_RE.exec(nestedText);
      if (m?.[1] !== undefined) {
        const parsed = Number.parseInt(m[1], 10);
        if (Number.isInteger(parsed)) return parsed;
      }
    }
  }

  if (typeof output === 'string') {
    const m = EXIT_CODE_TEXT_RE.exec(output);
    if (m?.[1] !== undefined) {
      const parsed = Number.parseInt(m[1], 10);
      if (Number.isInteger(parsed)) return parsed;
    }
  }

  return null;
}

export function extractVerificationEvidence(
  records: readonly OarBufferedRecord[],
): RunVerificationSummary | undefined {
  const pendingByCallId = new Map<string, { command: string; at: number }>();
  const rawChecks: RunVerificationCheck[] = [];

  for (const record of records) {
    if (record.kind !== 'tool') continue;
    const payload = plainObject(record.payload);
    if (!payload) continue;

    const callId = firstStringField(payload, ['callId', 'call_id', 'id']) ?? `seq-${record.oarSeq}`;
    const toolName = toolNameOfPayload(payload);
    const stage = firstStringField(payload, ['stage']);
    const output = toolOutputOfPayload(payload);
    const ended =
      stage === 'ended' ||
      payload.result === 'ok' ||
      payload.result === 'failed' ||
      (stage === null && output !== null);

    const directCommand = extractCommandString(payload);
    if (
      directCommand &&
      isShellLikeTool(toolName, directCommand) &&
      VERIFICATION_COMMAND_RE.test(directCommand)
    ) {
      pendingByCallId.set(callId, { command: directCommand, at: record.at });
    }

    if (!ended) continue;

    const tracked = pendingByCallId.get(callId);
    if (!tracked) continue;
    pendingByCallId.delete(callId);

    const exitCode = extractRealExitCode(payload, output);
    const isError = toolIsErrorFromPayload(payload) || payload.result === 'failed';
    const status: RunVerificationCheck['status'] =
      exitCode !== null ? (exitCode === 0 ? 'passed' : 'failed') : isError ? 'failed' : 'unknown';

    rawChecks.push({
      command: normalizeAndClipCommand(tracked.command),
      exitCode,
      status,
      at: record.at,
    });
  }

  if (rawChecks.length === 0) return undefined;

  const truncated = rawChecks.length > MAX_VERIFICATION_CHECKS;
  const checks = truncated ? rawChecks.slice(-MAX_VERIFICATION_CHECKS) : rawChecks;

  let passedCount = 0;
  let failedCount = 0;
  let unknownCount = 0;
  for (const check of checks) {
    if (check.status === 'passed') passedCount += 1;
    else if (check.status === 'failed') failedCount += 1;
    else unknownCount += 1;
  }

  return {
    checks,
    passedCount,
    failedCount,
    unknownCount,
    ...(truncated ? { truncated: true } : {}),
  };
}

export function hasNativeDeviceVisualVerification(
  summary: RunVerificationSummary | null | undefined,
): boolean {
  if (!summary || summary.checks.length === 0) return false;
  return summary.checks.some(
    (check) => check.status === 'passed' && NATIVE_DEVICE_VISUAL_VERIFY_RE.test(check.command),
  );
}

export function formatVerificationEvidenceLines(
  summary: RunVerificationSummary | null | undefined,
): string[] {
  if (!summary || summary.checks.length === 0) return [];
  const nativeVisualTag = hasNativeDeviceVisualVerification(summary) ? ', nativeVisual=yes' : '';
  const header = `Objective verification commands observed in OAR stream (passed=${summary.passedCount}, failed=${summary.failedCount}, unknown=${summary.unknownCount}${nativeVisualTag}${summary.truncated ? ', latest 20 shown' : ''}):`;
  const rows = summary.checks.map((check) => {
    const exitLabel = check.exitCode === null ? 'exit=unknown' : `exit=${check.exitCode}`;
    return `- [${exitLabel}] ${check.command}`;
  });
  return [header, ...rows];
}
