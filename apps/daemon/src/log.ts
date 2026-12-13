import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DAEMON_LOG_PREFIXES, ENV_VARS, redactSecrets } from '@cairn/shared';
import pino from 'pino';

export const STRUCTURED_ERROR_LOG_FILENAME = 'structured-errors.jsonl';

const ERROR_OR_WARN_LINE_RE =
  /\b(?:error|err|warn|warning|fatal|unhandled|exception|enoent|eacces|econnrefused|etimedout|enospc|timed out|failed|crash|panic)\b/i;

export function shouldEmitStructuredLogEvent(
  level: number | string | undefined,
  text: string,
): boolean {
  if (typeof level === 'number' && level >= 40) return true;
  if (typeof level === 'string' && /^(?:warn|error|fatal|stderr)$/i.test(level)) return true;
  return ERROR_OR_WARN_LINE_RE.test(text);
}

export function appendStructuredLogEvent(
  eventFile: string | undefined,
  event: {
    source: 'runner' | 'server';
    level: 'warn' | 'error' | 'stderr';
    message: string;
    prefix?: string;
    at?: string;
  },
  secrets: readonly string[] = [],
): void {
  if (!eventFile) return;
  try {
    mkdirSync(dirname(eventFile), { recursive: true });
    const redactedMessage = String(redactSecrets(event.message, secrets).value).trim();
    if (!redactedMessage) return;
    const record = {
      schema: 'cairn-log-event/v1',
      at: event.at ?? new Date().toISOString(),
      source: event.source,
      level: event.level,
      prefix: event.prefix ?? null,
      message: redactedMessage.slice(0, 1200),
    };
    appendFileSync(eventFile, `${JSON.stringify(record)}\n`);
  } catch {
    // Best-effort structured error forwarding must never crash the daemon.
  }
}

export type DaemonLogPrefix = (typeof DAEMON_LOG_PREFIXES)[number];

export interface DaemonLogger {
  raw(msg: string): void;
  prefixed(prefix: DaemonLogPrefix, msg: string): void;
  supervisor(msg: string): void;
  machine(msg: string): void;
  step(msg: string): void;
  workspace(msg: string): void;
  recover(msg: string): void;
  wake(msg: string): void;
  mcp(msg: string): void;
  skills(msg: string): void;
  gate(msg: string): void;
  trust(msg: string): void;
}

export function isLogPrefix(value: string): value is DaemonLogPrefix {
  return (DAEMON_LOG_PREFIXES as readonly string[]).includes(value);
}

interface LineFields {
  msg?: string;
  prefix?: string;
}

export function formatLine(fields: LineFields): string {
  const msg = fields.msg ?? '';
  if (fields.prefix && isLogPrefix(fields.prefix)) return `[${fields.prefix}] ${msg}`;
  return msg;
}

function wallClock(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

export function createDaemonLogger(opts: {
  logFile?: string;
  errorEventFile?: string;
  stdout?: boolean;
  level?: string;
}): DaemonLogger {
  if (opts.logFile) mkdirSync(dirname(opts.logFile), { recursive: true });
  const errorEventFile =
    opts.errorEventFile ??
    process.env.CAIRN_ERROR_EVENT_LOG ??
    (opts.logFile ? join(dirname(opts.logFile), STRUCTURED_ERROR_LOG_FILENAME) : undefined);
  const sink = {
    write(line: string): void {
      let fields: LineFields & { level?: number };
      try {
        fields = JSON.parse(line) as LineFields & { level?: number };
      } catch {
        fields = { msg: line.trimEnd() };
      }
      const secrets = [process.env[ENV_VARS.token] ?? ''];
      const formatted = formatLine(fields);
      const redacted = String(redactSecrets(formatted, secrets).value);
      const text = `${redacted}\n`;
      if (opts.logFile) {
        try {
          appendFileSync(opts.logFile, `${wallClock()} ${text}`);
        } catch {}
      }
      if (shouldEmitStructuredLogEvent(fields.level, redacted)) {
        const level =
          typeof fields.level === 'number' && fields.level >= 50
            ? 'error'
            : /\b(?:error|fatal|exception|crash|panic|failed)\b/i.test(redacted)
              ? 'error'
              : 'warn';
        appendStructuredLogEvent(
          errorEventFile,
          { source: 'runner', level, message: redacted, prefix: fields.prefix },
          secrets,
        );
      }
      if (opts.stdout) {
        try {
          process.stdout.write(text);
        } catch {}
      }
    },
  };
  const log = pino({ level: opts.level ?? 'info', base: undefined }, sink);

  const prefixed = (prefix: DaemonLogPrefix, msg: string) => {
    log.info({ prefix }, msg);
  };
  return {
    raw: (msg) => log.info(msg),
    prefixed,
    supervisor: (msg) => prefixed('supervisor', msg),
    machine: (msg) => prefixed('machine', msg),
    step: (msg) => prefixed('step', msg),
    workspace: (msg) => prefixed('workspace', msg),
    recover: (msg) => prefixed('recover', msg),
    wake: (msg) => prefixed('wake', msg),
    mcp: (msg) => prefixed('mcp', msg),
    skills: (msg) => prefixed('skills', msg),
    gate: (msg) => prefixed('gate', msg),
    trust: (msg) => prefixed('trust', msg),
  };
}
