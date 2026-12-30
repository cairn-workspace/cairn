import {
  ENV_VARS,
  OWNER_CHANNEL_HEADER,
  OWNER_CHANNEL_MESSAGE,
  OWNER_CHANNEL_READY,
} from '@cairn/shared';
import { timingSafeTokenEqual } from '@cairn/shared/timing-safe';
import type { Context } from 'hono';

export interface OwnerChannel {
  key: string | null;
}

interface ParentPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: { data: unknown }) => void): void;
}

export function ownerChannelFromEnv(env: NodeJS.ProcessEnv): OwnerChannel | undefined {
  return env[ENV_VARS.ownerChannel] === 'ipc' ? { key: null } : undefined;
}

function isParentPort(value: unknown): value is ParentPort {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'postMessage') === 'function' &&
    typeof Reflect.get(value, 'on') === 'function'
  );
}

export function listenOwnerChannel(channel: OwnerChannel | undefined): void {
  if (channel === undefined) return;
  const rawParentPort: unknown = Reflect.get(process, 'parentPort');
  const parentPort = isParentPort(rawParentPort) ? rawParentPort : undefined;
  if (parentPort === undefined) {
    throw new Error(
      `${ENV_VARS.ownerChannel}=ipc is set but process.parentPort is absent — the channel key can only arrive over the desktop utility-process fork, so refusing to boot with every owner write closed`,
    );
  }
  parentPort.on('message', (message) => {
    const data = message.data;
    if (
      data !== null &&
      typeof data === 'object' &&
      (data as { type?: unknown }).type === OWNER_CHANNEL_MESSAGE &&
      typeof (data as { key?: unknown }).key === 'string'
    ) {
      channel.key = (data as { key: string }).key;
    }
  });
  parentPort.postMessage({ type: OWNER_CHANNEL_READY });
}

export function ownerChannelAdmits(
  c: Context,
  channel: OwnerChannel | undefined,
  accessExchange: boolean,
): Response | null {
  if (channel === undefined) return null;
  if (c.get('callerAuth')?.via === 'device') return null;
  if (accessExchange && c.get('callerAuth')?.via === 'access') return null;
  if (c.get('callerAuth')?.via === 'tailnet') return null;
  if (channel.key === null) return c.json({ error: 'owner channel is not established' }, 503);
  const provided = c.req.header(OWNER_CHANNEL_HEADER);
  if (provided !== undefined && timingSafeTokenEqual(channel.key, provided)) return null;
  return c.json({ error: 'owner channel required', code: 'owner-channel-required' }, 403);
}
