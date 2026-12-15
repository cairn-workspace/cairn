import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RestrictedTurnKind } from './report-turn.js';

export const CAIRN_TURN_LOCK_ENV = 'CAIRN_TURN_LOCK_FILE';
export const CAIRN_TURN_LOCK_EXTENSION_FILENAME = 'cairn-turn-lock.js';

export type TurnLockState = 'open' | 'locked' | `locked:${RestrictedTurnKind}`;

export const CAIRN_TURN_LOCK_EXTENSION_SOURCE = `import { readFileSync } from 'node:fs';

const ENV_KEY = '${CAIRN_TURN_LOCK_ENV}';
const PASSTHROUGH_TOOLS = new Set(['codemode', 'tool_search']);

function readTurnLockState(lockPath) {
  try {
    return readFileSync(lockPath, 'utf8').trim();
  } catch {
    return 'locked';
  }
}

function lockLabelForState(state) {
  if (state === 'locked:mail') return 'mail';
  if (state === 'locked:memory-edit') return 'memory-edit';
  if (state === 'locked:report') return 'report';
  return 'restricted';
}

export default function cairnTurnLockExtension(pi) {
  const lockPath = process.env[ENV_KEY]?.trim();
  if (!lockPath) return;

  pi.on('tool_call', (event) => {
    const state = readTurnLockState(lockPath);
    if (state === 'open') return undefined;
    const name = typeof event?.toolName === 'string' ? event.toolName : '';
    if (name.startsWith('mcp__') || PASSTHROUGH_TOOLS.has(name)) {
      return undefined;
    }
    return {
      block: true,
      reason: \`\${lockLabelForState(state)} turn cannot call \${name || 'tool'}\`,
    };
  });
}
`;

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function writePrivateTextAtomic(filePath: string, content: string): void {
  const parent = dirname(filePath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  chmodSync(parent, 0o700);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

export function turnLockFilePath(baseDir: string, sessionId: string): string {
  if (!SAFE_SESSION_ID_RE.test(sessionId) || sessionId.includes('..')) {
    throw new Error(`unsafe turn lock session id: ${sessionId}`);
  }
  return join(baseDir, 'turn-locks', `${sessionId}.lock`);
}

export function writeTurnLockFile(lockPath: string, state: TurnLockState): void {
  writePrivateTextAtomic(lockPath, `${state}\n`);
}

export function removeTurnLockFile(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function installCoordinatorPiTurnLockExtension(agentDir: string): string {
  const extPath = join(agentDir, 'extensions', CAIRN_TURN_LOCK_EXTENSION_FILENAME);
  writePrivateTextAtomic(extPath, CAIRN_TURN_LOCK_EXTENSION_SOURCE);
  return extPath;
}
