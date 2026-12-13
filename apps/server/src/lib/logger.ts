import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redactSecrets } from '@cairn/shared';
import pino, { type DestinationStream, type LoggerOptions } from 'pino';

export const SERVER_STRUCTURED_ERROR_LOG = 'structured-errors.jsonl';

function resolveServerErrorEventFile(): string | null {
  const explicit = process.env.CAIRN_SERVER_ERROR_EVENT_LOG ?? process.env.CAIRN_ERROR_EVENT_LOG;
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  const home = process.env.CAIRN_SERVER_HOME ?? process.env.CAIRN_HOME;
  if (home && home.trim().length > 0) return join(home.trim(), SERVER_STRUCTURED_ERROR_LOG);
  return null;
}

function forwardServerLogEvent(parsed: Record<string, unknown>, eventFile: string | null): void {
  if (!eventFile) return;
  const numericLevel = typeof parsed.level === 'number' ? parsed.level : 30;
  if (numericLevel < 40) return;
  const level = numericLevel >= 50 ? 'error' : 'warn';
  const msg =
    typeof parsed.msg === 'string' && parsed.msg.trim().length > 0
      ? parsed.msg.trim()
      : typeof parsed.err === 'string'
        ? parsed.err
        : JSON.stringify(parsed.err ?? parsed).slice(0, 600);
  try {
    mkdirSync(dirname(eventFile), { recursive: true });
    const record = {
      schema: 'cairn-log-event/v1',
      at: new Date().toISOString(),
      source: 'server',
      level,
      prefix: typeof parsed.component === 'string' ? parsed.component : null,
      message: msg.slice(0, 1200),
    };
    appendFileSync(eventFile, `${JSON.stringify(record)}\n`);
  } catch {
    // Best-effort log forwarding must never disrupt server logging.
  }
}

export function createServerLogger(
  secrets: readonly string[],
  options: LoggerOptions,
  destination?: DestinationStream,
): pino.Logger {
  const eventFile = resolveServerErrorEventFile();
  return pino(
    {
      ...options,
      hooks: {
        streamWrite: (line) => {
          const redacted = redactSecrets(JSON.parse(line), secrets).value;
          if (redacted && typeof redacted === 'object' && !Array.isArray(redacted)) {
            forwardServerLogEvent(redacted as Record<string, unknown>, eventFile);
          }
          return `${JSON.stringify(redacted)}\n`;
        },
      },
    },
    destination,
  );
}
