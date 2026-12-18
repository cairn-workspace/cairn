import process from 'process';

export type KeepAwakeMode = 'screen-on' | 'system' | 'lid-closed';

let child: ReturnType<typeof process.spawn> | null = null;
let current: KeepAwakeMode = 'system';

export function awakeMode(): KeepAwakeMode {
  return current;
}

export function isAwake(): boolean {
  return child !== null;
}

function argsFor(mode: KeepAwakeMode): string[] {
  return mode === 'screen-on' ? ['-d', '-i'] : ['-i'];
}

export function setAwake(mode: KeepAwakeMode, enabled: boolean): boolean {
  child?.kill();
  child = null;
  current = mode;
  if (!enabled || mode === 'lid-closed') return false;
  child = process.spawn('/usr/bin/caffeinate', argsFor(mode));
  return true;
}

export function stopAwake(): void {
  child?.kill();
  child = null;
}
