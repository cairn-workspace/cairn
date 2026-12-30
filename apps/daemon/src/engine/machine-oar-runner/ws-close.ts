import type { WebSocket } from 'undici';

export function closeWsSafely(
  ws: WebSocket,
  log: (msg: string) => void,
  label: string,
  code?: number,
  reason?: string,
): void {
  try {
    ws.close(code, reason);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log(`${label}: ${detail}`);
  }
}
