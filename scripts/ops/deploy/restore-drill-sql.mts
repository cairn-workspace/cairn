import { createRequire } from 'node:module';
import { registerStepWriterGeneration } from '../../../apps/server/src/db/client.js';

const require = createRequire(new URL('../../../apps/server/package.json', import.meta.url));
const Database = require('better-sqlite3') as typeof import('better-sqlite3').default;

const [dbPath, query] = process.argv.slice(2);
if (!dbPath || !query) {
  console.error('Usage: restore-drill-sql.mts <db> <query>');
  process.exit(2);
}
const sqlite = new Database(dbPath);
registerStepWriterGeneration(sqlite);
sqlite.pragma('busy_timeout = 10000');
// Mirror the sqlite3 CLI default the drill tests were written against: foreign key
// enforcement is off, so a fixture can deliberately corrupt a relationship and the
// test verifies the drill detects it.
sqlite.pragma('foreign_keys = OFF');
try {
  if (/^\s*select\b/i.test(query)) {
    for (const row of sqlite.prepare(query).all() as Array<Record<string, unknown>>) {
      console.log(Object.values(row).join('|'));
    }
  } else {
    sqlite.exec(query);
  }
} finally {
  sqlite.close();
}
