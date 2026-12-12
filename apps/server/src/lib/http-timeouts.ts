/**
 * HTTP keep-alive timeout above Node's 5s default so clients and reverse proxies
 * do not race against a premature server socket close on reused connections.
 */
export const SERVER_KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const SERVER_HEADERS_TIMEOUT_MS = 66_000;

export function applyServerHttpTimeouts(server: object): void {
  if ('keepAliveTimeout' in server) {
    (server as { keepAliveTimeout: number }).keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
  }
  if ('headersTimeout' in server) {
    (server as { headersTimeout: number }).headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
  }
}
