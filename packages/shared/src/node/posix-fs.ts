import { fchmodSync } from 'node:fs';

export function fchmodPosixSync(fd: number, mode: number): void {
  if (process.platform !== 'win32') fchmodSync(fd, mode);
}
