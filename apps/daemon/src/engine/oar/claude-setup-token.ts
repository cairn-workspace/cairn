import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { IPty } from 'node-pty';

const AUTHORIZE_URL = /https:\/\/claude\.ai\/oauth\/authorize\?[A-Za-z0-9\-._~%&=+:/?#]+/;
const SETUP_TOKEN = /sk-ant-oat01-[A-Za-z0-9_-]{20,400}/;
const OUTPUT_CAP_CHARS = 1_000_000;
const SETUP_TIMEOUT_MS = 600_000;

export interface SetupTokenEvents {
  readonly onUrl: (url: string) => void;
  readonly onToken: (token: string) => void;
  readonly onFailed: () => void;
}

export interface SetupTokenSession {
  submitCode(code: string): void;
  cancel(): void;
}

export interface SetupTokenOutputScan {
  readonly url?: string;
  readonly token?: string;
}

export function scanSetupTokenOutput(output: string): SetupTokenOutputScan {
  const url = AUTHORIZE_URL.exec(output)?.[0];
  const token = SETUP_TOKEN.exec(output.replace(AUTHORIZE_URL, ''))?.[0];
  return { ...(url !== undefined ? { url } : {}), ...(token !== undefined ? { token } : {}) };
}

type NodePtyModule = typeof import('node-pty');

async function loadNodePty(): Promise<NodePtyModule> {
  const mod = (await import('node-pty')) as NodePtyModule & { default?: NodePtyModule };
  return typeof mod.spawn === 'function' ? mod : (mod.default ?? mod);
}

export async function startClaudeSetupToken(
  command: string,
  env: Readonly<Record<string, string>>,
  scratchRoot: string,
  events: SetupTokenEvents,
): Promise<SetupTokenSession> {
  const nodePty = await loadNodePty();
  mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  const configDir = mkdtempSync(join(scratchRoot, '.setup-token-'));
  let pty: IPty;
  try {
    pty = nodePty.spawn(command, ['setup-token'], {
      name: 'xterm-256color',
      cols: 1000,
      rows: 50,
      env: {
        ...env,
        CLAUDE_CONFIG_DIR: configDir,
        BROWSER: process.platform === 'win32' ? 'hostname' : 'true',
      },
    });
  } catch (error) {
    rmSync(configDir, { recursive: true, force: true });
    throw error;
  }
  let output = '';
  let sentUrl = false;
  let settled = false;
  const settle = (outcome: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    output = '';
    try {
      pty.kill();
    } catch (err) {
      console.warn('[claude-setup-token] failed to kill setup PTY', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    rmSync(configDir, { recursive: true, force: true });
    outcome();
  };
  const timer = setTimeout(() => settle(events.onFailed), SETUP_TIMEOUT_MS);
  timer.unref?.();
  pty.onData((chunk) => {
    if (settled) return;
    output = (output + chunk).slice(-OUTPUT_CAP_CHARS);
    const found = scanSetupTokenOutput(output);
    if (!sentUrl && found.url !== undefined) {
      sentUrl = true;
      events.onUrl(found.url);
    }
    if (found.token !== undefined) {
      const token = found.token;
      settle(() => events.onToken(token));
    }
  });
  pty.onExit(() => settle(events.onFailed));
  return {
    submitCode: (code) => {
      if (!settled) pty.write(`${code.replaceAll(/\s+/gu, '')}\r`);
    },
    cancel: () => settle(() => {}),
  };
}
