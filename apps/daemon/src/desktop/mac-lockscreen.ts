import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface MacLockscreenState {
  readonly screenLocked: boolean;
  readonly onConsole: boolean;
  readonly loginWindow: boolean;
  readonly consoleUser?: string;
  readonly source: 'cgsession' | 'ioreg' | 'fallback';
}

export interface ProbeMacLockscreenOptions {
  readonly platform?: NodeJS.Platform;
  readonly execFileSyncImpl?: typeof execFileSync;
  readonly existsSyncImpl?: typeof existsSync;
}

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

function probeViaCgSession(
  execSyncFn: typeof execFileSync,
  existsFn: typeof existsSync,
): MacLockscreenState | null {
  const py = PYTHON_CANDIDATES.find((candidate) => existsFn(candidate));
  if (py === undefined) return null;
  try {
    const stdout = execSyncFn(py, ['-c', CGSESSION_PY_SCRIPT], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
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

function probeViaIoreg(execSyncFn: typeof execFileSync): MacLockscreenState | null {
  try {
    const plistXml = execSyncFn('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const jsonOut = execSyncFn('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
      input: plistXml,
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['pipe', 'pipe', 'ignore'],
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

export function probeMacLockscreen(options: ProbeMacLockscreenOptions = {}): MacLockscreenState {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') {
    return {
      screenLocked: false,
      onConsole: true,
      loginWindow: false,
      source: 'fallback',
    };
  }
  const execSyncFn = options.execFileSyncImpl ?? execFileSync;
  const existsFn = options.existsSyncImpl ?? existsSync;

  const fromCg = probeViaCgSession(execSyncFn, existsFn);
  if (fromCg !== null) return fromCg;

  const fromIoreg = probeViaIoreg(execSyncFn);
  if (fromIoreg !== null) return fromIoreg;

  return {
    screenLocked: false,
    onConsole: true,
    loginWindow: false,
    source: 'fallback',
  };
}
