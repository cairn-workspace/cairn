export function warnOarRuntimeError(action: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.warn(`[oar-runtime] failed to ${action}: ${detail}`);
}

export async function runBestEffort(action: string, fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (error) {
    warnOarRuntimeError(action, error);
  }
}

export function runBestEffortSync(action: string, fn: () => void): void {
  try {
    fn();
  } catch (error) {
    warnOarRuntimeError(action, error);
  }
}
