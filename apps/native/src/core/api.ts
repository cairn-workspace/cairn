import type {
  ChiefThread,
  MachineRecord,
  ProjectRecord,
  TeamRecord,
  TodoRecord,
  UserRecord,
} from '@cairn/shared';
import { ApiError } from '../../../web/src/api/api-error.js';
import { ServerUnreachableError } from '../../../web/src/lib/send-errors.js';

export { ApiError };

export interface BootstrapPayload {
  user: UserRecord;
  teams: TeamRecord[];
  teamId: string;
  projects: ProjectRecord[];
  todos: TodoRecord[];
  chiefThreads: ChiefThread[];
  machines: MachineRecord[];
}

export interface CairnClientOptions {
  origin: string;
  deviceToken: string | null;
  fetch: typeof fetch;
}

export interface StreamEvent {
  type: string;
  [key: string]: unknown;
}

async function failure(res: Response, what: string): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: string; reason?: string } | null;
  return new ApiError(
    res.status,
    body?.error ?? `${what} failed: ${res.status}`,
    body?.reason,
    body,
  );
}

async function reach(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof TypeError) throw new ServerUnreachableError(error);
    throw error;
  }
}

export function isBootstrapPayload(value: unknown): value is BootstrapPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<BootstrapPayload>;
  return (
    candidate.user != null &&
    typeof candidate.teamId === 'string' &&
    Array.isArray(candidate.teams) &&
    Array.isArray(candidate.projects)
  );
}

export function createCairnClient(options: CairnClientOptions) {
  const headers = (): Record<string, string> => {
    const base: Record<string, string> = { accept: 'application/json', 'x-cairn-client': 'native' };
    if (options.deviceToken !== null) base.authorization = `Bearer ${options.deviceToken}`;
    return base;
  };
  const url = (path: string) => new URL(path, options.origin).toString();

  async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const res = await reach(() =>
      options.fetch(url(path), { method: 'GET', headers: headers(), signal }),
    );
    if (!res.ok) throw await failure(res, `GET ${path}`);
    return (await res.json()) as T;
  }

  async function sendJson<T>(
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await reach(() =>
      options.fetch(url(path), {
        method,
        headers: { ...headers(), 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      }),
    );
    if (!res.ok) throw await failure(res, `${method} ${path}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  return {
    origin: options.origin,
    async bootstrap(): Promise<BootstrapPayload> {
      const raw = await getJson<unknown>('/api/bootstrap');
      if (!isBootstrapPayload(raw))
        throw new ApiError(502, 'bootstrap payload has an unexpected shape');
      return raw;
    },
    async streamTicket(): Promise<{ ticket: string | null; transport: string | null }> {
      const res = await options.fetch(url('/api/auth/stream-ticket'), {
        method: 'POST',
        headers: headers(),
      });
      if (res.status === 404 || res.status === 405) return { ticket: null, transport: null };
      if (!res.ok) throw await failure(res, 'stream ticket');
      const body = (await res.json()) as { ticket?: string; transport?: string };
      return { ticket: body.ticket ?? null, transport: body.transport ?? null };
    },
    async openTeamStream(teamId: string, ticket: string | null, signal: AbortSignal) {
      const path = `/api/teams/${encodeURIComponent(teamId)}/stream${ticket === null ? '' : `?ticket=${encodeURIComponent(ticket)}`}`;
      const res = await options.fetch(url(path), {
        method: 'GET',
        headers: { ...headers(), accept: 'text/event-stream' },
        signal,
      });
      if (!res.ok || res.body === null) throw await failure(res, 'stream open');
      return res;
    },
    getJson,
    sendJson,
  };
}

export type CairnClient = ReturnType<typeof createCairnClient>;

export class SseParser {
  private buffer = '';
  private data: string[] = [];

  push(chunk: string, onEvent: (event: StreamEvent) => void): void {
    this.buffer += chunk;
    let at = this.buffer.indexOf('\n');
    while (at !== -1) {
      const line = this.buffer.slice(0, at).replace(/\r$/, '');
      this.buffer = this.buffer.slice(at + 1);
      this.line(line, onEvent);
      at = this.buffer.indexOf('\n');
    }
  }

  private line(line: string, onEvent: (event: StreamEvent) => void): void {
    if (line === '') {
      if (this.data.length === 0) return;
      const text = this.data.join('\n');
      this.data = [];
      try {
        const parsed = JSON.parse(text) as unknown;
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          typeof (parsed as { type?: unknown }).type === 'string'
        )
          onEvent(parsed as StreamEvent);
      } catch {
        return;
      }
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) this.data.push(line.slice(5).replace(/^ /, ''));
  }
}
