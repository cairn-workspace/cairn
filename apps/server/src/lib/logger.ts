import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ENV_VARS, redactSecrets } from '@cairn/shared';
import pino, { type DestinationStream, type LoggerOptions } from 'pino';
import { createErrorDiagnosticsRing, type ErrorDiagnosticsRing } from './error-diagnostics.js';

export const SERVER_STRUCTURED_ERROR_LOG = 'structured-errors.jsonl';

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

function forwardServerLogEvent(
  parsed: Record<string, unknown>,
  eventFile: string | null,
  diagnostics: ErrorDiagnosticsRing,
): void {
  const numericLevel = typeof parsed.level === 'number' ? parsed.level : 30;
  if (numericLevel < 40) return;
  const level = numericLevel >= 50 ? 'error' : 'warn';
  const msg =
    typeof parsed.msg === 'string' && parsed.msg.trim().length > 0
      ? parsed.msg.trim()
      : typeof parsed.err === 'string'
        ? parsed.err
        : JSON.stringify(parsed.err ?? parsed).slice(0, 600);
  const at = new Date().toISOString();
  const component = typeof parsed.component === 'string' ? parsed.component : undefined;
  diagnostics.recordError({
    at,
    source: 'logger',
    level,
    message: msg.slice(0, 1200),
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
      message: msg.slice(0, 1200),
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
