import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownComputerTools } from '@cairn/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { actionProposal } from '../src/db/schema.js';
import { sweepExpiredActionProposals } from '../src/services/actions/action-proposals.js';

describe('the own-computer shell has no sandbox to escalate out of', () => {
  test('the user_computer_shell tool offers no escalate flag and never mentions a sandbox', () => {
    for (const workspaceCwd of [false, true]) {
      const shell = ownComputerTools({ workspaceCwd }).find(
        (def) => def.name === 'user_computer_shell',
      );
      const parameters = shell?.parameters as { properties: Record<string, unknown> };
      expect(Object.keys(parameters.properties)).not.toContain('escalate');
      expect(JSON.stringify(shell)).not.toMatch(/sandbox/i);
    }
  });
});

describe('upgrade', () => {
  test('a pending run-without-sandbox card closes as expired, and an approved one that never ran wakes as expired', () => {
    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    ) as { entries: { tag: string }[] };
    const directory = makeTestTempDir('cairn-retire-escalation-');
    const sqlite = new Database(join(directory, 'db.sqlite'));
    const db = drizzle(sqlite, { schema });
    try {
      const retire = journal.entries.findIndex((entry) =>
        readFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), 'utf8').includes(
          'host.shell.escalate',
        ),
      );
      const cut = retire === -1 ? journal.entries.length : retire;
      const prior = join(directory, 'prior');
      mkdirSync(join(prior, 'meta'), { recursive: true });
      const entries = journal.entries.slice(0, cut);
      writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
      for (const entry of entries) {
        copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
      }
      migrate(db, { migrationsFolder: prior });
      const later = Date.now() + 7 * 24 * 60 * 60 * 1000;
      sqlite.exec(`INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)`);
      sqlite.exec(
        `INSERT INTO action_proposal (id, teamId, actionId, targetId, inputJson, inputHash, status, expiresAt, createdAt) VALUES
          ('p-escalate', 'team', 'host.shell.escalate', 't1', '{}', 'h1', 'pending', ${later}, 1),
          ('p-other', 'team', 'project.delete', 't2', '{}', 'h2', 'pending', ${later}, 1),
          ('p-approved', 'team', 'host.shell.escalate', 't3', '{}', 'h3', 'executed', ${later}, 1),
          ('p-approved-delete', 'team', 'project.delete', 't4', '{}', 'h4', 'executed', ${later}, 1)`,
      );
      sqlite.exec(
        `INSERT INTO action_wake_outbox (id, proposalId, threadId, outcome, state) VALUES
          ('w-escalate', 'p-approved', 'thread', 'executed', 'pending'),
          ('w-delete', 'p-approved-delete', 'thread', 'executed', 'pending')`,
      );
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      expect(sweepExpiredActionProposals(db as never)).toBe(1);
      const statuses = Object.fromEntries(
        db
          .select({ id: actionProposal.id, status: actionProposal.status })
          .from(actionProposal)
          .all()
          .map((row) => [row.id, row.status]),
      );
      expect(statuses).toEqual({
        'p-escalate': 'expired',
        'p-other': 'pending',
        'p-approved': 'executed',
        'p-approved-delete': 'executed',
      });
      const wakes = sqlite
        .prepare('SELECT id, outcome, state FROM action_wake_outbox ORDER BY id')
        .all();
      expect(wakes).toEqual([
        { id: 'w-delete', outcome: 'executed', state: 'pending' },
        { id: 'w-escalate', outcome: 'expired', state: 'pending' },
      ]);
    } finally {
      sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
