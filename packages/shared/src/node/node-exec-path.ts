import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const HOMEBREW_NODE_KEG = /^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/;

export interface NodeExecPathInput {
  readonly execPath?: string;
  readonly argv0?: string;
  readonly exists?: (path: string) => boolean;
}

/**
 * The node binary a child process should start with. `process.execPath` is the resolved,
 * versioned binary (a Homebrew Cellar directory that an upgrade deletes), so the path the
 * service launched with and the package manager's stable links come first.
 */
export function nodeExecPath(input: NodeExecPathInput = {}): string {
  const execPath = input.execPath ?? process.execPath;
  const argv0 = input.argv0 ?? process.argv0;
  const exists = input.exists ?? existsSync;
  const candidates: string[] = [];
  if (isAbsolute(argv0)) candidates.push(argv0);
  const keg = HOMEBREW_NODE_KEG.exec(execPath);
  if (keg !== null) candidates.push(`${keg[1]}/opt/${keg[2]}/bin/node`, `${keg[1]}/bin/node`);
  candidates.push(execPath);
  return candidates.find((candidate) => exists(candidate)) ?? execPath;
}
