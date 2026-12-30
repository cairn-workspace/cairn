import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { BRAND, ENV_VARS, PAIRING_CODE_TTL_MS } from '@cairn/shared';
import { openDbWithHandle } from '../db/client.js';
import { environmentIdPathOf, loadOrCreateEnvironmentId } from '../lib/environment-id.js';
import { issuePairingGrant } from '../services/machines/paired-devices.js';

export interface PairCommandIo {
  env: NodeJS.ProcessEnv;
  writeOut(text: string): void;
  writeErr(text: string): void;
}

export function runPairCommand(args: readonly string[], io: PairCommandIo): number {
  if (args.includes('--help') || args.includes('-h')) {
    io.writeOut(
      `Usage: ${BRAND.cliCommandName} pair [--json]\n\nGenerate a one-time pairing code for a device.\n`,
    );
    return 0;
  }
  let json = false;
  for (const arg of args) {
    if (arg === '--json') {
      json = true;
    } else {
      io.writeErr(`Unknown option for \`cairn pair\`: ${arg}. Supported flags: --json\n`);
      return 1;
    }
  }

  const rawAuth = io.env[ENV_VARS.auth]?.trim().toLowerCase();
  if (rawAuth === 'off') {
    io.writeErr(
      `Pairing requires token auth, but ${ENV_VARS.auth}=off. Unset ${ENV_VARS.auth} before running \`cairn pair\`.\n`,
    );
    return 1;
  }

  const home = resolve(io.env[ENV_VARS.home] ?? join(homedir(), BRAND.homeDirName));
  const dataDir = join(home, 'server');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'server.db');
  const environmentId = loadOrCreateEnvironmentId(environmentIdPathOf(dataDir));

  const opened = openDbWithHandle(dbPath);
  try {
    const grant = issuePairingGrant(opened.db);
    const ttlSeconds = Math.floor(PAIRING_CODE_TTL_MS / 1000);
    if (json) {
      io.writeOut(
        `${JSON.stringify({
          id: grant.id,
          code: grant.code,
          expiresAt: grant.expiresAt,
          ttlSeconds,
          environmentId,
        })}\n`,
      );
      return 0;
    }
    const expiresIso = new Date(grant.expiresAt).toISOString();
    io.writeOut(
      `One-time pairing code: ${grant.code}\nEnvironment ID: ${environmentId}\nExpires at: ${expiresIso} (${ttlSeconds}s, single-use)\nEnter this code in the Cairn app to pair a new device without opening a browser.\n`,
    );
    return 0;
  } finally {
    opened.close();
  }
}
