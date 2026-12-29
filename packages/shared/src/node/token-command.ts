import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  ACCESS_TOKEN_FILE_NAME,
  formatAccessTokenFile,
  parseAccessTokenFile,
} from '../tools/access-token-file.js';
import { BRAND, ENV_VARS } from '../ui-tokens/brand.js';

export interface TokenCommandIo {
  env: NodeJS.ProcessEnv;
  writeOut(text: string): void;
}

export function runTokenCommand(
  opts: { rotate: boolean; command: string },
  io: TokenCommandIo,
): number {
  const home = resolve(io.env[ENV_VARS.home] ?? join(homedir(), BRAND.homeDirName));
  const filePath = join(home, ACCESS_TOKEN_FILE_NAME);
  const rawEnvToken = io.env[ENV_VARS.token];
  const envToken = rawEnvToken !== undefined && rawEnvToken !== '' ? rawEnvToken : null;

  if (opts.rotate) {
    if (envToken !== null) {
      io.writeOut(
        `${ENV_VARS.token} is set in the environment, so the server uses it and ignores the token file. Unset it and restart the server before rotating the file token.\n`,
      );
      return 1;
    }
    const rotated = randomBytes(32).toString('hex');
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, formatAccessTokenFile(rotated), { mode: 0o600 });
    chmodSync(filePath, 0o600);
    io.writeOut(
      `Rotated access token (written to ${filePath}).\nNew token: ${rotated}\nRestart the server to apply it; sessions holding the old token keep working until then.\n`,
    );
    return 0;
  }

  let fileToken: string | null = null;
  try {
    fileToken = parseAccessTokenFile(readFileSync(filePath, 'utf8'));
  } catch {
    fileToken = null;
  }
  const token = envToken ?? fileToken;
  if (token === null) {
    io.writeOut(
      `No access token found yet. The server creates ${filePath} on its first start; to create it now, set ${ENV_VARS.token} or run \`${opts.command} token --rotate\`.\n`,
    );
    return 0;
  }
  io.writeOut(`${token}\n`);
  io.writeOut(
    envToken !== null ? `(from environment variable ${ENV_VARS.token})\n` : `(from ${filePath})\n`,
  );
  io.writeOut(
    `This token is for this machine only. Browsers on this computer or your Tailscale network open as the owner; other browsers sign in with the server password (\`${opts.command} password\`), never with this token.\n`,
  );
  return 0;
}
