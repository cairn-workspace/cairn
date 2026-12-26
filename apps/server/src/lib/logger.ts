import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ENV_VARS, redactSecrets } from '@cairn/shared';
import pino, { type DestinationStream, type LoggerOptions } from 'pino';
import { createErrorDiagnosticsRing, type ErrorDiagnosticsRing } from './error-diagnostics.js';

export const SERVER_STRUCTURED_ERROR_LOG = 'structured-errors.jsonl';

const CONTEXT_ID_KEYS = ['threadId', 'sessionId', 'todoId', 'teamId', 'projectId'] as const;
const loggerDiagnostics = new WeakMap<pino.Logger, ErrorDiagnosticsRing>();

export function diagnosticsOfLogger(logger?: pino.Logger): ErrorDiagnosticsRing | undefined {
  return logger !== undefined ? loggerDiagnostics.get(logger) : undefined;
}

function resolveServerErrorEventFile(): string | null {
  const explicit = process.env.CAIRN_SERVER_ERROR_EVENT_LOG ?? process.env.CAIRN_ERROR_EVENT_LOG;
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  const home = process.env[ENV_VARS.serverHome] ?? process.env[ENV_VARS.home];
  if (home && home.trim().length > 0) return join(home.trim(), SERVER_STRUCTURED_ERROR_LOG);
  return null;
}

function formatErrorValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed.slice(0, 600) : null;
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const message = typeof obj.message === 'string' ? obj.message.trim() : '';
    const code =
      typeof obj.code === 'string' || typeof obj.code === 'number' ? String(obj.code).trim() : '';
    const type = typeof obj.type === 'string' ? obj.type.trim() : '';
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const label = type || name;
    const parts: string[] = [];
    if (message) parts.push(message);
    if (code && !message.includes(code)) parts.push(`code=${code}`);
    if (parts.length > 0) {
      const prefix = label && label !== 'Error' && !message.startsWith(label) ? `${label}: ` : '';
      return `${prefix}${parts.join(' ')}`.slice(0, 600);
    }
  }
  try {
    const json = JSON.stringify(value);
    return json && json !== '{}' ? json.slice(0, 600) : null;
  } catch {
    return null;
  }
}

function extractContextFields(parsed: Record<string, unknown>): Record<string, string> {
  const context: Record<string, string> = {};
  for (const key of CONTEXT_ID_KEYS) {
    const val = parsed[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      context[key] = val.trim();
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      context[key] = String(val);
    }
  }
  return context;
}

function buildForwardMessage(
  parsed: Record<string, unknown>,
  errorDetail: string | null,
  context: Record<string, string>,
): string {
  const baseMsg = typeof parsed.msg === 'string' ? parsed.msg.trim() : '';
  const parts: string[] = [];
  if (baseMsg.length > 0) {
    parts.push(baseMsg);
    if (errorDetail && !baseMsg.includes(errorDetail)) {
      parts.push(errorDetail);
    }
  } else if (errorDetail) {
    parts.push(errorDetail);
  } else {
    parts.push(JSON.stringify(parsed).slice(0, 600));
  }
  const contextPairs = Object.entries(context).map(([k, v]) => `${k}=${v}`);
  const head = parts.join(': ');
  const full = contextPairs.length > 0 ? `${head} (${contextPairs.join(', ')})` : head;
  return full.slice(0, 1200);
}

function forwardServerLogEvent(
  parsed: Record<string, unknown>,
  eventFile: string | null,
  diagnostics: ErrorDiagnosticsRing,
): void {
  const numericLevel = typeof parsed.level === 'number' ? parsed.level : 30;
  if (numericLevel < 40) return;
  const level = numericLevel >= 50 ? 'error' : 'warn';
  const errorDetail = formatErrorValue(parsed.err) ?? formatErrorValue(parsed.error);
  const context = extractContextFields(parsed);
  const msg = buildForwardMessage(parsed, errorDetail, context);
  const at = new Date().toISOString();
  const component = typeof parsed.component === 'string' ? parsed.component : undefined;
  diagnostics.recordError({
    at,
    source: 'logger',
    level,
    message: msg,
    ...(component !== undefined ? { component } : {}),
  });
  if (!eventFile) return;
  try {
    mkdirSync(dirname(eventFile), { recursive: true });
    const record = {
      schema: 'cairn-log-event/v1',
      at,
      source: 'server',
      level,
      prefix: component ?? null,
      message: msg,
      ...(errorDetail !== null ? { error: errorDetail } : {}),
      ...(Object.keys(context).length > 0 ? { context } : {}),
    };
    appendFileSync(eventFile, `${JSON.stringify(record)}\n`);
  } catch (err) {
    process.stderr.write(
      `[logger] failed to append structured error event: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

export function createServerLogger(
  secrets: readonly string[],
  options: LoggerOptions,
  destination?: DestinationStream,
  diagnostics?: ErrorDiagnosticsRing,
): pino.Logger {
  const eventFile = resolveServerErrorEventFile();
  const ring = diagnostics ?? createErrorDiagnosticsRing({ secrets });
  const logger = pino(
    {
      ...options,
      hooks: {
        streamWrite: (line) => {
          const redacted = redactSecrets(JSON.parse(line), secrets).value;
          if (redacted && typeof redacted === 'object' && !Array.isArray(redacted)) {
            forwardServerLogEvent(redacted as Record<string, unknown>, eventFile, ring);
          }
          return `${JSON.stringify(redacted)}\n`;
        },
      },
    },
    destination,
  );
  loggerDiagnostics.set(logger, ring);
  return logger;
}
