import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  ensureDir0700,
  readJsonRecord,
  writeJsonAtomic0600,
} from '../src/services/machines/server-host-accounts-store.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('server-host-accounts-store', () => {
  test('ensureDir0700 creates nested directories recursively', () => {
    const base = mkdtempSync(join(tmpdir(), 'cairn-sha-store-'));
    tempDirs.push(base);
    const nested = join(base, 'a', 'b', 'c');
    ensureDir0700(nested);
    expect(existsSync(nested)).toBe(true);
  });

  test('writeJsonAtomic0600 and readJsonRecord round-trip objects and reject non-objects', () => {
    const base = mkdtempSync(join(tmpdir(), 'cairn-sha-store-'));
    tempDirs.push(base);
    const filePath = join(base, 'sub', 'data.json');
    writeJsonAtomic0600(filePath, { ok: true, count: 2 });
    expect(readJsonRecord(filePath)).toEqual({ ok: true, count: 2 });

    const nullPath = join(base, 'null.json');
    writeFileSync(nullPath, 'null', 'utf8');
    expect(readJsonRecord(nullPath)).toEqual({});

    const arrPath = join(base, 'arr.json');
    writeFileSync(arrPath, '[1, 2, 3]', 'utf8');
    expect(readJsonRecord(arrPath)).toEqual({});

    expect(readJsonRecord(join(base, 'missing.json'))).toEqual({});
  });
});
