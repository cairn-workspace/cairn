import { type ChildProcess, spawn } from 'node:child_process';
import { type Locale, uiText } from '@cairn/shared';
import { HttpError } from '../../lib/errors.js';

const WATCHDOG_MS = 10 * 60 * 1000;
export const GUI_PROBE_TTL_MS = 60_000;
export const GUI_PROBE_TIMEOUT_MS = 1_500;

let inFlight: ChildProcess | null = null;
let guiProbeCache: { value: boolean; at: number } | null = null;
let guiProbeInFlight: Promise<boolean> | null = null;
let guiProbeGeneration = 0;

function resetGuiSessionProbeCache(): void {
  guiProbeGeneration += 1;
  guiProbeCache = null;
  guiProbeInFlight = null;
}

export function killInFlightPick(): void {
  if (inFlight !== null) {
    inFlight.kill('SIGKILL');
    inFlight = null;
  }
  resetGuiSessionProbeCache();
}

function appleScriptLiteral(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

export function probeGuiSession(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  const now = Date.now();
  if (
    guiProbeCache !== null &&
    now >= guiProbeCache.at &&
    now - guiProbeCache.at < GUI_PROBE_TTL_MS
  ) {
    return Promise.resolve(guiProbeCache.value);
  }
  if (guiProbeInFlight !== null) return guiProbeInFlight;
  const runGeneration = guiProbeGeneration;
  const run = new Promise<boolean>((resolve) => {
    const child = spawn('launchctl', ['managername']);
    let settled = false;
    let out = '';
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (guiProbeGeneration === runGeneration) {
        guiProbeCache = { value, at: Date.now() };
      }
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(false);
    }, GUI_PROBE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
    });
    child.on('error', () => finish(false));
    child.on('close', () => finish(out.trim() === 'Aqua'));
  }).finally(() => {
    if (guiProbeInFlight === run) {
      guiProbeInFlight = null;
    }
  });
  guiProbeInFlight = run;
  return run;
}

export async function pickFolder(locale: Locale = 'zh'): Promise<string | null> {
  if (!(await probeGuiSession())) {
    throw new HttpError(
      422,
      'folder picker unavailable: requires macOS with a GUI session',
      'unavailable',
    );
  }
  if (inFlight !== null) {
    throw new HttpError(409, 'a folder pick is already in flight', 'busy');
  }
  const prompt = appleScriptLiteral(uiText(locale, 'ui.fs_pick.choose_folder'));
  const script = [
    'try',
    `return "PATH:" & (POSIX path of (choose folder with prompt "${prompt}"))`,
    'on error errStr number errNum',
    'return "ERR:" & errNum',
    'end try',
  ];
  const child = spawn(
    'osascript',
    script.flatMap((line) => ['-e', line]),
  );
  inFlight = child;
  let watchdogFired = false;
  const watchdog = setTimeout(() => {
    watchdogFired = true;
    child.kill('SIGKILL');
  }, WATCHDOG_MS);
  try {
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>(
      (resolve, reject) => {
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString();
        });
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString();
        });
        child.on('error', reject);
        child.on('close', () => resolve({ stdout, stderr }));
      },
    );
    if (watchdogFired) {
      throw new HttpError(422, 'folder pick timed out (watchdog)', 'unavailable');
    }
    const out = stdout.replace(/\n$/, '');
    if (out.startsWith('PATH:')) return out.slice('PATH:'.length);
    if (out === 'ERR:-128') return null;
    throw new HttpError(
      422,
      `folder pick failed: ${stderr.trim() || out || 'unknown osascript outcome'}`,
      'unavailable',
    );
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(422, `folder picker unavailable: ${(err as Error).message}`, 'unavailable');
  } finally {
    clearTimeout(watchdog);
    inFlight = null;
  }
}
