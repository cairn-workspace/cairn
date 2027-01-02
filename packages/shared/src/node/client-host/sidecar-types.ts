export type SidecarPlatform = 'darwin' | 'win32' | 'linux';

export type SidecarLifecycleStatus = 'idle' | 'starting' | 'running' | 'failed' | 'stopping';

export interface BootErrorPayload {
  readonly message: string;
  readonly activeId: string;
  readonly hostUrl: string | null;
}

export interface SidecarSnapshot {
  readonly status: SidecarLifecycleStatus;
  readonly origin: string | null;
  readonly serverPid: number | null;
  readonly runnerPid: number | null;
  readonly externalRunnerPid: number | null;
  readonly runnerStarting: boolean;
  readonly runnerDisabledByUser: boolean;
  readonly lastBootError: BootErrorPayload | null;
  readonly attemptCount: number;
}

export interface SidecarPaths {
  readonly resourcesRoot: string;
  readonly homeDir: string;
  readonly nodeBin: string;
  readonly serverDir: string;
  readonly serverEntry: string;
  readonly runnerDir: string;
  readonly runnerEntry: string;
  readonly otelEnvFile: string | null;
}

export interface CommandResolution {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly detached: boolean;
  readonly windowsHide: boolean;
  readonly platform: SidecarPlatform;
  readonly ipc?: boolean;
}

export interface SidecarChildProcess {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  closeStdin?: () => void;
  onExit?: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => () => void;
  onMessage?: (cb: (message: unknown) => void) => () => void;
  waitForExit?: (timeoutMs?: number) => Promise<void>;
}

export interface SidecarProcessAdapter {
  spawn(spec: CommandResolution): SidecarChildProcess;
  killProcessGroup(pid: number, signal: NodeJS.Signals): void;
  isPidAlive(pid: number): boolean;
  allocateLoopbackPort(): Promise<number>;
  allocateServerPort?: () => Promise<number>;
  currentPid(): number;
}

export interface SidecarHttpRequestInit {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs?: number;
}

export interface SidecarHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export interface SidecarHttpAdapter {
  fetch(url: string, init?: SidecarHttpRequestInit): Promise<SidecarHttpResponse>;
}

export interface SidecarFsAdapter {
  exists(filePath: string): boolean;
  mkdir(dirPath: string): void;
  readText(filePath: string): string | null;
  writeTextPrivate(filePath: string, content: string): void;
}

export interface SidecarClockAdapter {
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface SidecarRunnerLockAdapter {
  heldByOther(homeDir: string): number | null;
}

export interface SidecarAdapters {
  readonly process: SidecarProcessAdapter;
  readonly http: SidecarHttpAdapter;
  readonly fs: SidecarFsAdapter;
  readonly clock: SidecarClockAdapter;
  readonly runnerLock?: SidecarRunnerLockAdapter;
}

export interface ManagedChildHandle {
  readonly pid: number;
  readonly command: CommandResolution;
  isExited(): boolean;
  terminate(graceMs?: number): Promise<void>;
  onExit?: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => () => void;
  onMessage?: (cb: (message: unknown) => void) => () => void;
}

export type RemoteHostProbeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: 'answered';
      readonly status: number;
      readonly origin: string;
    }
  | { readonly ok: false; readonly kind: 'unreachable'; readonly origin: string };

export interface HealthCheckResult {
  readonly ok: true;
  readonly attempts: number;
}

export interface RunnerEnrollResult {
  readonly enrolled: true;
  readonly reused: boolean;
}

export interface SidecarLifecycleOptions {
  readonly resourcesRoot: string;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly fallbackNodeBin?: string;
  readonly serverEntry?: string;
  readonly runnerEntry?: string;
  readonly adapters?: SidecarAdapters;
  readonly healthMaxAttempts?: number;
  readonly healthIntervalMs?: number;
  readonly healthTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly soleOwnerWaitMs?: number;
}

export interface SidecarLifecycleManager {
  getState(): SidecarSnapshot;
  getAuthToken(): string | null;
  runnerInFlightCount(): number;
  getBootError(): BootErrorPayload | null;
  recordBootError(payload: BootErrorPayload): void;
  clearBootError(): void;
  subscribe(listener: (snapshot: SidecarSnapshot) => void): () => void;
  startLocal(): Promise<string>;
  startLocalRunner(originOverride?: string): Promise<boolean>;
  startRemoteRunner(remote: {
    readonly origin: string;
    readonly authToken: string;
  }): Promise<boolean>;
  setRunnerEnabled(enabled?: boolean): Promise<boolean>;
  retryBoot(): Promise<string>;
  reapOrphans(candidatePids?: readonly number[]): Promise<readonly number[]>;
  shutdownAll(): Promise<void>;
}
