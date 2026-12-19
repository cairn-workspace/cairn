import { existsSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

const HOMEBREW_NODE_KEG = /^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/;

export interface NodeExecPathInput {
  readonly execPath?: string;
  readonly argv0?: string;
  readonly exists?: (path: string) => boolean;
  readonly pathEnv?: string;
  readonly realpath?: (path: string) => string;
}

const NODE_BINARY_NAME = process.platform === 'win32' ? 'node.exe' : 'node';

/**
 * The node binary a child process should start with. `process.execPath` is the resolved,
 * versioned binary (a Homebrew Cellar directory that an upgrade deletes), so the path the
 * service launched with and the package manager's stable links come first.
 */
export function nodeExecPath(input: NodeExecPathInput = {}): string {
  const execPath = input.execPath ?? process.execPath;
  const argv0 = input.argv0 ?? process.argv0;
  const exists = input.exists ?? existsSync;
  const realpath = input.realpath ?? realpathSync;
  const onPath = (input.pathEnv ?? process.env.PATH ?? '')
    .split(delimiter)
    .filter((dir) => dir !== '' && isAbsolute(dir))
    .map((dir) => join(dir, NODE_BINARY_NAME))
    .filter((candidate) => exists(candidate));
  const samePathLinks = onPath.filter((candidate) => {
    try {
      return realpath(candidate) === execPath;
    } catch {
      return false;
    }
  });
  const candidates: string[] = [];
  if (isAbsolute(argv0)) candidates.push(argv0);
  const keg = HOMEBREW_NODE_KEG.exec(execPath);
  if (keg !== null) candidates.push(`${keg[1]}/opt/${keg[2]}/bin/node`, `${keg[1]}/bin/node`);
  candidates.push(...samePathLinks, execPath, ...onPath);
  return candidates.find((candidate) => exists(candidate)) ?? execPath;
}
