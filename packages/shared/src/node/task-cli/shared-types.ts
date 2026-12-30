import type { Readable } from 'node:stream';
import { createCairnApiClient } from '../../protocol/client-api/index.js';
import { taskCliUsage } from './args.js';
import { type TaskCliClientOptions, taskApiTransport } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';

export interface TaskCliIo {
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly stdin?: Readable;
  readonly stdinIsTty?: boolean;
  readonly fetchImpl?: typeof fetch;
  writeOut(text: string): void;
  writeErr(text: string): void;
}

export interface TodoSummary {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly phase: string;
  readonly archivedAt?: number | null;
  readonly conversationId?: string | null;
  readonly latestBuildId?: string | null;
  readonly oarSessionId?: string | null;
  readonly updatedAt?: number;
  readonly ship?: {
    readonly state?: string;
    readonly target?: string;
    readonly headSha?: string;
    readonly prUrl?: string;
    readonly reason?: string;
  } | null;
  readonly mergeConflict?: unknown;
  readonly sourceKind?: string | null;
  readonly sourceRef?: string | null;
}

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly localPath?: string | null;
}

export interface MessageSummary {
  readonly id?: string;
  readonly role?: string;
  readonly content?: unknown;
  readonly createdAt?: number;
}

export interface MessagesResponse {
  readonly messages: readonly MessageSummary[];
}

export interface ChiefThreadSummary {
  readonly id: string;
  readonly projectId?: string | null;
  readonly updatedAt?: number;
}

export const TERMINAL_PHASES = new Set(['done', 'failed', 'closed']);

export function conversationIdOf(item: TodoSummary): string | null {
  return item.conversationId ?? item.latestBuildId ?? item.oarSessionId ?? null;
}

export function requireTaskId(positional: readonly string[], command: string): string {
  const taskId = positional[0]?.trim();
  if (!taskId) {
    throw new TaskCliError(
      `Task ID is required.\n${taskCliUsage(command)}`,
      TASK_CLI_EXIT.usage,
      'MISSING_TASK_ID',
    );
  }
  return taskId;
}

export async function readStreamText(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function resolveDefaultTeamId(client: TaskCliClientOptions): Promise<string> {
  const api = createCairnApiClient(taskApiTransport(client));
  const res = await api.instance.get<{ instance?: { id?: string } | null; id?: string }>();
  const teamId = res.instance?.id ?? res.id;
  if (!teamId) {
    throw new TaskCliError(
      'Could not determine instance team ID.',
      TASK_CLI_EXIT.failed,
      'MISSING_TEAM',
    );
  }
  return teamId;
}

export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (
          part &&
          typeof part === 'object' &&
          'text' in part &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter((s) => s.length > 0)
      .join('\n');
  }
  if (
    typeof content === 'object' &&
    'text' in content &&
    typeof (content as { text?: unknown }).text === 'string'
  ) {
    return (content as { text: string }).text;
  }
  return JSON.stringify(content);
}

export function formatMessageLine(msg: MessageSummary): string {
  const role = msg.role ?? 'event';
  const text = contentToText(msg.content).replaceAll('\n', ' ');
  return `[${role}] ${text}`;
}
