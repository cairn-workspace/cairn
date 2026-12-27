import type { AcpAgentSource, AcpAuthState, ThinkingLevel } from '@cairn/shared';
import type { AcpAgentConfig } from './config.js';

export const ACP_CATALOG_TTL_MS = 5 * 60 * 1000;

export interface AcpAgentInfo {
  readonly name: string;
  readonly version: string;
}

export interface AcpCatalogModeState {
  readonly currentModeId: string;
  readonly availableModes: readonly { readonly id: string; readonly name: string }[];
}

export interface AcpCatalogOptionChoice {
  readonly id: string;
  readonly name: string;
}

export interface AcpCatalogConfigOption {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly category: string | null;
  readonly currentValue: string | null;
  readonly choices: readonly AcpCatalogOptionChoice[];
}

export interface AcpCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly free?: boolean;
  readonly thinkingLevels?: readonly ThinkingLevel[];
  readonly thinkingDefault?: ThinkingLevel;
}

export interface AcpAgentCapabilitiesSummary {
  readonly loadSession?: boolean;
  readonly httpMcp?: boolean;
  readonly imagePrompt?: boolean;
}

export type AcpAgentCatalogEntry =
  | {
      readonly status: 'available';
      readonly agentId: string;
      readonly name: string;
      readonly source?: AcpAgentSource;
      readonly protocolVersion: number;
      readonly agentInfo: AcpAgentInfo | null;
      readonly capabilities?: AcpAgentCapabilitiesSummary;
      readonly authMethods: readonly string[];
      readonly modes: AcpCatalogModeState | null;
      readonly configOptions: readonly AcpCatalogConfigOption[];
      readonly models?: readonly AcpCatalogModel[];
      readonly probedAt: number;
    }
  | {
      readonly status: 'unavailable';
      readonly agentId: string;
      readonly name: string;
      readonly source?: AcpAgentSource;
      readonly authState?: AcpAuthState;
      readonly version?: string;
      readonly error: string;
      readonly probedAt: number;
    };

export interface AcpCatalogSnapshot {
  readonly agents: readonly AcpAgentCatalogEntry[];
}

export type AcpAgentProbe = (agent: AcpAgentConfig, cwd: string) => Promise<AcpAgentCatalogEntry>;

export interface AcpAgentCatalogOptions {
  readonly probe: AcpAgentProbe;
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly configVersion?: () => string | null;
}

interface CacheSlot {
  readonly entry: AcpAgentCatalogEntry;
  readonly expiresAt: number;
}

export class AcpAgentCatalog {
  private readonly probe: AcpAgentProbe;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly configVersion: (() => string | null) | undefined;
  private readonly slots = new Map<string, CacheSlot>();
  private readonly inFlight = new Map<string, Promise<AcpAgentCatalogEntry>>();
  private lastConfigVersion: string | null | undefined;

  constructor(options: AcpAgentCatalogOptions) {
    this.probe = options.probe;
    this.ttlMs = options.ttlMs ?? ACP_CATALOG_TTL_MS;
    this.now = options.now ?? Date.now;
    this.configVersion = options.configVersion;
  }

  private checkConfigVersion(): void {
    if (this.configVersion === undefined) return;
    const version = this.configVersion();
    if (this.lastConfigVersion !== undefined && version !== this.lastConfigVersion) {
      this.invalidate();
    }
    this.lastConfigVersion = version;
  }

  async get(agent: AcpAgentConfig, cwd: string): Promise<AcpAgentCatalogEntry> {
    this.checkConfigVersion();
    const cached = this.slots.get(agent.id);
    if (cached !== undefined && cached.expiresAt > this.now()) return cached.entry;
    const inFlight = this.inFlight.get(agent.id);
    if (inFlight !== undefined) return inFlight;
    const probing = this.probe(agent, cwd).finally(() => {
      this.inFlight.delete(agent.id);
    });
    this.inFlight.set(agent.id, probing);
    const entry = await probing;
    this.slots.set(agent.id, {
      entry,
      expiresAt: this.now() + this.ttlMs,
    });
    return entry;
  }

  invalidate(agentId?: string): void {
    if (agentId === undefined) {
      this.slots.clear();
      return;
    }
    this.slots.delete(agentId);
  }

  cached(): AcpAgentCatalogEntry[] {
    return [...this.slots.values()].map((slot) => slot.entry);
  }
}
