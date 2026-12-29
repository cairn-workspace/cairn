import { openDbWithHandle } from '../db/client.js';

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('usage: rehearse-migrations.mjs <dbPath>');
  process.exit(2);
}

openDbWithHandle(dbPath).close();
