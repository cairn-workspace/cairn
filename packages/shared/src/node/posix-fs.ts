import { chmodSync, fchmodSync } from 'node:fs';

export function chmodPosixSync(path: string, mode: number): void {
  if (process.platform !== 'win32') chmodSync(path, mode);
}

export function fchmodPosixSync(fd: number, mode: number): void {
  if (process.platform !== 'win32') fchmodSync(fd, mode);
}
