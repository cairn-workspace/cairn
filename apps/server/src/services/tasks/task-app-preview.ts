import type { TaskApp } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';

const MIN_UNPRIVILEGED_PORT = 1024;
const MAX_PORT = 65_535;
const STRIPPED_REQUEST_HEADERS: readonly string[] = [
  'authorization',
  'cookie',
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

export interface RemoteTaskAppProxyRequest {
  todoId: string;
  machineId: string;
  port: number;
  startedAt: number | null;
  path: string;
  method: string;
  headers: Headers;
  body: ArrayBuffer | null;
}

export type RemoteTaskAppProxy = (req: RemoteTaskAppProxyRequest) => Promise<Response>;

export type TaskAppPreviewTarget =
  | {
      mode: 'local';
      todoId: string;
      machineId: string;
      startedAt: number | null;
      port: number;
      url: string;
      proxyPath: string;
    }
  | {
      mode: 'proxy';
      todoId: string;
      machineId: string;
      startedAt: number | null;
      port: number;
      proxyPath: string;
    };

export interface TaskAppPreviewDeps {
  db: Db;
  proxyRemoteTaskApp?: RemoteTaskAppProxy | undefined;
}

interface ValidatedPreviewContext {
  todoId: string;
  app: TaskApp & { port: number };
  machineKind: 'local' | 'remote';
  proxyPath: string;
}

function validatePreviewContext(db: Db, teamId: string, todoId: string): ValidatedPreviewContext {
  const row = db
    .select({ id: todo.id, teamId: todo.teamId, app: todo.app })
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
    .get();
  if (row === undefined || row.app === null) {
    throw notFound(`app of todo ${todoId}`);
  }
  const app = row.app;
  if (app.status !== 'running') {
    throw new HttpError(409, 'task app is not running', 'app_not_running');
  }
  if (
    typeof app.port !== 'number' ||
    !Number.isInteger(app.port) ||
    app.port < MIN_UNPRIVILEGED_PORT ||
    app.port > MAX_PORT
  ) {
    throw new HttpError(409, 'task app port is invalid or not ready', 'invalid_app_port');
  }
  const ownerMachine = db
    .select({ id: machine.id, kind: machine.kind })
    .from(machine)
    .where(and(eq(machine.id, app.machineId), eq(machine.teamId, teamId)))
    .get();
  if (ownerMachine === undefined) {
    throw notFound(`machine ${app.machineId}`);
  }
  const machineKind: 'local' | 'remote' = ownerMachine.kind === 'local' ? 'local' : 'remote';
  return {
    todoId,
    app: { ...app, port: app.port },
    machineKind,
    proxyPath: `/api/todos/${encodeURIComponent(todoId)}/app/preview/`,
  };
}

export function resolveTaskAppPreviewTarget(
  deps: Pick<TaskAppPreviewDeps, 'db'>,
  input: { teamId: string; todoId: string; viewerMachineId?: string | undefined },
): TaskAppPreviewTarget {
  const validated = validatePreviewContext(deps.db, input.teamId, input.todoId);
  const sameMachine =
    input.viewerMachineId !== undefined && input.viewerMachineId === validated.app.machineId;
  if (sameMachine) {
    return {
      mode: 'local',
      todoId: validated.todoId,
      machineId: validated.app.machineId,
      startedAt: validated.app.startedAt,
      port: validated.app.port,
      url: `http://127.0.0.1:${validated.app.port}/`,
      proxyPath: validated.proxyPath,
    };
  }
  return {
    mode: 'proxy',
    todoId: validated.todoId,
    machineId: validated.app.machineId,
    startedAt: validated.app.startedAt,
    port: validated.app.port,
    proxyPath: validated.proxyPath,
  };
}

function sanitizePreviewSubpath(rawSubpath: string, search: string): string {
  const cleaned = rawSubpath.startsWith('/') ? rawSubpath : `/${rawSubpath}`;
  if (cleaned.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawSubpath)) {
    throw new HttpError(400, 'invalid preview path', 'invalid_preview_path');
  }
  return `${cleaned}${search}`;
}

function buildSanitizedHeaders(incoming: Headers): Headers {
  const out = new Headers();
  incoming.forEach((value, key) => {
    if (!STRIPPED_REQUEST_HEADERS.includes(key.toLowerCase())) {
      out.set(key, value);
    }
  });
  return out;
}

function rewriteResponseHeaders(upstream: Headers, port: number, proxyPath: string): Headers {
  const out = new Headers(upstream);
  const loc = out.get('location');
  if (loc !== null) {
    try {
      const parsed = new URL(loc);
      const isSameLoopbackPort =
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
        Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) === port;
      if (isSameLoopbackPort) {
        const prefix = proxyPath.endsWith('/') ? proxyPath.slice(0, -1) : proxyPath;
        out.set('location', `${prefix}${parsed.pathname}${parsed.search}${parsed.hash}`);
      }
    } catch {}
  }
  return out;
}

export async function proxyTaskAppPreviewRequest(
  deps: TaskAppPreviewDeps,
  input: {
    teamId: string;
    todoId: string;
    subpath: string;
    request: Request;
  },
): Promise<Response> {
  const validated = validatePreviewContext(deps.db, input.teamId, input.todoId);
  const reqUrl = new URL(input.request.url);
  const targetPath = sanitizePreviewSubpath(input.subpath, reqUrl.search);
  const method = input.request.method.toUpperCase();
  const headers = buildSanitizedHeaders(input.request.headers);
  const body = method === 'GET' || method === 'HEAD' ? null : await input.request.arrayBuffer();

  let upstreamRes: Response;
  if (validated.machineKind === 'remote') {
    if (deps.proxyRemoteTaskApp === undefined) {
      throw new HttpError(
        502,
        'remote runner preview tunnel is unavailable',
        'remote_tunnel_unavailable',
      );
    }
    upstreamRes = await deps.proxyRemoteTaskApp({
      todoId: validated.todoId,
      machineId: validated.app.machineId,
      port: validated.app.port,
      startedAt: validated.app.startedAt,
      path: targetPath,
      method,
      headers,
      body,
    });
  } else {
    upstreamRes = await fetch(`http://127.0.0.1:${validated.app.port}${targetPath}`, {
      method,
      headers,
      redirect: 'manual',
      ...(body !== null ? { body } : {}),
    });
  }

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: rewriteResponseHeaders(upstreamRes.headers, validated.app.port, validated.proxyPath),
  });
}
