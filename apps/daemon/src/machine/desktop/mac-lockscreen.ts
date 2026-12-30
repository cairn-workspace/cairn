import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';

export interface MacLockscreenState {
  readonly screenLocked: boolean;
  readonly onConsole: boolean;
  readonly loginWindow: boolean;
  readonly consoleUser?: string;
  readonly source: 'cgsession' | 'ioreg' | 'fallback';
}

export type LockscreenCommandRunner = (
  file: string,
  args: readonly string[],
  options?: { readonly input?: string; readonly timeoutMs?: number },
) => Promise<string>;

export interface ProbeMacLockscreenOptions {
  readonly platform?: NodeJS.Platform;
  readonly runCommand?: LockscreenCommandRunner;
  readonly pathExists?: (path: string) => Promise<boolean> | boolean;
}

const LOCKSCREEN_PROBE_TIMEOUT_MS = 2_000;
const MAX_LOCKSCREEN_STDOUT_BYTES = 4 * 1024 * 1024;

const LOGINWINDOW_USERS: readonly string[] = ['root', 'loginwindow', '_mbsetupuser'];

const PYTHON_CANDIDATES = [
  '/Library/Developer/CommandLineTools/usr/bin/python3',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
];

const CGSESSION_PY_SCRIPT = [
  'import ctypes, json, plistlib',
  'cg = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")',
  'cf = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")',
  'cg.CGSessionCopyCurrentDictionary.restype = ctypes.c_void_p',
  'cf.CFPropertyListCreateData.restype = ctypes.c_void_p',
  'cf.CFPropertyListCreateData.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_long, ctypes.c_ulong, ctypes.c_void_p]',
  'cf.CFDataGetLength.restype = ctypes.c_long',
  'cf.CFDataGetLength.argtypes = [ctypes.c_void_p]',
  'cf.CFDataGetBytePtr.restype = ctypes.c_void_p',
  'cf.CFDataGetBytePtr.argtypes = [ctypes.c_void_p]',
  'cf.CFRelease.argtypes = [ctypes.c_void_p]',
  'd = cg.CGSessionCopyCurrentDictionary()',
  'if not d:',
  '    print("null")',
  'else:',
  '    data = cf.CFPropertyListCreateData(None, d, 100, 0, None)',
  '    cf.CFRelease(d)',
  '    if not data:',
  '        print("null")',
  '    else:',
  '        raw = ctypes.string_at(cf.CFDataGetBytePtr(data), cf.CFDataGetLength(data))',
  '        cf.CFRelease(data)',
  '        parsed = plistlib.loads(raw)',
  '        print(json.dumps({k: v for k, v in parsed.items() if isinstance(v, (bool, int, float, str))}))',
].join('\n');

function isFalseFlag(value: unknown): boolean {
  return value === false || value === 0;
}

function isTrueFlag(value: unknown): boolean {
  return value === true || value === 1;
}

export function parseCgSessionDictionary(
  dict: Record<string, unknown> | null,
  ioConsoleLocked = false,
): Omit<MacLockscreenState, 'source'> {
  if (dict === null) {
    return {
      screenLocked: true,
      onConsole: false,
      loginWindow: true,
    };
  }

  const rawUser = dict.kCGSSessionUserNameKey;
  const consoleUser = typeof rawUser === 'string' && rawUser !== '' ? rawUser : undefined;
  const hasSessionSignals =
    'kCGSSessionOnConsoleKey' in dict ||
    'CGSSessionScreenIsLocked' in dict ||
    'kCGSessionLoginDoneKey' in dict ||
    consoleUser !== undefined;

  if (!hasSessionSignals) {
    return {
      screenLocked: true,
      onConsole: false,
      loginWindow: true,
    };
  }

  const onConsole = !isFalseFlag(dict.kCGSSessionOnConsoleKey);
  const loginDone = !isFalseFlag(dict.kCGSessionLoginDoneKey);
  const loginWindow =
    !loginDone || (consoleUser !== undefined && LOGINWINDOW_USERS.includes(consoleUser));
  const cgLocked = isTrueFlag(dict.CGSSessionScreenIsLocked);
  const screenLocked = ioConsoleLocked || cgLocked || !onConsole || loginWindow;

  return {
    screenLocked,
    onConsole,
    loginWindow,
    ...(consoleUser !== undefined ? { consoleUser } : {}),
  };
}

function selectConsoleUserEntry(entries: readonly unknown[]): Record<string, unknown> | null {
  let firstRecord: Record<string, unknown> | null = null;
  for (const item of entries) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (firstRecord === null) firstRecord = rec;
    if (isTrueFlag(rec.kCGSSessionOnConsoleKey)) {
      return rec;
    }
  }
  return firstRecord;
}

async function defaultPathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function runLockscreenCommand(
  file: string,
  args: readonly string[],
  options?: { readonly input?: string; readonly timeoutMs?: number },
): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? LOCKSCREEN_PROBE_TIMEOUT_MS;
  const hasInput = options?.input !== undefined;
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    const child = spawn(file, [...args], {
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    });
    const finishResolve = (output: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(output);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
        if (code !== 'ESRCH') {
          console.warn('[mac-lockscreen] failed to kill timed-out lockscreen probe child', {
            file,
            pid: child.pid,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      finishReject(new Error(`${file} timed out`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > MAX_LOCKSCREEN_STDOUT_BYTES) {
        try {
          child.kill('SIGKILL');
        } catch (err) {
          console.warn('[mac-lockscreen] failed to kill oversized lockscreen probe', {
            file,
            err: err instanceof Error ? err.message : String(err),
          });
        }
        finishReject(new Error(`${file} exceeded stdout limit`));
        return;
      }
      chunks.push(buf);
    });
    if (hasInput) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(options.input, 'utf8');
    }
    child.once('error', (err) => {
      finishReject(err instanceof Error ? err : new Error(String(err)));
    });
    child.once('close', (code, signal) => {
      if (code === 0 && signal === null) {
        finishResolve(Buffer.concat(chunks).toString('utf8'));
      } else {
        finishReject(
          new Error(`${file} exited with code ${code ?? 'null'} signal ${signal ?? 'null'}`),
        );
      }
    });
  });
}

async function probeViaCgSession(
  runCommand: LockscreenCommandRunner,
  pathExists: (path: string) => Promise<boolean> | boolean,
): Promise<MacLockscreenState | null> {
  try {
    let py: string | undefined;
    for (const candidate of PYTHON_CANDIDATES) {
      if (await pathExists(candidate)) {
        py = candidate;
        break;
      }
    }
    if (py === undefined) return null;
    const stdout = (
      await runCommand(py, ['-c', CGSESSION_PY_SCRIPT], {
        timeoutMs: LOCKSCREEN_PROBE_TIMEOUT_MS,
      })
    ).trim();
    if (stdout === '' || stdout === 'null') {
      return {
        ...parseCgSessionDictionary(null),
        source: 'cgsession',
      };
    }
    const parsed: unknown = JSON.parse(stdout);
    const dict =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    return {
      ...parseCgSessionDictionary(dict),
      source: 'cgsession',
    };
  } catch {
    return null;
  }
}

async function probeViaIoreg(
  runCommand: LockscreenCommandRunner,
): Promise<MacLockscreenState | null> {
  try {
    const plistXml = await runCommand('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a'], {
      timeoutMs: LOCKSCREEN_PROBE_TIMEOUT_MS,
    });
    const jsonOut = await runCommand('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
      input: plistXml,
      timeoutMs: LOCKSCREEN_PROBE_TIMEOUT_MS,
    });
    const parsed: unknown = JSON.parse(jsonOut);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const root = parsed as Record<string, unknown>;
    const ioConsoleLocked = isTrueFlag(root.IOConsoleLocked);
    const users = Array.isArray(root.IOConsoleUsers) ? root.IOConsoleUsers : [];
    const entry = selectConsoleUserEntry(users);
    if (entry === null) {
      return {
        screenLocked: true,
        onConsole: false,
        loginWindow: true,
        source: 'ioreg',
      };
    }
    return {
      ...parseCgSessionDictionary(entry, ioConsoleLocked),
      source: 'ioreg',
    };
  } catch {
    return null;
  }
}

export async function probeMacLockscreen(
  options: ProbeMacLockscreenOptions = {},
): Promise<MacLockscreenState> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') {
    return {
      screenLocked: false,
      onConsole: true,
      loginWindow: false,
      source: 'fallback',
    };
  }
  const runCommand = options.runCommand ?? runLockscreenCommand;
  const pathExists = options.pathExists ?? defaultPathExists;

  const fromCg = await probeViaCgSession(runCommand, pathExists);
  if (fromCg !== null) return fromCg;

  const fromIoreg = await probeViaIoreg(runCommand);
  if (fromIoreg !== null) return fromIoreg;

  return {
    screenLocked: false,
    onConsole: true,
    loginWindow: false,
    source: 'fallback',
  };
}
