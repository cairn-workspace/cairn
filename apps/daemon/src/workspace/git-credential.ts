import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BoundGitCredentials,
  MachineOarWorkerCredentialRequest,
  MachineOarWorkerCredentialResponse,
  ProjectRepoKind,
} from '@cairn/shared';
import { gitCredentialEnv, isGitAuthFailure } from '@cairn/shared/git';
import type { FetchOarWorkerCredential } from '../engine/oar-runtime-env.js';
import { ensurePrivateDir, writePrivateFile } from '../machine/private-fs.js';
import { repoLabel } from './index.js';

const TIMER_REFRESH_INTERVAL_MS = 60_000;
const REFRESH_THRESHOLD_MS = 15 * 60_000;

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

export class OarSessionGitCredential {
  private credential: BoundGitCredentials;
  private readonly tokenFile: string;
  private readonly configDir: string;
  private readonly timer: ReturnType<typeof setInterval>;
  private pending: Promise<BoundGitCredentials> | null = null;
  private disposed = false;
  private hasGhConfig = false;

  constructor(
    private readonly dir: string,
    credential: BoundGitCredentials,
    private readonly fetchFresh: (forceGitRefresh: boolean) => Promise<BoundGitCredentials>,
    private readonly now: () => number = Date.now,
    private readonly onError: () => void = () => undefined,
  ) {
    this.tokenFile = join(dir, 'git-token');
    this.configDir = join(dir, 'gh');
    this.credential = { ...credential, passwordFile: this.tokenFile };
    try {
      ensurePrivateDir(dir);
      ensurePrivateDir(this.configDir);
      this.replace(credential);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    this.timer = setInterval(() => {
      if (this.needsRefresh()) {
        void this.refresh().catch(() => this.onError());
      }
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
    if (this.disposed) return Promise.reject(new Error('Git credential already disposed'));
    if (this.pending !== null) return this.pending;
    this.pending = this.fetchFresh(true)
      .then((next) => {
        if (this.disposed) throw new Error('Git credential already disposed');
        this.replace(next);
        return this.credential;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
    rmSync(this.dir, { recursive: true, force: true });
  }

  private replace(credential: BoundGitCredentials): void {
    if (/[\r\n\0]/.test(credential.username + credential.password)) {
      throw new Error('session git credential contains a line break; refusing to materialize');
    }
    writePrivateFile(this.tokenFile, credential.password);
    this.hasGhConfig = false;
    const hostname = tryParseHttpsHostname(credential.url);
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
      this.hasGhConfig = true;
    }
    this.credential = {
      ...credential,
      passwordFile: this.tokenFile,
    };
  }
}

function toBoundGitCredentials(
  res: MachineOarWorkerCredentialResponse,
): BoundGitCredentials | null {
  const git = res.git;
  if (git === undefined) return null;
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
  now?: () => number;
  log?: (line: string) => void;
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
    const response = await input.fetchCredential(request(false));
    initial = toBoundGitCredentials(response);
    if (response.additionalGit && response.additionalGit.length > 0) {
      input.onAdditionalGit?.(
        response.additionalGit.map((git) => ({
          username: git.username,
          password: git.password,
          url: git.url,
          ...(git.kind !== undefined ? { kind: git.kind } : {}),
          ...(git.expiresAt !== undefined ? { expiresAt: git.expiresAt } : {}),
        })),
      );
    }
  } catch (error) {
    const detail = error instanceof Error && error.message !== '' ? error.message : String(error);
    input.log?.(`OAR session ${input.sessionId} git credential fetch skipped: ${detail}`);
    return null;
  }
  if (initial === null) return null;
  const dir = join(
    input.home,
    'oar',
    'git-creds',
    `${safeSegment(input.sessionId)}-${input.runEpoch}`,
  );
  return new OarSessionGitCredential(
    dir,
    initial,
    async (forceGitRefresh) => {
      const fresh = toBoundGitCredentials(await input.fetchCredential(request(forceGitRefresh)));
      if (fresh === null) {
        throw new Error('GitHub credential refresh unavailable');
      }
      return fresh;
    },
    input.now,
    () => input.log?.(`OAR session ${input.sessionId} git credential timer refresh failed`),
  );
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
