import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { mcpConnector } from '../../db/schema.js';
import { githubOwnerOf, type McpPackage, mcpPackageKey, mcpPackageOf } from './mcp-package.js';

const REQUEST_TIMEOUT_MS = 5_000;
const RETRY_AFTER_MS = 10 * 60_000;
const MAX_ICON_BYTES = 64 * 1024;
const ICON_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface McpIconDeps {
  db: Db;
  fetch: typeof fetch;
  now?: () => number;
}

type Lookup = { found: string } | 'missing' | 'failed';

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
): Promise<unknown | 'missing' | 'failed'> {
  try {
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) return 'missing';
    if (!res.ok) return 'failed';
    return (await res.json()) as unknown;
  } catch {
    return 'failed';
  }
}

function npmRegistryUrl(name: string): string {
  return `https://registry.npmjs.org/${name.replace('/', '%2f')}/latest`;
}

async function npmOwner(fetchImpl: typeof fetch, name: string): Promise<Lookup> {
  const doc = await getJson(fetchImpl, npmRegistryUrl(name));
  if (doc === 'missing' || doc === 'failed') return doc;
  const repository = (doc as { repository?: unknown }).repository;
  const ref =
    typeof repository === 'string'
      ? repository
      : typeof (repository as { url?: unknown } | undefined)?.url === 'string'
        ? (repository as { url: string }).url
        : null;
  if (ref === null) return 'missing';
  const owner = githubOwnerOf(
    ref.includes(':') || ref.includes('github.com') ? ref : `github:${ref}`,
  );
  return owner === null ? 'missing' : { found: owner };
}

async function pypiOwner(fetchImpl: typeof fetch, name: string): Promise<Lookup> {
  const doc = await getJson(fetchImpl, `https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
  if (doc === 'missing' || doc === 'failed') return doc;
  const info = (doc as { info?: { project_urls?: unknown; home_page?: unknown } }).info;
  const urls = [
    ...Object.values(
      typeof info?.project_urls === 'object' && info.project_urls !== null ? info.project_urls : {},
    ),
    info?.home_page,
  ].filter((url): url is string => typeof url === 'string');
  for (const url of urls) {
    const owner = githubOwnerOf(url);
    if (owner !== null) return { found: owner };
  }
  return 'missing';
}

async function ownerOf(fetchImpl: typeof fetch, pkg: McpPackage): Promise<Lookup> {
  switch (pkg.kind) {
    case 'github':
      return { found: pkg.owner };
    case 'npm':
      return npmOwner(fetchImpl, pkg.name);
    case 'pypi':
      return pypiOwner(fetchImpl, pkg.name);
    case 'program': {
      const npm = await npmOwner(fetchImpl, pkg.name);
      if (npm !== 'missing') return npm;
      return pypiOwner(fetchImpl, pkg.name);
    }
  }
}

async function avatarDataUrl(fetchImpl: typeof fetch, owner: string): Promise<string | null> {
  try {
    const res = await fetchImpl(`https://github.com/${encodeURIComponent(owner)}.png?size=64`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) return '';
    if (!res.ok) return null;
    const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!ICON_TYPES.has(type) || bytes.length === 0 || bytes.length > MAX_ICON_BYTES) return '';
    return `data:${type};base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

export async function resolveMcpIconUrl(
  fetchImpl: typeof fetch,
  pkg: McpPackage,
): Promise<string | null> {
  const owner = await ownerOf(fetchImpl, pkg);
  if (owner === 'failed') return null;
  if (owner === 'missing') return '';
  return avatarDataUrl(fetchImpl, owner.found);
}

const inFlight = new WeakMap<Db, Promise<void>>();
const retryAt = new WeakMap<Db, Map<string, number>>();

async function refreshOnce(deps: McpIconDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const backoff = retryAt.get(deps.db) ?? new Map<string, number>();
  retryAt.set(deps.db, backoff);
  const rows = deps.db
    .select({ id: mcpConnector.id, command: mcpConnector.command, args: mcpConnector.args })
    .from(mcpConnector)
    .where(and(eq(mcpConnector.transport, 'stdio'), isNull(mcpConnector.iconUrl)))
    .all();
  const resolved = new Map<string, string | null>();
  for (const row of rows) {
    if (row.command === null) continue;
    const pkg = mcpPackageOf(row.command, row.args ?? []);
    const key = pkg === null ? null : mcpPackageKey(pkg);
    if (key !== null && (backoff.get(key) ?? 0) > now()) continue;
    let iconUrl: string | null = '';
    if (pkg !== null && key !== null) {
      iconUrl = resolved.has(key)
        ? (resolved.get(key) ?? null)
        : await resolveMcpIconUrl(deps.fetch, pkg);
      resolved.set(key, iconUrl);
    }
    if (iconUrl === null) {
      if (key !== null) backoff.set(key, now() + RETRY_AFTER_MS);
      continue;
    }
    const current = deps.db
      .select({
        command: mcpConnector.command,
        args: mcpConnector.args,
        iconUrl: mcpConnector.iconUrl,
      })
      .from(mcpConnector)
      .where(eq(mcpConnector.id, row.id))
      .get();
    if (
      current === undefined ||
      current.iconUrl !== null ||
      current.command !== row.command ||
      JSON.stringify(current.args ?? []) !== JSON.stringify(row.args ?? [])
    )
      continue;
    deps.db.update(mcpConnector).set({ iconUrl }).where(eq(mcpConnector.id, row.id)).run();
  }
}

export function refreshMcpIcons(deps: McpIconDeps): Promise<void> {
  const running = inFlight.get(deps.db);
  if (running !== undefined) return running;
  const run = refreshOnce(deps)
    .catch(() => {})
    .finally(() => {
      inFlight.delete(deps.db);
    });
  inFlight.set(deps.db, run);
  return run;
}
