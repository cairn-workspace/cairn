import { existsSync } from 'node:fs';

const TAILSCALE_CANDIDATE_PATHS = [
  '/usr/local/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
] as const;

const MACOS_APP_BUNDLE_TAILSCALE = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

export function resolveTailscaleBinary(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CAIRN_TAILSCALE_BIN?.trim();
  if (configured) return configured;
  for (const candidate of TAILSCALE_CANDIDATE_PATHS) {
    if (existsSync(candidate)) return candidate;
  }
  return 'tailscale';
}

export function isStandaloneTailscaleBinary(binPath: string): boolean {
  return binPath !== MACOS_APP_BUNDLE_TAILSCALE;
}
