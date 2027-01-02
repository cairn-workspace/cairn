import {
  ATTACHMENT_MAX_BYTES,
  CAIRN_HEADERS,
  COMPUTER_ACK_HEADER,
  MACHINE_API_ROUTES,
  type MachineAccountChangeReply,
  type MachineAccountLoginEventBody,
  type MachineAccountSyncEventBody,
  type MachineAntigravityUsageProbeResult,
  type MachineAntigravityVerifyBody,
  type MachineAppOutputReply,
  type MachineBrowserEnsureReply,
  type MachineBrowserSecretsResponse,
  type MachineComputerFramesBody,
  type MachineComputerFramesResponse,
  type MachineDiskCleanupReply,
  type MachineEnrollBody,
  type MachineEnrollResponse,
  type MachineModelCheckReply,
  type MachineOarSessionStatusBody,
  type MachineOarWorkerControlResultBody,
  type MachineOarWorkerCredentialRequest,
  type MachineOarWorkerCredentialResponse,
  type MachineOfflineBody,
  type MachineOfflineResponse,
  type MachinePresenceBody,
  type MachinePresenceResponse,
  type MachineRecord,
  type MachineScriptWatchEventBody,
  type MachineStreamEvent,
  type MachineSyncPayload,
  type MachineSyncResponse,
  type MachineToolResultBody,
  type MachineWorkspaceFileReply,
  type MachineWorkspaceReclaimResponse,
  type MachineWorkspaceTestMergeReply,
  type MachineWorktreeItem,
  type MachineWorktreesRemoveReply,
  machineApiPath,
  machineBrowserSecretsResponseSchema,
  machineComputerFramesResponseSchema,
  machineEnrollPollResponseSchema,
  machineEnrollResponseSchema,
  machineEnrollStartResponseSchema,
  machineOarWorkerCredentialResponseSchema,
  machineOfflineResponseSchema,
  machinePresenceResponseSchema,
  machineRecordSchema,
  machineStreamEventSchema,
  machineSyncResponseSchema,
  machineWorkspaceReclaimResponseSchema,
  type OutsideUsageRow,
  type StreamAppendRequest,
  type StreamAppendResponse,
  type StreamCreateSessionResponse,
  streamAppendResponseSchema,
  streamCreateSessionResponseSchema,
  type TaskAppsReportBody,
  TEAM_STREAM_PING_INTERVAL_MS,
} from '@cairn/shared';
import { type DeviceKey, type DeviceProof, proveDeviceKey } from '@cairn/shared/runner-credential';

export class MachineApiError extends Error {
  readonly code?: string;

  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`machine api ${status}: ${body.slice(0, 200)}`);
    this.name = 'MachineApiError';
    try {
      const parsed = JSON.parse(body) as { code?: unknown };
      if (typeof parsed.code === 'string' && parsed.code !== '') this.code = parsed.code;
    } catch {}
  }
}

const STREAM_SILENCE_MS = 3 * TEAM_STREAM_PING_INTERVAL_MS;
const MAX_SSE_BUFFER_CHARS = 4 * 1024 * 1024;

class MachineStreamSilentError extends Error {
  constructor() {
    super('the event stream went silent');
    this.name = 'MachineStreamSilentError';
  }
}

const KNOWN_STREAM_EVENT_TYPES: ReadonlySet<string> = new Set(
  machineStreamEventSchema.options.map((option) => option.shape.type.value),
);

function hasKnownStreamEventType(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false;
  const type = (raw as { type?: unknown }).type;
  return typeof type === 'string' && KNOWN_STREAM_EVENT_TYPES.has(type);
}

export const DEFAULT_UNAUTHORIZED_RETRY_DELAYS_MS: readonly number[] = [
  500, 2_000, 5_000, 15_000, 30_000,
];

export const DEFAULT_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 3_000];

export const TRANSIENT_MACHINE_HTTP_STATUSES: readonly number[] = [502, 503, 504];
const TRANSIENT_MACHINE_ERROR_RE =
  /\b(?:connection closed|econnreset|econnrefused|ehostunreach|enetunreach|etimedout|epipe|socket hang up|other side closed|fetch failed|und_err_socket)\b/i;

export function isTransientMachineFetchError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false;
  const msg = error instanceof Error ? error.message : String(error);
  if (TRANSIENT_MACHINE_ERROR_RE.test(msg)) return true;
  if (error instanceof Error && error.cause !== undefined) {
    const causeMsg = error.cause instanceof Error ? error.cause.message : String(error.cause);
    return TRANSIENT_MACHINE_ERROR_RE.test(causeMsg);
  }
  return false;
}

export interface MachineClientOpts {
  serverUrl: string;
  fallbackServerUrls?: readonly string[];
  onServerUrlChange?: (nextUrl: string) => void;
  getToken?: () => string;
  fetchImpl?: typeof fetch;
  onUnauthorized?: () => Promise<boolean>;
  unauthorizedRetryDelaysMs?: readonly number[];
  transientRetryDelaysMs?: readonly number[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface MachineApi {
  deviceProof?(key: DeviceKey): Promise<DeviceProof | undefined>;
  enroll(body: MachineEnrollBody & { apiKey: string }): Promise<MachineEnrollResponse>;
  enrollStart(body: {
    teamId?: string;
    name?: string;
    hostKey?: string;
    legacyHostKeys?: string[];
    devicePublicKey?: string;
    deviceChallenge?: string;
    deviceSignature?: string;
  }): Promise<{
    enrollId: string;
    url: string;
    code?: string;
    pollSecret?: string;
  }>;
  enrollPoll(
    enrollId: string,
    pollSecret?: string,
  ): Promise<
    | { status: 'pending'; name?: string; code?: string }
    | { status: 'authorized'; machine?: MachineEnrollResponse; name?: string }
    | { status: 'expired' }
    | { status: 'rejected' }
  >;
  me(): Promise<MachineRecord>;
  presence(body: MachinePresenceBody, signal?: AbortSignal): Promise<MachinePresenceResponse>;
  syncSkillsAndMcp?(body: MachineSyncPayload, signal?: AbortSignal): Promise<MachineSyncResponse>;
  outsideUsage?(rows: OutsideUsageRow[], signal?: AbortSignal): Promise<void>;
  offline(body: MachineOfflineBody, signal?: AbortSignal): Promise<MachineOfflineResponse>;
  computerFrames?(
    callId: string,
    body: MachineComputerFramesBody,
    signal?: AbortSignal,
  ): Promise<MachineComputerFramesResponse>;
  acknowledgeComputerCall?(
    callId: string,
    acknowledgement: string,
    signal?: AbortSignal,
  ): Promise<MachineComputerFramesResponse>;
  downloadComputerAttachment?(callId: string, signal?: AbortSignal): Promise<Buffer>;
  downloadBrowserSecrets?(
    callId: string,
    signal?: AbortSignal,
  ): Promise<MachineBrowserSecretsResponse>;
  uploadComputerAttachment?(
    callId: string,
    input: { fileName: string; caption?: string; bytes: Buffer },
    signal?: AbortSignal,
  ): Promise<{ id: string; key: string; token: string; sha256: string }>;
  appendOarSessionRecords(
    sessionId: string,
    body: StreamAppendRequest,
    signal?: AbortSignal,
  ): Promise<StreamAppendResponse>;
  reportOarSessionStatus(
    sessionId: string,
    body: MachineOarSessionStatusBody,
    signal?: AbortSignal,
  ): Promise<StreamCreateSessionResponse>;
  fetchOarWorkerCredential?(
    body: MachineOarWorkerCredentialRequest,
    signal?: AbortSignal,
  ): Promise<MachineOarWorkerCredentialResponse>;
  machineToolResult(
    requestId: string,
    body: MachineToolResultBody,
    signal?: AbortSignal,
  ): Promise<unknown>;
  browserEnsureResult?(
    requestId: string,
    body: MachineBrowserEnsureReply,
    signal?: AbortSignal,
  ): Promise<unknown>;
  reportOarWorkerControlResult(
    sessionId: string,
    body: MachineOarWorkerControlResultBody,
    signal?: AbortSignal,
  ): Promise<unknown>;
  stream(
    signal: AbortSignal,
    onEvent: (ev: MachineStreamEvent) => void,
    onConnected?: () => void,
  ): Promise<void>;
}

export class MachineClient implements MachineApi {
  private readonly fetchImpl: typeof fetch;
  private readonly unknownStreamEventWarnings = new Set<string>();
  private activeServerUrl: string;
  private readonly candidateUrls: string[];
  private failoverInFlight: Promise<boolean> | null = null;

  constructor(private readonly opts: MachineClientOpts) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.activeServerUrl = opts.serverUrl.trim().replace(/\/+$/, '');
    this.candidateUrls = [
      ...new Set(
        [this.activeServerUrl, ...(opts.fallbackServerUrls ?? [])]
          .map((u) => u.trim().replace(/\/+$/, ''))
          .filter(Boolean),
      ),
    ];
  }

  get serverUrl(): string {
    return this.activeServerUrl;
  }

  setFallbackServerUrls(urls: readonly string[] | undefined): void {
    const next = [
      ...new Set(
        [this.activeServerUrl, ...(urls ?? [])]
          .map((u) => u.trim().replace(/\/+$/, ''))
          .filter(Boolean),
      ),
    ];
    this.candidateUrls.splice(0, this.candidateUrls.length, ...next);
  }

  async failoverServerUrl(signal?: AbortSignal): Promise<boolean> {
    if (this.candidateUrls.length <= 1 || signal?.aborted) return false;
    if (this.failoverInFlight !== null) return this.failoverInFlight;
    const run = (async () => {
      const current = this.activeServerUrl;
      const ordered = [...this.candidateUrls.filter((u) => u !== current), current];
      for (const candidate of ordered) {
        if (signal?.aborted) return false;
        const probeController = new AbortController();
        const timer = setTimeout(() => probeController.abort(), 2_500);
        timer.unref?.();
        try {
          const probeSignal = signal
            ? AbortSignal.any([signal, probeController.signal])
            : probeController.signal;
          const res = await this.fetchImpl(
            new URL('/api/remote/descriptor', `${candidate}/`).toString(),
            {
              method: 'GET',
              signal: probeSignal,
            },
          );
          if (res.ok) {
            if (candidate !== current) {
              this.activeServerUrl = candidate;
              this.opts.onServerUrlChange?.(candidate);
              return true;
            }
            return false;
          }
        } catch {
          // Try next endpoint in priority order.
        } finally {
          clearTimeout(timer);
        }
      }
      return false;
    })().finally(() => {
      if (this.failoverInFlight === run) this.failoverInFlight = null;
    });
    this.failoverInFlight = run;
    return run;
  }

  private url(path: string): string {
    return new URL(path, this.activeServerUrl).toString();
  }

  private async request<T>(
    method: string,
    path: string,
    opts: {
      bearer?: string;
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      parse?: (raw: unknown) => T;
      retryTransient?: boolean;
    } = {},
  ): Promise<T> {
    const sleep = this.opts.sleep ?? abortableSleep;
    const sendOnce = () => {
      const token = opts.bearer ?? this.opts.getToken?.();
      const headers: Record<string, string> = { ...opts.headers };
      if (token) headers.authorization = `Bearer ${token}`;
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      return this.fetchImpl(this.url(path), {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    };
    const send = async (): Promise<Response> => {
      const attemptOnce = async (): Promise<Response> => {
        try {
          return await sendOnce();
        } catch (error) {
          if (
            this.candidateUrls.length > 1 &&
            !opts.signal?.aborted &&
            isTransientMachineFetchError(error) &&
            (await this.failoverServerUrl(opts.signal))
          ) {
            return sendOnce();
          }
          throw error;
        }
      };
      if (opts.retryTransient !== true) return attemptOnce();
      const delays = this.opts.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
      for (let attempt = 0; ; attempt += 1) {
        try {
          const response = await attemptOnce();
          if (
            !TRANSIENT_MACHINE_HTTP_STATUSES.includes(response.status) ||
            attempt >= delays.length ||
            opts.signal?.aborted
          ) {
            return response;
          }
          await response.text().catch(() => {});
        } catch (error) {
          if (
            attempt >= delays.length ||
            opts.signal?.aborted ||
            !isTransientMachineFetchError(error)
          ) {
            throw error;
          }
        }
        await sleep(delays[attempt] ?? 0, opts.signal);
        if (opts.signal?.aborted) {
          return sendOnce();
        }
      }
    };
    let res = await send();
    const refresh = opts.bearer === undefined ? this.opts.onUnauthorized : undefined;
    if (res.status === 401 && refresh !== undefined) {
      for (const delayMs of this.opts.unauthorizedRetryDelaysMs ??
        DEFAULT_UNAUTHORIZED_RETRY_DELAYS_MS) {
        const rejectedBody = await res.text();
        const replay = await refresh().catch(() => false);
        if (replay) await sleep(delayMs, opts.signal);
        if (!replay || opts.signal?.aborted) throw new MachineApiError(401, rejectedBody);
        res = await send();
        if (res.status !== 401) break;
      }
    }
    if (!res.ok) {
      throw new MachineApiError(res.status, await res.text());
    }
    const raw = (await res.json()) as unknown;
    return opts.parse ? opts.parse(raw) : (raw as T);
  }

  deviceProof(key: DeviceKey): Promise<DeviceProof | undefined> {
    return proveDeviceKey(this.activeServerUrl, key, this.fetchImpl);
  }

  async enroll(body: MachineEnrollBody & { apiKey: string }): Promise<MachineEnrollResponse> {
    const { apiKey, ...enrollment } = body;
    return this.request('POST', MACHINE_API_ROUTES.enroll, {
      bearer: apiKey,
      body: enrollment,
      parse: (raw) => machineEnrollResponseSchema.parse(raw),
    });
  }

  async enrollStart(body: {
    teamId?: string;
    name?: string;
    hostKey?: string;
    legacyHostKeys?: string[];
    devicePublicKey?: string;
    deviceChallenge?: string;
    deviceSignature?: string;
  }): Promise<{
    enrollId: string;
    url: string;
    code?: string;
    pollSecret?: string;
  }> {
    return this.request('POST', MACHINE_API_ROUTES.enrollStart, {
      body,
      parse: (raw) => machineEnrollStartResponseSchema.parse(raw),
    });
  }

  async enrollPoll(
    enrollId: string,
    pollSecret?: string,
  ): Promise<
    | { status: 'pending'; name?: string; code?: string }
    | { status: 'authorized'; machine?: MachineEnrollResponse; name?: string }
    | { status: 'expired' }
    | { status: 'rejected' }
  > {
    return this.request('POST', MACHINE_API_ROUTES.enrollPoll, {
      body: { enrollId, ...(pollSecret !== undefined ? { pollSecret } : {}) },
      parse: (raw) => machineEnrollPollResponseSchema.parse(raw) as never,
    });
  }

  async me(): Promise<MachineRecord> {
    return this.request('GET', MACHINE_API_ROUTES.me, {
      parse: (raw) => machineRecordSchema.parse(raw),
    });
  }

  /** Report live runner presence and capabilities to advance server lastSeenAt. */
  async presence(
    body: MachinePresenceBody,
    signal?: AbortSignal,
  ): Promise<MachinePresenceResponse> {
    return this.request('POST', MACHINE_API_ROUTES.presence, {
      body,
      ...(signal ? { signal } : {}),
      parse: (raw) => machinePresenceResponseSchema.parse(raw),
    });
  }

  async syncSkillsAndMcp(
    body: MachineSyncPayload,
    signal?: AbortSignal,
  ): Promise<MachineSyncResponse> {
    return this.request('POST', MACHINE_API_ROUTES.sync, {
      body,
      ...(signal ? { signal } : {}),
      parse: (raw) => machineSyncResponseSchema.parse(raw),
    });
  }

  async outsideUsage(rows: OutsideUsageRow[], signal?: AbortSignal): Promise<void> {
    await this.request('POST', MACHINE_API_ROUTES.outsideUsage, {
      body: { rows, reportedAt: Date.now() },
      ...(signal ? { signal } : {}),
      parse: () => undefined,
    });
  }

  async reclaimableWorkspaces(
    machineId: string,
    conversationIds?: readonly string[],
    signal?: AbortSignal,
    projectIds?: readonly string[],
  ): Promise<MachineWorkspaceReclaimResponse> {
    const params: string[] = [];
    if (conversationIds !== undefined && conversationIds.length > 0) {
      params.push(`ids=${encodeURIComponent(conversationIds.join(','))}`);
    }
    if (projectIds !== undefined && projectIds.length > 0) {
      params.push(`projectIds=${encodeURIComponent(projectIds.join(','))}`);
    }
    const query = params.length > 0 ? `?${params.join('&')}` : '';
    return this.request('GET', machineApiPath.workspacesReclaimable(machineId, query), {
      ...(signal ? { signal } : {}),
      parse: (raw) => machineWorkspaceReclaimResponseSchema.parse(raw),
    });
  }

  /** Notify the server on clean shutdown so the machine goes offline immediately. */
  async offline(body: MachineOfflineBody, signal?: AbortSignal): Promise<MachineOfflineResponse> {
    return this.request('POST', MACHINE_API_ROUTES.offline, {
      body,
      ...(signal ? { signal } : {}),
      parse: (raw) => machineOfflineResponseSchema.parse(raw),
    });
  }

  async computerFrames(
    callId: string,
    body: MachineComputerFramesBody,
    signal?: AbortSignal,
  ): Promise<MachineComputerFramesResponse> {
    return this.request('POST', machineApiPath.computerCall(callId), {
      body,
      signal,
      parse: (raw) => machineComputerFramesResponseSchema.parse(raw),
    });
  }

  async acknowledgeComputerCall(
    callId: string,
    acknowledgement: string,
    signal?: AbortSignal,
  ): Promise<MachineComputerFramesResponse> {
    return this.request('POST', machineApiPath.computerCall(callId), {
      body: { frames: [{ kind: 'heartbeat', seq: 1 }] },
      headers: { [COMPUTER_ACK_HEADER]: acknowledgement },
      signal,
      parse: (raw) => machineComputerFramesResponseSchema.parse(raw),
    });
  }

  async downloadComputerAttachment(callId: string, signal?: AbortSignal): Promise<Buffer> {
    const token = this.opts.getToken?.();
    const res = await this.fetchImpl(this.url(machineApiPath.computerAttachment(callId)), {
      method: 'GET',
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw new MachineApiError(res.status, await res.text());
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > ATTACHMENT_MAX_BYTES) {
      throw new MachineApiError(413, 'attachment exceeds the 10 MiB limit');
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.byteLength > ATTACHMENT_MAX_BYTES) {
      throw new MachineApiError(413, 'attachment exceeds the 10 MiB limit');
    }
    return bytes;
  }

  async downloadBrowserSecrets(
    callId: string,
    signal?: AbortSignal,
  ): Promise<MachineBrowserSecretsResponse> {
    return this.request('GET', machineApiPath.computerSecrets(callId), {
      ...(signal ? { signal } : {}),
      parse: (raw) => machineBrowserSecretsResponseSchema.parse(raw),
    });
  }

  async uploadComputerAttachment(
    callId: string,
    input: { fileName: string; caption?: string; bytes: Buffer },
    signal?: AbortSignal,
  ): Promise<{ id: string; key: string; token: string; sha256: string }> {
    const token = this.opts.getToken?.();
    const encodedCaption =
      input.caption !== undefined ? encodeURIComponent(input.caption.slice(0, 500)) : undefined;
    const headers: Record<string, string> = {
      'content-type': 'application/octet-stream',
      [CAIRN_HEADERS.filename]: encodeURIComponent(input.fileName),
      ...(encodedCaption !== undefined ? { [CAIRN_HEADERS.caption]: encodedCaption } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const res = await this.fetchImpl(this.url(machineApiPath.computerAttachment(callId)), {
      method: 'POST',
      headers,
      body: new Uint8Array(input.bytes),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw new MachineApiError(res.status, await res.text());
    return (await res.json()) as { id: string; key: string; token: string; sha256: string };
  }

  async machineToolResult(
    requestId: string,
    body: MachineToolResultBody,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', machineApiPath.tool(requestId), {
      body,
      retryTransient: true,
      ...(signal ? { signal } : {}),
    });
  }

  async browserEnsureResult(
    requestId: string,
    body: MachineBrowserEnsureReply,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', `/api/machine/browser/ensure/${encodeURIComponent(requestId)}`, {
      body,
      retryTransient: true,
      ...(signal ? { signal } : {}),
    });
  }

  async workspaceFileReply(
    requestId: string,
    body: MachineWorkspaceFileReply,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', machineApiPath.workspaceFile(requestId), {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async accountChangeReply(
    requestId: string,
    body: MachineAccountChangeReply,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', machineApiPath.accountsChange(requestId), {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async workspaceTestMergeReply(
    requestId: string,
    body: MachineWorkspaceTestMergeReply,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', machineApiPath.workspaceTestMerge(requestId), {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async claimAntigravityUsageProbe(
    requestId: string,
    body: { connectionId: string },
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', machineApiPath.antigravityUsageClaim(requestId), {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async reportAntigravityUsageProbe(
    requestId: string,
    body: { connectionId: string; result: MachineAntigravityUsageProbeResult },
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', machineApiPath.antigravityUsageResult(requestId), {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async reportAntigravityVerify(
    body: MachineAntigravityVerifyBody,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', MACHINE_API_ROUTES.antigravityVerify, {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async reportAccountSyncEvent(
    body: MachineAccountSyncEventBody,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', MACHINE_API_ROUTES.accountsSyncEvent, {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async reportAccountLoginEvent(
    body: MachineAccountLoginEventBody,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', MACHINE_API_ROUTES.accountsLoginEvent, {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async modelCheckReply(
    requestId: string,
    body: MachineModelCheckReply,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', machineApiPath.modelCheck(requestId), {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async reportWorktrees(
    machineId: string,
    worktrees: readonly MachineWorktreeItem[],
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request('POST', `/api/machine/${encodeURIComponent(machineId)}/worktrees`, {
      body: { worktrees },
      ...(signal ? { signal } : {}),
      parse: () => undefined,
    });
  }

  async worktreesRemoveReply(
    requestId: string,
    body: MachineWorktreesRemoveReply,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', `/api/machine/worktrees/remove/${encodeURIComponent(requestId)}`, {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async reportTaskApps(body: TaskAppsReportBody, signal?: AbortSignal): Promise<unknown> {
    return this.request('POST', MACHINE_API_ROUTES.apps, { body, ...(signal ? { signal } : {}) });
  }

  async appOutputReply(
    requestId: string,
    body: MachineAppOutputReply,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', machineApiPath.appOutput(requestId), {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async reportScriptWatchEvent(
    body: MachineScriptWatchEventBody,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', MACHINE_API_ROUTES.watchScriptEvent, {
      body,
      retryTransient: true,
      ...(signal ? { signal } : {}),
    });
  }

  async diskCleanupReply(
    requestId: string,
    body: MachineDiskCleanupReply,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', `/api/machine/disk-cleanup/${encodeURIComponent(requestId)}`, {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async appendOarSessionRecords(
    sessionId: string,
    body: StreamAppendRequest,
    signal?: AbortSignal,
  ): Promise<StreamAppendResponse> {
    return this.request('POST', machineApiPath.oarSessionAppend(sessionId), {
      body,
      ...(signal ? { signal } : {}),
      parse: (raw) => streamAppendResponseSchema.parse(raw),
    });
  }

  async reportOarWorkerControlResult(
    sessionId: string,
    body: MachineOarWorkerControlResultBody,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request('POST', machineApiPath.oarSessionControlResult(sessionId), {
      body,
      retryTransient: true,
      ...(signal ? { signal } : {}),
      parse: (raw) => raw,
    });
  }

  async reportOarSessionStatus(
    sessionId: string,
    body: MachineOarSessionStatusBody,
    signal?: AbortSignal,
  ): Promise<StreamCreateSessionResponse> {
    return this.request('POST', machineApiPath.oarSessionStatus(sessionId), {
      body,
      ...(signal ? { signal } : {}),
      parse: (raw) => streamCreateSessionResponseSchema.parse(raw),
    });
  }

  async fetchOarWorkerCredential(
    body: MachineOarWorkerCredentialRequest,
    signal?: AbortSignal,
  ): Promise<MachineOarWorkerCredentialResponse> {
    return this.request('POST', MACHINE_API_ROUTES.oarCredential, {
      body,
      retryTransient: true,
      ...(signal ? { signal } : {}),
      parse: (raw) => machineOarWorkerCredentialResponseSchema.parse(raw),
    });
  }

  private reportUnknownStreamEvent(raw: unknown): void {
    const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : undefined;
    const runEpoch =
      typeof record.runEpoch === 'number' &&
      Number.isInteger(record.runEpoch) &&
      record.runEpoch > 0
        ? record.runEpoch
        : undefined;
    if (sessionId && runEpoch !== undefined) {
      const eventType = typeof record.type === 'string' ? record.type : 'unknown';
      const model =
        typeof record.model === 'string' && record.model.trim() !== ''
          ? record.model.trim()
          : undefined;
      const reason = `runner rejected unparseable machine stream event (${eventType})`;
      void this.appendOarSessionRecords(sessionId, {
        sessionId,
        runEpoch,
        records: [
          {
            oarSeq: 0,
            at: Date.now(),
            kind: 'error',
            payload: {
              event: 'unknown_stream_event',
              outcome: 'failed',
              failure: 'invalid_request',
              reason,
              message: reason,
              ...(model ? { model } : {}),
            },
          },
        ],
      })
        .catch(() => {})
        .finally(() => {
          void this.reportOarSessionStatus(sessionId, {
            sessionId,
            runEpoch,
            status: 'failed',
          }).catch(() => {});
        });
      return;
    }
    const key = typeof record.type === 'string' ? record.type : '<missing>';
    if (this.unknownStreamEventWarnings.has(key)) return;
    this.unknownStreamEventWarnings.add(key);
    console.warn(`dropping unknown machine stream event type ${key}`);
  }

  async stream(
    signal: AbortSignal,
    onEvent: (ev: MachineStreamEvent) => void,
    onConnected?: () => void,
  ): Promise<void> {
    const token = this.opts.getToken?.();
    const silent = new AbortController();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const heard = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => silent.abort(new MachineStreamSilentError()), STREAM_SILENCE_MS);
      watchdog.unref?.();
    };
    heard();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const streamUrl = this.url(MACHINE_API_ROUTES.stream);
      const streamSignal = AbortSignal.any([signal, silent.signal]);
      const streamHeaders = {
        accept: 'text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      };
      let res: Response;
      try {
        res = await this.fetchImpl(streamUrl, {
          headers: streamHeaders,
          signal: streamSignal,
        });
      } catch (error) {
        if (
          this.candidateUrls.length > 1 &&
          !signal.aborted &&
          isTransientMachineFetchError(error) &&
          (await this.failoverServerUrl(signal))
        ) {
          res = await this.fetchImpl(this.url(MACHINE_API_ROUTES.stream), {
            headers: streamHeaders,
            signal: streamSignal,
          });
        } else {
          throw error;
        }
      }
      if (!res.ok || !res.body) throw new MachineApiError(res.status, 'stream unavailable');
      onConnected?.();
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      let pendingCr = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        heard();
        let text = decoder.decode(value, { stream: true });
        if (pendingCr) {
          if (text.startsWith('\n')) text = text.slice(1);
          pendingCr = false;
        }
        if (text.endsWith('\r')) {
          pendingCr = true;
        }
        buffered += text.replace(/\r\n?/g, '\n');
        if (buffered.length > MAX_SSE_BUFFER_CHARS) {
          throw new MachineApiError(502, 'stream frame exceeded buffer limit');
        }
        let index = buffered.indexOf('\n\n');
        while (index >= 0) {
          const frame = buffered.slice(0, index);
          buffered = buffered.slice(index + 2);
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5);
            dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
          }
          if (dataLines.length > 0) {
            const raw: unknown = JSON.parse(dataLines.join('\n').trim());
            const parsed = machineStreamEventSchema.safeParse(raw);
            if (parsed.success) onEvent(parsed.data);
            else if (hasKnownStreamEventType(raw)) throw parsed.error;
            else this.reportUnknownStreamEvent(raw);
          }
          index = buffered.indexOf('\n\n');
        }
      }
    } catch (error) {
      throw silent.signal.aborted && !signal.aborted ? silent.signal.reason : error;
    } finally {
      clearTimeout(watchdog);
      void reader?.cancel().catch(() => {});
    }
  }
}
