import type { MachineJson } from '@cairn/shared';
import { MACHINE_ACCESS_TOKEN_PREFIX } from '@cairn/shared';
import {
  bindDeviceKey,
  type DeviceKey,
  ensureDeviceKey,
  type MintedAccessToken,
  mintAccessToken,
  readDeviceKey,
} from '@cairn/shared/runner-credential';
import { rotatedPairingToken, type StatePaths, saveMachineJson } from './state.js';

const RENEW_AT_FRACTION = 0.6;
const RENEW_RETRY_MS = 15_000;
const REJECTED_RETRY_MS = 60_000;
const EXPIRY_MARGIN_MS = 30_000;

export interface RunnerAccessOptions {
  origin: string;
  getOrigin?: () => string;
  machineId: string;
  key: DeviceKey;
  fetchImpl: typeof fetch;
  now?: () => number;
}

function isReplayable(body: RequestInit['body']): boolean {
  return (
    body === undefined || body === null || typeof body === 'string' || body instanceof Uint8Array
  );
}

export class RunnerAccess {
  private current: MintedAccessToken | undefined;
  private expiresAt = 0;
  private inflight: Promise<boolean> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private lastExchangeFailure: { kind: 'network'; error: unknown } | { kind: 'rejected' } | null =
    null;

  constructor(private readonly opts: RunnerAccessOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  token(): string {
    return this.current?.token ?? '';
  }

  bearerHint(): string {
    return this.current?.token ?? MACHINE_ACCESS_TOKEN_PREFIX;
  }

  private nearExpiry(): boolean {
    return this.current === undefined || this.now() >= this.expiresAt - EXPIRY_MARGIN_MS;
  }

  private isExpired(): boolean {
    return this.current === undefined || this.now() >= this.expiresAt;
  }

  renew(): Promise<boolean> {
    this.inflight ??= this.exchange().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async exchange(): Promise<boolean> {
    let minted: Awaited<ReturnType<typeof mintAccessToken>>;
    try {
      minted = await mintAccessToken(
        this.opts.getOrigin?.() ?? this.opts.origin,
        this.opts.machineId,
        this.opts.key,
        this.opts.fetchImpl,
      );
    } catch (error) {
      this.lastExchangeFailure = { kind: 'network', error };
      this.schedule(RENEW_RETRY_MS);
      return false;
    }
    if (minted === 'rejected') {
      this.lastExchangeFailure = { kind: 'rejected' };
      this.schedule(REJECTED_RETRY_MS);
      return false;
    }
    this.lastExchangeFailure = null;
    this.current = minted;
    this.expiresAt = this.now() + minted.expiresInMs;
    this.schedule(Math.floor(minted.expiresInMs * RENEW_AT_FRACTION));
    return true;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.renew(), delayMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
  }

  fetch(base: typeof fetch): typeof fetch {
    return async (input, init) => {
      const wantsMachineAuth = this.hasMachineAuth(init);
      if (this.nearExpiry()) await this.renew();
      const sent = this.token();
      if (wantsMachineAuth && this.isExpired() && this.lastExchangeFailure?.kind === 'network') {
        throw this.lastExchangeFailure.error;
      }
      const first = await base(input, this.withToken(init, sent));
      if (first.status !== 401 || sent === '' || !isReplayable(init?.body)) return first;
      if (this.token() === sent && !(await this.renew())) {
        if (this.lastExchangeFailure?.kind === 'network') {
          throw this.lastExchangeFailure.error;
        }
        return first;
      }
      if (this.token() === sent) return first;
      return base(input, this.withToken(init, this.token()));
    };
  }

  private hasMachineAuth(init: RequestInit | undefined): boolean {
    return (
      init !== undefined &&
      new Headers(init.headers)
        .get('authorization')
        ?.startsWith(`Bearer ${MACHINE_ACCESS_TOKEN_PREFIX}`) === true
    );
  }

  private withToken(init: RequestInit | undefined, token: string): RequestInit | undefined {
    if (token === '' || init === undefined) return init;
    const headers = new Headers(init.headers);
    if (!headers.get('authorization')?.startsWith(`Bearer ${MACHINE_ACCESS_TOKEN_PREFIX}`))
      return init;
    headers.set('authorization', `Bearer ${token}`);
    return { ...init, headers };
  }
}

export type RunnerAccessStart =
  | { kind: 'legacy'; token: string }
  | { kind: 'device-key'; access: RunnerAccess; pairingTokenSpent: boolean };

export async function startRunnerAccess(opts: {
  home: string;
  origin: string;
  getOrigin?: () => string;
  machineId: string;
  pairingToken: string | undefined;
  fetchImpl: typeof fetch;
}): Promise<RunnerAccessStart> {
  const legacy = { kind: 'legacy', token: opts.pairingToken ?? '' } as const;
  const key =
    opts.pairingToken === undefined ? readDeviceKey(opts.home) : ensureDeviceKey(opts.home);
  if (key === undefined) return legacy;
  let bound = false;
  if (opts.pairingToken !== undefined) {
    try {
      const outcome = await bindDeviceKey(
        opts.getOrigin?.() ?? opts.origin,
        opts.pairingToken,
        key,
        opts.fetchImpl,
      );
      if (outcome === 'unsupported') return legacy;
      bound = outcome === 'bound';
    } catch {
      return legacy;
    }
  }
  const access = new RunnerAccess({
    origin: opts.origin,
    ...(opts.getOrigin !== undefined ? { getOrigin: opts.getOrigin } : {}),
    machineId: opts.machineId,
    key,
    fetchImpl: opts.fetchImpl,
  });
  const renewed = await access.renew();
  if (!renewed && opts.pairingToken !== undefined && !bound) {
    access.stop();
    return legacy;
  }
  return { kind: 'device-key', access, pairingTokenSpent: renewed };
}

export class RunnerCredential {
  private access: RunnerAccess | undefined;
  private legacyToken = '';
  private activeFetch: typeof fetch;
  private machine: MachineJson | undefined;
  private originOverride: string | undefined;
  private pairingTokenInUse: string | undefined;
  private refreshing: Promise<boolean> | undefined;

  constructor(
    private readonly opts: {
      paths: StatePaths;
      fetchImpl: typeof fetch;
      log?: (line: string) => void;
    },
  ) {
    this.activeFetch = opts.fetchImpl;
  }

  setOrigin(nextOrigin: string): void {
    this.originOverride = nextOrigin.trim().replace(/\/+$/, '');
  }

  readonly fetch: typeof fetch = (input, init) => this.activeFetch(input, init);

  bearer(): string {
    return this.access?.bearerHint() ?? this.legacyToken;
  }

  authorization(): string {
    return `Bearer ${this.access ? this.access.token() : this.legacyToken}`;
  }

  async start(machine: MachineJson): Promise<MachineJson> {
    this.machine = machine;
    this.legacyToken = machine.token ?? '';
    this.pairingTokenInUse = machine.token;
    await this.authenticate(machine.token);
    return this.machine;
  }

  refresh(): Promise<boolean> {
    this.refreshing ??= this.reload().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  stop(): void {
    this.access?.stop();
  }

  private async reload(): Promise<boolean> {
    const current = this.machine;
    if (current === undefined) return false;
    const rotated = rotatedPairingToken(this.opts.paths, current.machineId, this.pairingTokenInUse);
    if (rotated === undefined) {
      if (this.access !== undefined) await this.access.renew();
      return true;
    }
    this.opts.log?.('machine.json carries a new pairing token; re-authenticating');
    this.pairingTokenInUse = rotated;
    this.machine = { ...current, token: rotated };
    await this.authenticate(rotated);
    return true;
  }

  private async authenticate(pairingToken: string | undefined): Promise<void> {
    const machine = this.machine;
    if (machine === undefined) return;
    const started = await startRunnerAccess({
      home: this.opts.paths.home,
      origin: this.originOverride ?? machine.serverUrl,
      getOrigin: () => this.originOverride ?? machine.serverUrl,
      machineId: machine.machineId,
      pairingToken,
      fetchImpl: this.opts.fetchImpl,
    });
    const previous = this.access;
    if (started.kind === 'device-key') {
      this.access = started.access;
      this.activeFetch = started.access.fetch(this.opts.fetchImpl);
      this.legacyToken = '';
      if (started.pairingTokenSpent && machine.token !== undefined) {
        const { token: _spent, ...withoutToken } = machine;
        this.machine = withoutToken;
        saveMachineJson(this.opts.paths, withoutToken);
      }
    } else {
      this.access = undefined;
      this.activeFetch = this.opts.fetchImpl;
      this.legacyToken = started.token;
    }
    if (previous !== undefined && previous !== this.access) previous.stop();
  }
}
