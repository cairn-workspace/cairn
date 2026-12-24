import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ACP_AUTO_DETECT_PRESETS,
  ACP_PUBLIC_REGISTRY_PRESETS,
  type AcpPublicRegistryPreset,
  type AcpRegistryContractStatus,
  type AcpRegistryDistribution,
  resolveAcpDistribution,
} from '@cairn/shared';

export const DEFAULT_ACP_REGISTRY_URL =
  'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_FAILURE_TTL_MS = 60_000;
const REGISTRY_FETCH_TIMEOUT_MS = 8_000;

export interface AcpContractMatrixEntry {
  readonly id: string;
  readonly name?: string;
  readonly status: AcpRegistryContractStatus;
  readonly reason?: string;
  readonly checkedAt?: string;
}

export interface AcpContractMatrixDocument {
  readonly checkedAt?: string;
  readonly registryVersion?: string;
  readonly agents: readonly AcpContractMatrixEntry[];
}

export interface AcpRegistrySnapshot {
  readonly presets: readonly AcpPublicRegistryPreset[];
  readonly version: string;
  readonly source: 'live' | 'cache' | 'fallback';
  readonly fetchedAt: string;
  readonly total: number;
  readonly matrixUpdatedAt?: string;
}

interface RawRegistryAgent {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly version?: unknown;
  readonly description?: unknown;
  readonly repository?: unknown;
  readonly website?: unknown;
  readonly icon?: unknown;
  readonly distribution?: AcpRegistryDistribution;
}

interface RawRegistryDocument {
  readonly version?: unknown;
  readonly agents?: readonly RawRegistryAgent[];
}

interface DiskCachePayload {
  readonly etag?: string;
  readonly fetchedAt: string;
  readonly document: RawRegistryDocument;
}

function defaultStateDir(): string {
  const xdg = process.env.XDG_STATE_HOME?.trim();
  const base = xdg || join(homedir(), '.local', 'state');
  return join(base, 'cairn', 'acp-registry');
}

export function normalizeRegistryAgent(
  raw: RawRegistryAgent,
  matrixById: ReadonlyMap<string, AcpContractMatrixEntry>,
  opts?: { readonly platform?: NodeJS.Platform; readonly arch?: string },
): AcpPublicRegistryPreset | null {
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : id;
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  const resolved = resolveAcpDistribution(raw.distribution, opts);
  const matrix = matrixById.get(id);

  return {
    id,
    name,
    ...(typeof raw.version === 'string' && raw.version.trim() !== ''
      ? { version: raw.version.trim() }
      : {}),
    description,
    ...(typeof raw.repository === 'string' && raw.repository.trim() !== ''
      ? { repository: raw.repository.trim() }
      : {}),
    ...(typeof raw.website === 'string' && raw.website.trim() !== ''
      ? { website: raw.website.trim() }
      : {}),
    ...(typeof raw.icon === 'string' && raw.icon.trim() !== '' ? { icon: raw.icon.trim() } : {}),
    command: resolved?.command ?? id,
    args: resolved?.args ?? ['acp'],
    ...(resolved?.env ? { env: resolved.env } : {}),
    distributionKind: resolved?.distributionKind ?? 'custom',
    ...(raw.distribution ? { distribution: raw.distribution } : {}),
    installable: resolved !== null,
    contractStatus: matrix?.status ?? 'untested',
    ...(matrix?.reason ? { contractReason: matrix.reason } : {}),
    ...(matrix?.checkedAt ? { checkedAt: matrix.checkedAt } : {}),
  };
}

export function loadAcpContractMatrix(matrixPath: string): AcpContractMatrixDocument | null {
  if (!existsSync(matrixPath)) return null;
  try {
    const parsed = JSON.parse(
      readFileSync(matrixPath, 'utf8'),
    ) as Partial<AcpContractMatrixDocument>;
    if (!Array.isArray(parsed.agents)) return null;
    return {
      ...(typeof parsed.checkedAt === 'string' ? { checkedAt: parsed.checkedAt } : {}),
      ...(typeof parsed.registryVersion === 'string'
        ? { registryVersion: parsed.registryVersion }
        : {}),
      agents: parsed.agents.filter(
        (entry): entry is AcpContractMatrixEntry =>
          entry !== null &&
          typeof entry === 'object' &&
          typeof entry.id === 'string' &&
          typeof entry.status === 'string',
      ),
    };
  } catch {
    return null;
  }
}

export interface AcpRegistryServiceOptions {
  readonly registryUrl?: string;
  readonly cachePath?: string;
  readonly matrixPath?: string;
  readonly ttlMs?: number;
  readonly failureTtlMs?: number;
  readonly fetchFn?: typeof fetch;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly extraPresets?: readonly AcpPublicRegistryPreset[];
}

export class AcpRegistryService {
  private readonly registryUrl: string;
  private readonly cachePath: string;
  private readonly matrixPath: string;
  private readonly ttlMs: number;
  private readonly failureTtlMs: number;
  private readonly fetchFn: typeof fetch | null;
  private readonly platform?: NodeJS.Platform;
  private readonly arch?: string;
  private readonly extraPresets: readonly AcpPublicRegistryPreset[];
  private memoryCache: {
    readonly etag?: string;
    readonly fetchedAtMs: number;
    readonly fetchedAt: string;
    readonly document: RawRegistryDocument;
  } | null = null;
  private lastFailureAtMs: number | null = null;
  private generation = 0;
  private inFlight: {
    readonly force: boolean;
    readonly promise: Promise<AcpRegistrySnapshot>;
  } | null = null;

  constructor(opts: AcpRegistryServiceOptions = {}) {
    const stateDir = defaultStateDir();
    this.registryUrl =
      opts.registryUrl ?? process.env.CAIRN_ACP_REGISTRY_URL?.trim() ?? DEFAULT_ACP_REGISTRY_URL;
    this.cachePath = opts.cachePath ?? join(stateDir, 'registry.json');
    this.matrixPath = opts.matrixPath ?? join(stateDir, 'matrix.json');
    this.ttlMs = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.failureTtlMs = opts.failureTtlMs ?? Math.min(this.ttlMs, DEFAULT_FAILURE_TTL_MS);
    const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
    this.fetchFn = opts.fetchFn ?? (isTestEnv ? null : fetch);
    this.platform = opts.platform;
    this.arch = opts.arch;
    this.extraPresets = opts.extraPresets ?? [];
  }

  private readDiskCache(): DiskCachePayload | null {
    if (!existsSync(this.cachePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as Partial<DiskCachePayload>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !parsed.document ||
        !Array.isArray(parsed.document.agents) ||
        parsed.document.agents.length === 0
      ) {
        return null;
      }
      if (typeof parsed.fetchedAt !== 'string' || !Number.isFinite(Date.parse(parsed.fetchedAt))) {
        return null;
      }
      return {
        ...(typeof parsed.etag === 'string' ? { etag: parsed.etag } : {}),
        fetchedAt: parsed.fetchedAt,
        document: parsed.document,
      };
    } catch {
      return null;
    }
  }

  private writeDiskCache(payload: DiskCachePayload): void {
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true });
      const tmp = `${this.cachePath}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.cachePath);
    } catch {
      void 0;
    }
  }

  private toSnapshot(
    document: RawRegistryDocument,
    source: 'live' | 'cache' | 'fallback',
    fetchedAt: string,
  ): AcpRegistrySnapshot {
    const matrix = loadAcpContractMatrix(this.matrixPath);
    const matrixById = new Map<string, AcpContractMatrixEntry>(
      (matrix?.agents ?? []).map((entry) => [entry.id, entry]),
    );
    const rawAgents = Array.isArray(document.agents) ? document.agents : [];
    const presets: AcpPublicRegistryPreset[] = [];
    const seen = new Set<string>();
    for (const preset of this.extraPresets) {
      if (seen.has(preset.id)) continue;
      seen.add(preset.id);
      const m = matrixById.get(preset.id);
      presets.push({
        ...preset,
        installable: true,
        contractStatus: m?.status ?? ('untested' as const),
        ...(m?.reason ? { contractReason: m.reason } : {}),
        ...(m?.checkedAt ? { checkedAt: m.checkedAt } : {}),
      });
    }
    for (const raw of rawAgents) {
      const normalized = normalizeRegistryAgent(raw, matrixById, {
        platform: this.platform,
        arch: this.arch,
      });
      if (normalized && !seen.has(normalized.id)) {
        seen.add(normalized.id);
        presets.push(normalized);
      }
    }
    return {
      presets,
      version: typeof document.version === 'string' ? document.version : 'unknown',
      source,
      fetchedAt,
      total: presets.length,
      ...(matrix?.checkedAt ? { matrixUpdatedAt: matrix.checkedAt } : {}),
    };
  }

  private fallbackSnapshot(now: number): AcpRegistrySnapshot {
    const matrix = loadAcpContractMatrix(this.matrixPath);
    const matrixById = new Map<string, AcpContractMatrixEntry>(
      (matrix?.agents ?? []).map((entry) => [entry.id, entry]),
    );
    const seen = new Set<string>();
    const fallbackPresets = [...this.extraPresets, ...ACP_PUBLIC_REGISTRY_PRESETS]
      .filter((preset) => {
        if (seen.has(preset.id)) return false;
        seen.add(preset.id);
        return true;
      })
      .map((preset) => {
        const m = matrixById.get(preset.id);
        return {
          ...preset,
          installable: true,
          contractStatus: m?.status ?? ('untested' as const),
          ...(m?.reason ? { contractReason: m.reason } : {}),
          ...(m?.checkedAt ? { checkedAt: m.checkedAt } : {}),
        };
      });
    return {
      presets: fallbackPresets,
      version: 'fallback',
      source: 'fallback',
      fetchedAt: new Date(now).toISOString(),
      total: fallbackPresets.length,
      ...(matrix?.checkedAt ? { matrixUpdatedAt: matrix.checkedAt } : {}),
    };
  }

  private snapshotFromAvailableCache(
    disk: DiskCachePayload | null,
    now: number,
  ): AcpRegistrySnapshot {
    if (this.memoryCache !== null) {
      return this.toSnapshot(this.memoryCache.document, 'cache', this.memoryCache.fetchedAt);
    }
    if (disk !== null) {
      const parsedMs = Date.parse(disk.fetchedAt);
      this.memoryCache = {
        ...(disk.etag ? { etag: disk.etag } : {}),
        fetchedAtMs: Number.isFinite(parsedMs) ? parsedMs : 0,
        fetchedAt: disk.fetchedAt,
        document: disk.document,
      };
      return this.toSnapshot(disk.document, 'cache', disk.fetchedAt);
    }
    return this.fallbackSnapshot(now);
  }

  private async fetchSnapshot(
    forceRefresh: boolean,
    disk: DiskCachePayload | null,
    runGeneration: number,
  ): Promise<AcpRegistrySnapshot> {
    const etag = this.memoryCache?.etag ?? disk?.etag;
    const fetchFn = this.fetchFn;
    if (fetchFn !== null) {
      try {
        const headers: Record<string, string> = { accept: 'application/json' };
        if (etag && !forceRefresh) {
          headers['if-none-match'] = etag;
        }
        const res = await fetchFn(this.registryUrl, {
          headers,
          signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS),
        });
        const completedAt = Date.now();
        if (res.status === 304) {
          const cachedDoc = this.memoryCache?.document ?? disk?.document;
          if (cachedDoc) {
            const fetchedAt = new Date(completedAt).toISOString();
            if (this.generation === runGeneration) {
              this.lastFailureAtMs = null;
              this.memoryCache = {
                ...(etag ? { etag } : {}),
                fetchedAtMs: completedAt,
                fetchedAt,
                document: cachedDoc,
              };
            }
            return this.toSnapshot(cachedDoc, 'cache', fetchedAt);
          }
        }
        if (res.ok) {
          const document = (await res.json()) as RawRegistryDocument;
          if (Array.isArray(document.agents) && document.agents.length > 0) {
            const fetchedAt = new Date(completedAt).toISOString();
            const nextEtag = res.headers.get('etag') ?? undefined;
            if (this.generation === runGeneration) {
              this.lastFailureAtMs = null;
              this.memoryCache = {
                ...(nextEtag ? { etag: nextEtag } : {}),
                fetchedAtMs: completedAt,
                fetchedAt,
                document,
              };
              this.writeDiskCache({
                ...(nextEtag ? { etag: nextEtag } : {}),
                fetchedAt,
                document,
              });
            }
            return this.toSnapshot(document, 'live', fetchedAt);
          }
        } else {
          await res.body?.cancel().catch(() => {});
        }
        if (this.generation === runGeneration) {
          this.lastFailureAtMs = Date.now();
        }
      } catch {
        if (this.generation === runGeneration) {
          this.lastFailureAtMs = Date.now();
        }
      }
    }
    return this.snapshotFromAvailableCache(disk, Date.now());
  }

  async getSnapshot(opts?: { readonly forceRefresh?: boolean }): Promise<AcpRegistrySnapshot> {
    const forceRefresh = opts?.forceRefresh === true;
    const now = Date.now();
    if (
      !forceRefresh &&
      this.memoryCache !== null &&
      now >= this.memoryCache.fetchedAtMs &&
      now - this.memoryCache.fetchedAtMs < this.ttlMs
    ) {
      return this.toSnapshot(this.memoryCache.document, 'cache', this.memoryCache.fetchedAt);
    }

    const disk = this.memoryCache === null ? this.readDiskCache() : null;
    if (!forceRefresh && disk !== null) {
      const diskFetchedAtMs = Date.parse(disk.fetchedAt);
      if (
        Number.isFinite(diskFetchedAtMs) &&
        now >= diskFetchedAtMs &&
        now - diskFetchedAtMs < this.ttlMs
      ) {
        this.memoryCache = {
          ...(disk.etag ? { etag: disk.etag } : {}),
          fetchedAtMs: diskFetchedAtMs,
          fetchedAt: disk.fetchedAt,
          document: disk.document,
        };
        return this.toSnapshot(disk.document, 'cache', disk.fetchedAt);
      }
    }

    if (
      !forceRefresh &&
      this.lastFailureAtMs !== null &&
      now >= this.lastFailureAtMs &&
      now - this.lastFailureAtMs < this.failureTtlMs
    ) {
      return this.snapshotFromAvailableCache(disk, now);
    }

    if (this.inFlight !== null && (!forceRefresh || this.inFlight.force)) {
      return this.inFlight.promise;
    }

    if (this.fetchFn === null) {
      return this.snapshotFromAvailableCache(disk, now);
    }

    if (forceRefresh) {
      this.generation += 1;
    }
    const runGeneration = this.generation;
    const promise = this.fetchSnapshot(forceRefresh, disk, runGeneration).finally(() => {
      if (this.inFlight?.promise === promise) {
        this.inFlight = null;
      }
    });
    this.inFlight = { force: forceRefresh, promise };
    return promise;
  }
}

let sharedRegistryService: AcpRegistryService | null = null;

export function getAcpRegistryService(): AcpRegistryService {
  if (sharedRegistryService === null) {
    sharedRegistryService = new AcpRegistryService({ extraPresets: ACP_AUTO_DETECT_PRESETS });
  }
  return sharedRegistryService;
}
