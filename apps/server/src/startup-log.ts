import { BRAND } from '@cairn/shared';
import { runnerInstallCommand } from './services/machines/install-runner-script.js';

function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '::0';
}

function formatStartupHost(host: string): string {
  if (isWildcardHost(host)) return '127.0.0.1';
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

export function startupMessage(target?: { host: string; port: number }): string {
  const origin =
    target === undefined ? null : `http://${formatStartupHost(target.host)}:${target.port}`;
  const appUrl = origin === null ? 'http://<host>:<port>/app' : `${origin}/app`;
  const serverArg =
    target === undefined || origin === null || isWildcardHost(target.host)
      ? '<server-url>'
      : origin;
  return `cairn-server online at ${appUrl} — install the \`${BRAND.runnerCommandName}\` CLI via \`${runnerInstallCommand(serverArg)}\`, then run \`${BRAND.runnerCommandName} start --server ${serverArg}\` and approve the printed link or 8-character code`;
}
