export function warnSidecar(
  action: string,
  err: unknown,
  meta?: Readonly<Record<string, unknown>>,
): void {
  if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return;
  console.warn(`[sidecar] ${action}`, {
    ...meta,
    err: err instanceof Error ? err.message : String(err),
  });
}

export function runSidecarBestEffort(
  action: string,
  fn: () => void,
  meta?: Readonly<Record<string, unknown>>,
): void {
  try {
    fn();
  } catch (err) {
    warnSidecar(action, err, meta);
  }
}

export function killProcessGroupOnHost(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      warnSidecar('failed to signal process group', err, { pid: -pid, signal });
    }
  }
  runSidecarBestEffort('failed to signal process', () => process.kill(pid, signal), {
    pid,
    signal,
  });
}

export function signalProcessAndChild(
  signal: NodeJS.Signals,
  pid: number,
  killGroup: (p: number, s: NodeJS.Signals) => void,
  killChild: (s: NodeJS.Signals) => void,
): void {
  runSidecarBestEffort(`failed to ${signal} process group`, () => killGroup(pid, signal), { pid });
  runSidecarBestEffort(`failed to ${signal} child`, () => killChild(signal), { pid });
}
