import { type ChildProcess, execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

const WIN_SHIM_RE = /\.(?:cmd|bat)$/iu;
const WIN_SCRIPT_RE = /\.(?:c|m)?js$/iu;
const WIN_NATIVE_RE = /\.(?:exe|com)$/iu;
const WIN_NODE_BIN_RE = /(?:^|[\\/])node\.exe$/iu;
const DEFAULT_PATHEXT = ['.EXE', '.CMD', '.BAT', '.COM'];

export function readEnvInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const direct = env[name];
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim();
  const target = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === target) {
      const value = env[key];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
  }
  return undefined;
}

export function pathEnvKey(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return 'PATH';
  return Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
}

function listNvmBinDirs(homeDir: string): string[] {
  const versionsDir = posix.join(homeDir, '.nvm', 'versions', 'node');
  try {
    if (!existsSync(versionsDir)) return [];
    const entries = readdirSync(versionsDir)
      .filter((name) => /^v?\d+/u.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return entries
      .map((entry) => posix.join(versionsDir, entry, 'bin'))
      .filter((dir) => existsSync(dir));
  } catch {
    return [];
  }
}

function listFnmBinDirs(homeDir: string): string[] {
  const versionsDir = posix.join(homeDir, '.local', 'share', 'fnm', 'node-versions');
  try {
    if (!existsSync(versionsDir)) return [];
    const entries = readdirSync(versionsDir)
      .filter((name) => /^v?\d+/u.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return entries
      .map((entry) => posix.join(versionsDir, entry, 'installation', 'bin'))
      .filter((dir) => existsSync(dir));
  } catch {
    return [];
  }
}

export function managedRuntimeBinDirs(cairnHome: string): string[] {
  const runtimesDir = join(cairnHome, 'runtimes');
  try {
    if (!existsSync(runtimesDir)) return [];
    return readdirSync(runtimesDir)
      .sort()
      .map((entry) => join(runtimesDir, entry, 'current', 'bin'))
      .filter((dir) => existsSync(dir));
  } catch {
    return [];
  }
}

export function standardCliBinDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string[] {
  const dirs: string[] = [];
  const push = (dir: string | undefined) => {
    if (dir === undefined) return;
    const trimmed = dir.trim();
    if (trimmed !== '' && !dirs.includes(trimmed)) dirs.push(trimmed);
  };

  if (platform === 'win32') {
    const appData = readEnvInsensitive(env, 'APPDATA') ?? win32.join(homeDir, 'AppData', 'Roaming');
    const localAppData =
      readEnvInsensitive(env, 'LOCALAPPDATA') ?? win32.join(homeDir, 'AppData', 'Local');
    push(win32.join(appData, 'npm'));
    push(readEnvInsensitive(env, 'PNPM_HOME'));
    push(win32.join(localAppData, 'pnpm'));
    push(win32.join(localAppData, 'Volta', 'bin'));
    push(win32.join(localAppData, 'Yarn', 'bin'));
    push(win32.join(localAppData, 'Programs', 'nodejs'));
    push(win32.join(localAppData, 'Programs', 'doubao'));
    const voltaHome = readEnvInsensitive(env, 'VOLTA_HOME');
    if (voltaHome) push(win32.join(voltaHome, 'bin'));
    push(win32.join(homeDir, '.local', 'bin'));
    push(win32.join(homeDir, '.local'));
    push(win32.join(homeDir, '.cargo', 'bin'));
    push(win32.join(homeDir, '.antigravity', 'antigravity', 'bin'));
    push(win32.join(homeDir, '.antigravity-ide', 'antigravity-ide', 'bin'));
    push(win32.join(homeDir, '.grok', 'bin'));
    push(win32.join(homeDir, '.minimax', 'bin'));
    push(win32.join(homeDir, '.minimax-code', 'bin'));
    push(win32.join(homeDir, '.qoder', 'bin'));
    push(win32.join(homeDir, '.opencode', 'bin'));
    push(win32.join(homeDir, 'scoop', 'shims'));
    push(win32.join(homeDir, '.bun', 'bin'));
    push(readEnvInsensitive(env, 'NVM_SYMLINK'));
    const programFiles = readEnvInsensitive(env, 'ProgramFiles');
    push(win32.join(programFiles ?? 'C:\\Program Files', 'nodejs'));
    return dirs;
  }

  if (platform === 'darwin') {
    push('/opt/homebrew/bin');
    push('/usr/local/bin');
    push(posix.join(homeDir, '.local', 'bin'));
    push(posix.join(homeDir, '.cargo', 'bin'));
    push(posix.join(homeDir, '.antigravity', 'antigravity', 'bin'));
    push(posix.join(homeDir, '.antigravity-ide', 'antigravity-ide', 'bin'));
    push(posix.join(homeDir, '.grok', 'bin'));
    push(posix.join(homeDir, '.minimax', 'bin'));
    push(posix.join(homeDir, '.minimax-code', 'bin'));
    push(posix.join(homeDir, '.qoder', 'bin'));
    push(posix.join(homeDir, '.qoder-cn', 'entry'));
    push(posix.join(homeDir, '.opencode', 'bin'));
    push(posix.join(homeDir, '.npm-global', 'bin'));
    push(posix.join(homeDir, '.volta', 'bin'));
    push(posix.join(homeDir, '.bun', 'bin'));
    push(readEnvInsensitive(env, 'PNPM_HOME'));
    push(posix.join(homeDir, 'Library', 'pnpm'));
    push(readEnvInsensitive(env, 'NVM_BIN'));
    for (const nvmBin of listNvmBinDirs(homeDir)) push(nvmBin);
    return dirs;
  }

  push('/home/linuxbrew/.linuxbrew/bin');
  push('/usr/local/bin');
  push(posix.join(homeDir, '.local', 'bin'));
  push(posix.join(homeDir, '.cargo', 'bin'));
  push(posix.join(homeDir, '.antigravity', 'antigravity', 'bin'));
  push(posix.join(homeDir, '.antigravity-ide', 'antigravity-ide', 'bin'));
  push(posix.join(homeDir, '.grok', 'bin'));
  push(posix.join(homeDir, '.minimax', 'bin'));
  push(posix.join(homeDir, '.minimax-code', 'bin'));
  push(posix.join(homeDir, '.qoder', 'bin'));
  push(posix.join(homeDir, '.qoder-cn', 'entry'));
  push(posix.join(homeDir, '.opencode', 'bin'));
  push(posix.join(homeDir, '.npm-global', 'bin'));
  push(posix.join(homeDir, '.volta', 'bin'));
  push(posix.join(homeDir, '.bun', 'bin'));
  push(readEnvInsensitive(env, 'PNPM_HOME'));
  push(posix.join(homeDir, '.local', 'share', 'pnpm'));
  push(posix.join(homeDir, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'));
  for (const fnmBin of listFnmBinDirs(homeDir)) push(fnmBin);
  push(readEnvInsensitive(env, 'NVM_BIN'));
  for (const nvmBin of listNvmBinDirs(homeDir)) push(nvmBin);
  return dirs;
}

export function augmentPathEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
  opts?: { readonly includeLegacyUnixDirs?: boolean; readonly extraDirs?: readonly string[] },
): { readonly env: NodeJS.ProcessEnv; readonly pathKey: string; readonly pathValue: string } {
  const delimiter = platform === 'win32' ? ';' : ':';
  const key = pathEnvKey(env, platform);
  const current = (env[key] ?? '')
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  const seen = new Set(platform === 'win32' ? current.map((d) => d.toLowerCase()) : current);
  const extras = [...(opts?.extraDirs ?? []), ...standardCliBinDirs(platform, env, homeDir)];
  if (platform !== 'win32' && opts?.includeLegacyUnixDirs === true) {
    extras.push(
      '/home/linuxbrew/.linuxbrew/bin',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      posix.join(homeDir, '.local', 'bin'),
    );
  }
  for (const dir of extras) {
    const normalized = platform === 'win32' ? dir.toLowerCase() : dir;
    if (!seen.has(normalized)) {
      current.push(dir);
      seen.add(normalized);
    }
  }
  const pathValue = current.join(delimiter);
  env[key] = pathValue;
  return { env, pathKey: key, pathValue };
}

function quotedTokens(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"/gu)].map((match) => match[1] ?? '');
}

function isShimRelative(token: string): boolean {
  return /%(?:~)?dp0%?/iu.test(token);
}

function expandShimToken(token: string, shimDir: string): string {
  return win32.normalize(token.replaceAll(/%dp0%|%~dp0/giu, `${shimDir}\\`));
}

function readShimFile(shimPath: string): string | null {
  try {
    return readFileSync(shimPath, 'utf8');
  } catch {
    return null;
  }
}

function forwardedShimPath(shimPath: string, text: string): string | null {
  const relative = /^@"%~dp0[\\/]([^"\r\n\0%!*?^<>|:]+\.(?:cmd|bat))"[\t ]*%\*$/iu.exec(
    text.trim(),
  )?.[1];
  if (relative === undefined || win32.isAbsolute(relative)) return null;
  return win32.resolve(win32.dirname(shimPath), relative);
}

export interface UnwrappedWindowsShim {
  readonly command: string;
  readonly prefixArgs: readonly string[];
  readonly useShell: boolean;
}

export function unwrapWindowsShim(
  shimPath: string,
  readText: (path: string) => string | null = readShimFile,
  fileExists: (path: string) => boolean = existsSync,
): UnwrappedWindowsShim {
  let current = win32.normalize(shimPath);
  const visited = new Set([current.toLowerCase()]);
  for (let depth = 0; depth <= 3; depth += 1) {
    const text = readText(current);
    if (text === null) break;
    if (text.includes('%*')) {
      const shimDir = win32.dirname(current);
      const relative = [
        ...new Set(
          quotedTokens(text)
            .filter(isShimRelative)
            .map((token) => expandShimToken(token, shimDir)),
        ),
      ];
      const scripts = relative.filter((candidate) => WIN_SCRIPT_RE.test(candidate));
      const natives = relative.filter(
        (candidate) => WIN_NATIVE_RE.test(candidate) && !WIN_NODE_BIN_RE.test(candidate),
      );
      if (scripts.length === 1 && natives.length === 0) {
        const bundledNode = win32.join(shimDir, 'node.exe');
        return {
          command: fileExists(bundledNode) ? bundledNode : 'node',
          prefixArgs: [scripts[0] ?? ''],
          useShell: false,
        };
      }
      if (natives.length === 1 && scripts.length === 0) {
        return { command: natives[0] ?? '', prefixArgs: [], useShell: false };
      }
    }
    const next = forwardedShimPath(current, text);
    if (depth === 3 || next === null || visited.has(next.toLowerCase()) || !fileExists(next)) {
      break;
    }
    visited.add(next.toLowerCase());
    current = next;
  }
  return { command: current, prefixArgs: [], useShell: true };
}

function defaultIsExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function expandHomePrefix(command: string, homeDir: string, platform: NodeJS.Platform): string {
  if (command === '~') return homeDir;
  if (command.startsWith('~/') || (platform === 'win32' && command.startsWith('~\\'))) {
    const api = platform === 'win32' ? win32 : posix;
    return api.join(homeDir, command.slice(2));
  }
  return command;
}

function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = readEnvInsensitive(env, 'PATHEXT');
  if (!raw) return DEFAULT_PATHEXT;
  const exts = raw
    .split(';')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => (entry.startsWith('.') ? entry : `.${entry}`));
  return exts.length > 0 ? exts : DEFAULT_PATHEXT;
}

export interface ResolveAcpSpawnOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly isExecutableFile?: (path: string) => boolean;
  readonly fileExists?: (path: string) => boolean;
  readonly readShim?: (path: string) => string | null;
}

export interface ResolvedAcpSpawnCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly resolvedPath: string;
  readonly shell: boolean;
}

export function resolveAcpSpawnCommand(
  command: string,
  args: readonly string[] = [],
  opts: ResolveAcpSpawnOptions = {},
): ResolvedAcpSpawnCommand | null {
  const trimmed = command.trim();
  if (trimmed === '') return null;
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();
  const pathApi = platform === 'win32' ? win32 : posix;
  const delimiter = platform === 'win32' ? ';' : ':';
  const expanded = expandHomePrefix(trimmed, homeDir, platform);
  const isExecutable =
    opts.isExecutableFile ?? ((filePath: string) => defaultIsExecutableFile(filePath, platform));
  const fileExists = opts.fileExists ?? isExecutable;
  const readShim = opts.readShim ?? readShimFile;
  const exts = platform === 'win32' ? windowsPathExts(env) : [''];

  const resolveInDir = (candidateBase: string): string | null => {
    if (platform !== 'win32') {
      return isExecutable(candidateBase) ? candidateBase : null;
    }
    const hasExt = /\.[A-Za-z0-9]{1,8}$/u.test(candidateBase);
    if (hasExt && isExecutable(candidateBase)) return candidateBase;
    for (const ext of exts) {
      const candidates = [candidateBase + ext.toLowerCase(), candidateBase + ext.toUpperCase()];
      for (const candidate of new Set(candidates)) {
        if (isExecutable(candidate)) return candidate;
      }
    }
    return isExecutable(candidateBase) ? candidateBase : null;
  };

  let resolvedPath: string | null = null;
  const hasPathSeparator =
    expanded.includes('/') || (platform === 'win32' && expanded.includes('\\'));
  if (hasPathSeparator || pathApi.isAbsolute(expanded)) {
    resolvedPath = resolveInDir(expanded);
  } else {
    const pathValue = readEnvInsensitive(env, 'PATH') ?? '';
    const rawDirs = pathValue
      .split(delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
    const searchDirs: string[] = [];
    const seenDirs = new Set<string>();
    for (const dir of [...rawDirs, ...standardCliBinDirs(platform, env, homeDir)]) {
      const norm = platform === 'win32' ? dir.toLowerCase() : dir;
      if (!seenDirs.has(norm)) {
        seenDirs.add(norm);
        searchDirs.push(dir);
      }
    }
    for (const dir of searchDirs) {
      const found = resolveInDir(pathApi.join(dir, expanded));
      if (found !== null) {
        resolvedPath = found;
        break;
      }
    }
  }

  if (resolvedPath === null) return null;

  if (platform === 'win32' && WIN_SHIM_RE.test(resolvedPath)) {
    const unwrapped = unwrapWindowsShim(resolvedPath, readShim, fileExists);
    return {
      command: unwrapped.command,
      args: [...unwrapped.prefixArgs, ...args],
      resolvedPath,
      shell: unwrapped.useShell,
    };
  }

  return {
    command: resolvedPath,
    args: [...args],
    resolvedPath,
    shell: false,
  };
}

export interface TerminateChildProcessTreeOptions {
  readonly platform?: NodeJS.Platform;
  readonly isExited?: () => boolean;
  readonly onExited?: Promise<unknown>;
  readonly runTaskkill?: (pid: number) => Promise<void>;
}

function defaultRunTaskkill(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function warnPlatformError(action: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[oar-runtime/acp-platform] ${action} failed: ${msg}`);
}

function signalPosixTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      if (errorCodeOf(err) !== 'ESRCH') {
        warnPlatformError(`signal process group -${pid} (${signal})`, err);
      }
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch (err) {
      if (errorCodeOf(err) !== 'ESRCH') {
        warnPlatformError(`signal child process (${signal})`, err);
      }
    }
  }
}

function createChildExitWaiter(
  child: ChildProcess,
  alreadyExited: () => boolean,
): { promise: Promise<void>; cleanup: () => void } {
  if (alreadyExited() || typeof child.once !== 'function') {
    return { promise: Promise.resolve(), cleanup: () => {} };
  }
  let settled = false;
  let onDone: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    onDone = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once('exit', onDone);
    child.once('close', onDone);
    child.once('error', onDone);
    if (alreadyExited() || child.exitCode !== null || child.signalCode !== null) {
      onDone();
    }
  });
  const cleanup = () => {
    if (onDone !== undefined && typeof child.off === 'function') {
      child.off('exit', onDone);
      child.off('close', onDone);
      child.off('error', onDone);
    }
  };
  return { promise, cleanup };
}

export async function terminateChildProcessTree(
  child: ChildProcess,
  graceMs = 3000,
  opts: TerminateChildProcessTreeOptions = {},
): Promise<void> {
  const platform = opts.platform ?? process.platform;
  let onExitedSettled = false;
  if (opts.onExited !== undefined) {
    opts.onExited.then(
      () => {
        onExitedSettled = true;
      },
      () => {
        onExitedSettled = true;
      },
    );
  }
  const alreadyExited = () => {
    if (opts.isExited !== undefined) return opts.isExited() === true;
    if (opts.onExited !== undefined) return onExitedSettled;
    return child.exitCode !== null || child.signalCode !== null;
  };
  if (alreadyExited()) return;

  try {
    child.stdin?.end();
  } catch (err) {
    const code = errorCodeOf(err);
    if (code !== 'EPIPE' && code !== 'ERR_STREAM_DESTROYED') {
      warnPlatformError('close child stdin during termination', err);
    }
  }

  const synthesizedExit =
    opts.onExited === undefined ? createChildExitWaiter(child, alreadyExited) : undefined;
  const waitExited: Promise<unknown> =
    opts.onExited !== undefined ? opts.onExited : (synthesizedExit?.promise ?? Promise.resolve());

  try {
    if (platform === 'win32') {
      const pid = child.pid;
      if (pid !== undefined && pid > 0) {
        const taskkill = opts.runTaskkill ?? defaultRunTaskkill;
        try {
          await taskkill(pid);
        } catch {
          try {
            child.kill();
          } catch (err) {
            if (errorCodeOf(err) !== 'ESRCH') {
              warnPlatformError('fallback kill child process after taskkill failure', err);
            }
          }
        }
      } else {
        try {
          child.kill();
        } catch (err) {
          if (errorCodeOf(err) !== 'ESRCH') {
            warnPlatformError('kill child process without pid', err);
          }
        }
      }
      if (!alreadyExited()) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            waitExited,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, graceMs);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      return;
    }

    signalPosixTree(child, 'SIGTERM');
    let postKillTimer: ReturnType<typeof setTimeout> | undefined;
    let resolvePostKill: (() => void) | undefined;
    const postKillFallback = new Promise<void>((resolve) => {
      resolvePostKill = resolve;
    });
    const postKillWaitMs = Math.min(1000, Math.max(200, graceMs));
    const escalate = setTimeout(() => {
      if (!alreadyExited()) {
        signalPosixTree(child, 'SIGKILL');
        postKillTimer = setTimeout(() => resolvePostKill?.(), postKillWaitMs);
      } else {
        resolvePostKill?.();
      }
    }, graceMs);
    try {
      await Promise.race([waitExited, postKillFallback]);
    } finally {
      clearTimeout(escalate);
      if (postKillTimer !== undefined) clearTimeout(postKillTimer);
    }
  } finally {
    synthesizedExit?.cleanup();
  }
}

function isPosixProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return errorCodeOf(err) === 'EPERM';
  }
}

async function waitForPosixProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (isPosixProcessGroupAlive(pid)) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.min(25, remainingMs));
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return true;
}

export async function terminatePosixProcessGroupIfAlive(
  pid: number,
  graceMs = 3000,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform === 'win32' || !(pid > 0) || !isPosixProcessGroupAlive(pid)) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (err) {
    if (errorCodeOf(err) === 'ESRCH') return;
    warnPlatformError(`signal process group -${pid} (SIGTERM)`, err);
  }
  if (await waitForPosixProcessGroupExit(pid, graceMs)) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (err) {
    if (errorCodeOf(err) === 'ESRCH') return;
    warnPlatformError(`signal process group -${pid} (SIGKILL)`, err);
  }
  const postKillWaitMs = Math.min(1000, Math.max(200, graceMs));
  await waitForPosixProcessGroupExit(pid, postKillWaitMs);
}
