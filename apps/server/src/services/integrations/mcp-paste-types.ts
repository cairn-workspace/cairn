import { HttpError } from '../../lib/errors.js';

export const MCP_PASTE_PROBE_TIMEOUT_MS = 8_000;

export type McpHttpProtocol = 'streamable-http' | 'sse';

export class PasteParseError extends HttpError {
  constructor(message: string) {
    super(400, message);
    this.name = 'PasteParseError';
  }
}
