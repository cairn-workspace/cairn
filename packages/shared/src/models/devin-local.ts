import type { DesktopSubscriptionMetadata } from '../protocol/desktop-local-credentials.js';

export const DEVIN_TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;

export interface DevinLocalStatus {
  loggedIn: boolean;
  canLogin: boolean;
}

export type DevinLoginFailure =
  'no-binary' | 'spawn' | 'exit' | 'timeout' | 'cancelled' | 'busy' | 'no-key' | 'save';

export type DevinLoginOutcome =
  | { ok: true; subscription: DesktopSubscriptionMetadata }
  | { ok: false; reason: DevinLoginFailure };

const DEVIN_TOML_KEYS = ['devin_api_token', 'api_token', 'token', 'windsurf_api_key'] as const;
const DEVIN_JSON_KEYS = [
  'DEVIN_API_TOKEN',
  'WINDSURF_API_KEY',
  'apiToken',
  'api_token',
  'windsurf_api_key',
  'token',
] as const;
const DEVIN_ENV_LINE =
  /^(?:export\s+)?(?:DEVIN_API_TOKEN|WINDSURF_API_KEY)\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#\r\n]+))\s*$/m;
const DEVIN_CONFIGURE_FLAG =
  /\bdevin\s+configure\b[^\r\n]*--token(?:=|\s+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\S+))/;

export function isDevinApiToken(token: string): boolean {
  return token.trim().startsWith('cog_');
}

export function devinAuthEnv(
  token: string,
): { DEVIN_API_TOKEN: string } | { WINDSURF_API_KEY: string } {
  return isDevinApiToken(token) ? { DEVIN_API_TOKEN: token } : { WINDSURF_API_KEY: token };
}

export function devinKeyFromToml(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const field of DEVIN_JSON_KEYS) {
        const value = parsed[field];
        if (typeof value === 'string' && value.trim() !== '') return value.trim();
      }
      return null;
    } catch {
      return null;
    }
  }
  for (const key of DEVIN_TOML_KEYS) {
    const match = new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']\\s*$`, 'm').exec(trimmed);
    if (match?.[1] !== undefined && match[1].trim() !== '') return match[1].trim();
  }
  const envMatch = DEVIN_ENV_LINE.exec(trimmed);
  const envValue = envMatch?.[1] ?? envMatch?.[2] ?? envMatch?.[3];
  if (envValue !== undefined && envValue.trim() !== '') return envValue.trim();
  const cmdMatch = DEVIN_CONFIGURE_FLAG.exec(trimmed);
  const cmdValue = cmdMatch?.[1] ?? cmdMatch?.[2] ?? cmdMatch?.[3];
  if (cmdValue !== undefined && cmdValue.trim() !== '') return cmdValue.trim();
  return null;
}

export function devinCredentialsPath(home: string): string {
  return `${home}/.local/share/devin/credentials.toml`;
}

export function devinAuthCredentialsPaths(home: string): string[] {
  return [
    `${home}/.local/share/devin/credentials.toml`,
    `${home}/.config/devin/credentials.toml`,
    `${home}/.local/share/devin/credentials.json`,
    `${home}/.config/devin/credentials.json`,
    `${home}/.local/share/devin/auth.json`,
    `${home}/.config/devin/auth.json`,
  ];
}
