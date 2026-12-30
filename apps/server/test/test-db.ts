import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { type Db, openDbWithHandle, registerStepWriterGeneration } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';

let migratedMemoryImage: Buffer | null = null;

function migratedImage(): Buffer {
  if (migratedMemoryImage === null) {
    const { sqlite, close } = openDbWithHandle(':memory:');
    migratedMemoryImage = sqlite.serialize();
    close();
  }
  return migratedMemoryImage;
}

export function openMemoryDb(): Db {
  const sqlite = new Database(migratedImage());
  registerStepWriterGeneration(sqlite);
  sqlite.pragma('busy_timeout = 10000');
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('temp_store = MEMORY');
  sqlite.pragma('cache_size = -131072');
  sqlite.pragma('foreign_keys = ON');
  return drizzle(sqlite, { schema });
}
