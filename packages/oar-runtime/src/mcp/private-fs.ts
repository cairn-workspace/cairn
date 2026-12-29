import { mkdirSync } from 'node:fs';
import { chmodPosixSync } from '@cairn/shared/posix-fs';

const PRIVATE_DIR_MODE = 0o700;

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  chmodPosixSync(dir, PRIVATE_DIR_MODE);
}
