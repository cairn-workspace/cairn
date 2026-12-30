import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { loadDaemonConfig } from '../../machine/config.js';
import { LocalSessionIndex } from './local-session-index.js';
import type { LocalSessionSource } from './local-session-parsers.js';

interface SessionSearchCliOptions {
  enableLocalSessionIndex?: boolean;
  source?: string;
  cwd?: string;
  limit?: number;
  db?: string;
  cairnDir?: string[];
  json?: boolean;
}

export function registerSessionSearchCommand(program: Command): void {
  program
    .command('session-search')
    .description('Search local Claude, Codex, Gemini, OpenCode, and Antigravity sessions read-only')
    .argument('<query>', 'search query')
    .option('--enable-local-session-index', 'opt in to scanning local CLI session folders', false)
    .option('--source <source>', 'filter by claude, codex, gemini, opencode, or antigravity')
    .option('--cwd <path>', 'filter by project directory substring')
    .option('--limit <n>', 'maximum matches to return', Number, 10)
    .option('--db <path>', 'index database file path')
    .option('--cairn-dir <path...>', 'runner-owned directories to exclude')
    .option('--json', 'emit JSON output', false)
    .action(async (query: string, opts: SessionSearchCliOptions) => {
      const config = loadDaemonConfig({});
      const source =
        opts.source === 'claude' ||
        opts.source === 'codex' ||
        opts.source === 'gemini' ||
        opts.source === 'opencode' ||
        opts.source === 'antigravity'
          ? (opts.source as LocalSessionSource)
          : undefined;
      const index = new LocalSessionIndex({
        dbPath: opts.db ?? join(config.home, 'local-sessions-index.sqlite'),
        userHome: homedir(),
        enabled: opts.enableLocalSessionIndex === true,
        cairnDirs: [config.home, ...(opts.cairnDir ?? [])],
      });
      try {
        const stats = await index.scan();
        const matches = index.search(query, { source, cwd: opts.cwd, limit: opts.limit });
        if (opts.json === true) {
          process.stdout.write(`${JSON.stringify({ stats, matches }, null, 2)}\n`);
          return;
        }
        for (const match of matches) {
          process.stdout.write(
            `[${match.source}] ${new Date(match.updatedAt).toISOString()} ${match.projectCwd} — ${match.title}\n  ${match.summaryExcerpt}\n  ${match.filePath}\n`,
          );
        }
      } finally {
        index.close();
      }
    });
}
