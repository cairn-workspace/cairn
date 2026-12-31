import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BoundGitCredentials,
  MachineOarGitCredential,
  MachineOarWorkerCredentialRequest,
  ProjectRepoKind,
} from '@cairn/shared';
import { gitCredentialEnv, isGitAuthFailure } from '@cairn/shared/git';
import type { FetchOarWorkerCredential } from '../engine/oar-runtime-env.js';
import { ensurePrivateDir, writePrivateFile } from '../machine/private-fs.js';
import { repoLabel } from './index.js';

const TIMER_REFRESH_INTERVAL_MS = 60_000;
const REFRESH_THRESHOLD_MS = 15 * 60_000;
const REFRESH_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000];
const MACHINE_GH_PROBE_TIMEOUT_MS = 5_000;

function safeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function tryParseHttpsHostname(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname !== '' ? parsed.hostname : null;
  } catch {
    return null;
  }
}

function detailOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : String(error);
}

function disposedError(): Error {
  return new Error('Git credential already disposed');
}

export function machineGhSignedIn(hostname: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('gh', ['auth', 'token', '--hostname', hostname], {
        stdio: 'ignore',
        timeout: MACHINE_GH_PROBE_TIMEOUT_MS,
      });
    } catch {
      resolve(false);
      return;
    }
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

export interface OarSessionGitCredentialOptions {
  readonly dir: string;
  readonly credential: BoundGitCredentials;
  readonly fetchFresh: (force: boolean, signal: AbortSignal) => Promise<BoundGitCredentials>;
  readonly machineGhSignedIn: boolean;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly retryDelaysMs?: readonly number[];
}

export class OarSessionGitCredential {
  private credential: BoundGitCredentials;
  private readonly dir: string;
  private readonly tokenFile: string;
  private readonly configDir: string;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly lifetime = new AbortController();
  private pending: {
    readonly force: boolean;
    readonly promise: Promise<BoundGitCredentials>;
  } | null = null;
  private hasGhConfig = false;

  constructor(private readonly options: OarSessionGitCredentialOptions) {
    this.dir = options.dir;
    this.tokenFile = join(this.dir, 'git-token');
    this.configDir = join(this.dir, 'gh');
    this.credential = { ...options.credential, passwordFile: this.tokenFile };
    try {
      ensurePrivateDir(this.dir);
      ensurePrivateDir(this.configDir);
      this.replace(options.credential);
    } catch (error) {
      rmSync(this.dir, { recursive: true, force: true });
      throw error;
    }
    this.timer = setInterval(() => {
      if (!this.needsRefresh()) return;
      this.refreshIfNeeded().catch((error: unknown) => {
        this.log(`git credential timer refresh failed: ${detailOf(error)}`);
      });
    }, TIMER_REFRESH_INTERVAL_MS);
    this.timer.unref?.();
  }

  current(): BoundGitCredentials {
    return this.credential;
  }

  needsRefresh(): boolean {
    return (
      this.credential.expiresAt !== undefined &&
      this.credential.expiresAt - this.now() < REFRESH_THRESHOLD_MS
    );
  }

  env(parent: NodeJS.ProcessEnv = {}): Record<string, string> {
    const entries = Object.entries(gitCredentialEnv(this.current(), parent)).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    );
    const out = Object.fromEntries(entries);
    if (this.hasGhConfig) out.GH_CONFIG_DIR = this.configDir;
    return out;
  }

  refresh(): Promise<BoundGitCredentials> {
    return this.schedule(true);
  }

  refreshIfNeeded(): Promise<BoundGitCredentials> {
    if (this.lifetime.signal.aborted) return Promise.reject(disposedError());
    if (!this.needsRefresh()) return Promise.resolve(this.credential);
    return this.schedule(false);
  }

  dispose(): void {
    this.lifetime.abort(disposedError());
    clearInterval(this.timer);
    rmSync(this.dir, { recursive: true, force: true });
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private log(line: string): void {
    this.options.log?.(line);
  }

  private schedule(force: boolean): Promise<BoundGitCredentials> {
    if (this.lifetime.signal.aborted) return Promise.reject(disposedError());
    const previous = this.pending;
    if (previous !== null && (previous.force || !force)) return previous.promise;
    const settled = previous === null ? Promise.resolve() : previous.promise.then(noop, noop);
    const promise = settled
      .then(() => this.fetchWithBackoff(force))
      .then((next) => {
        if (this.lifetime.signal.aborted) throw disposedError();
        this.replace(next);
        return this.credential;
      })
      .finally(() => {
        if (this.pending?.promise === promise) this.pending = null;
      });
    this.pending = { force, promise };
    return promise;
  }

  private async fetchWithBackoff(force: boolean): Promise<BoundGitCredentials> {
    const delays = this.options.retryDelaysMs ?? REFRESH_RETRY_DELAYS_MS;
    const signal = this.lifetime.signal;
    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) throw disposedError();
      try {
        return await this.options.fetchFresh(force, signal);
      } catch (error) {
        if (signal.aborted) throw disposedError();
        const delay = delays[attempt];
        this.log(
          `git credential refresh attempt ${attempt + 1}/${delays.length + 1} failed: ${detailOf(error)}`,
        );
        if (delay === undefined) throw error;
        await abortableDelay(delay, signal);
      }
    }
  }

  private replace(credential: BoundGitCredentials): void {
    if (/[\r\n\0]/.test(credential.username + credential.password)) {
      throw new Error('session git credential contains a line break; refusing to materialize');
    }
    writePrivateFile(this.tokenFile, credential.password);
    const hostname = this.options.machineGhSignedIn ? null : tryParseHttpsHostname(credential.url);
    if (hostname !== null) {
      writePrivateFile(
        join(this.configDir, 'hosts.yml'),
        JSON.stringify({
          [hostname]: {
            oauth_token: credential.password,
            user: credential.username,
            git_protocol: 'https',
            users: {
              [credential.username]: {
                oauth_token: credential.password,
              },
            },
          },
        }),
      );
    }
    this.hasGhConfig = hostname !== null;
    this.credential = {
      ...credential,
      passwordFile: this.tokenFile,
    };
  }
}

function noop(): void {}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(disposedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function toBoundGitCredentials(git: MachineOarGitCredential): BoundGitCredentials {
  return {
    username: git.username,
    password: git.password,
    url: git.url,
    ...(git.kind !== undefined ? { kind: git.kind } : {}),
    ...(git.expiresAt !== undefined ? { expiresAt: git.expiresAt } : {}),
  };
}

export async function openOarSessionGitCredential(input: {
  home: string;
  sessionId: string;
  runEpoch: number;
  fetchCredential: FetchOarWorkerCredential;
  prepareSignal?: AbortSignal;
  lifetimeSignal?: AbortSignal;
  machineGhSignedIn?: (hostname: string) => Promise<boolean>;
  now?: () => number;
  log?: (line: string) => void;
  retryDelaysMs?: readonly number[];
  onAdditionalGit?: (creds: BoundGitCredentials[]) => void;
}): Promise<OarSessionGitCredential | null> {
  const request = (forceGitRefresh: boolean): MachineOarWorkerCredentialRequest => ({
    sessionId: input.sessionId,
    runEpoch: input.runEpoch,
    requestId: randomUUID(),
    ...(forceGitRefresh ? { forceGitRefresh: true } : {}),
  });
  let initial: BoundGitCredentials | null = null;
  try {
    const response = await input.fetchCredential(request(false), input.prepareSignal);
    initial = response.git === undefined ? null : toBoundGitCredentials(response.git);
    if (response.additionalGit && response.additionalGit.length > 0) {
      input.onAdditionalGit?.(response.additionalGit.map(toBoundGitCredentials));
    }
  } catch (error) {
    input.log?.(`OAR session ${input.sessionId} git credential fetch skipped: ${detailOf(error)}`);
    return null;
  }
  if (initial === null) return null;
  const hostname = tryParseHttpsHostname(initial.url);
  const ghSignedIn =
    hostname !== null && (await (input.machineGhSignedIn ?? machineGhSignedIn)(hostname));
  const dir = join(
    input.home,
    'oar',
    'git-creds',
    `${safeSegment(input.sessionId)}-${input.runEpoch}`,
  );
  return new OarSessionGitCredential({
    dir,
    credential: initial,
    fetchFresh: async (forceGitRefresh, signal) => {
      const response = await input.fetchCredential(
        request(forceGitRefresh),
        input.lifetimeSignal === undefined
          ? signal
          : AbortSignal.any([signal, input.lifetimeSignal]),
      );
      if (response.git === undefined) {
        throw new Error('GitHub credential refresh unavailable');
      }
      return toBoundGitCredentials(response.git);
    },
    machineGhSignedIn: ghSignedIn,
    ...(input.now !== undefined ? { now: input.now } : {}),
    log: (line) => input.log?.(`OAR session ${input.sessionId} ${line}`),
    ...(input.retryDelaysMs !== undefined ? { retryDelaysMs: input.retryDelaysMs } : {}),
  });
}

export function formatOarGithubPrepareError(
  repoKind: ProjectRepoKind | undefined,
  cloneUrl: string,
  credentials: BoundGitCredentials | null,
  message: string,
): string {
  if (repoKind !== 'github') return message;
  const label = repoLabel(cloneUrl);
  if (credentials === null && isGitAuthFailure(message)) {
    return `GitHub repository ${label} requires Cairn's GitHub connection — connect GitHub in Settings → Apps → GitHub (${message})`;
  }
  if (
    credentials !== null &&
    (credentials.kind === 'app' || credentials.password.startsWith('ghu_')) &&
    /repository not found|returned error: 403|\berror: 403\b/i.test(message)
  ) {
    return `GitHub repository ${label} is not accessible — only repositories granted to Cairn are accessible through the Cairn GitHub App; grant ${label} on GitHub (${message})`;
  }
  return message;
}
