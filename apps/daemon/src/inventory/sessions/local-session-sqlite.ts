import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { localSessionSqliteLocations } from '@cairn/oar-runtime';
import { ownedByCairn } from '@cairn/oar-runtime/outside-usage';
import { buildParsedSession, type ParsedLocalSession } from './local-session-parsers.js';

export interface StoredSessionMeta {
  readonly file_path: string;
  readonly mtime_ms: number;
  readonly size: number;
}

export interface SqliteSessionEntry {
  readonly virtualPath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly parsed: ParsedLocalSession;
}

export interface SqliteSessionScanResult {
  readonly entries: SqliteSessionEntry[];
  readonly seenPaths: Set<string>;
  readonly skipped: number;
  readonly errors: number;
  readonly examinedAntigravityDbs: readonly { dbPath: string; mtimeMs: number; size: number }[];
  readonly deferredAntigravityDbs: number;
  readonly deferredEntries: number;
  readonly entryHashes: ReadonlyMap<string, string>;
}

interface SqliteScanOptions {
  readonly maxAntigravityDbs?: number;
  readonly maxEntries?: number;
  readonly entryHashes?: ReadonlyMap<string, string>;
  readonly dbSignatures?: ReadonlyMap<string, { mtime_ms: number; size: number }>;
}

interface SqliteScanAccumulator {
  entries: SqliteSessionEntry[];
  seenPaths: Set<string>;
  skipped: number;
  errors: number;
  entryHashes: Map<string, string>;
  deferredEntries: number;
}

/** Deterministic FNV-1a hash for per-session change tokens. */
function hashSessionContent(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

interface DbSignature {
  readonly mtimeMs: number;
  readonly size: number;
}

function statOrNull(path: string): { mtimeMs: number; size: number } | null {
  try {
    const info = statSync(path);
    return info.isFile() ? { mtimeMs: Math.floor(info.mtimeMs), size: info.size } : null;
  } catch {
    return null;
  }
}

function dbSignature(dbPath: string): DbSignature | null {
  const main = statOrNull(dbPath);
  if (main === null || main.size === 0) return null;
  const wal = statOrNull(`${dbPath}-wal`);
  if (wal === null) return main;
  return { mtimeMs: Math.max(main.mtimeMs, wal.mtimeMs), size: main.size + wal.size };
}

function withReadOnlySqliteSnapshot<T>(dbPath: string, read: (db: DatabaseSync) => T): T {
  const walPath = `${dbPath}-wal`;
  if (!existsSync(walPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true, readBigInts: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  }
  const snapDir = mkdtempSync(join(tmpdir(), 'cairn-sqlite-snap-'));
  try {
    const copyPath = join(snapDir, basename(dbPath));
    copyFileSync(dbPath, copyPath);
    copyFileSync(walPath, `${copyPath}-wal`);
    const shmPath = `${dbPath}-shm`;
    if (existsSync(shmPath)) copyFileSync(shmPath, `${copyPath}-shm`);
    const db = new DatabaseSync(copyPath, { readOnly: true, readBigInts: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(snapDir, { recursive: true, force: true });
  }
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const cols = new Set<string>();
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
    for (const row of rows) {
      if (typeof row.name === 'string') cols.add(row.name);
    }
  } catch {}
  return cols;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizeTs(value: unknown, fallbackMs: number): number {
  const num = typeof value === 'bigint' ? Number(value) : value;
  if (typeof num === 'number' && Number.isFinite(num) && num > 0) {
    return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
  }
  return fallbackMs;
}

function extractOpenCodeText(record: Record<string, unknown>): string {
  const direct =
    typeof record.text === 'string'
      ? record.text
      : typeof record.content === 'string'
        ? record.content
        : '';
  if (direct.trim() !== '') return direct.trim();
  if (Array.isArray(record.parts)) {
    const texts: string[] = [];
    for (const part of record.parts) {
      if (typeof part === 'object' && part !== null && !Array.isArray(part)) {
        const obj = part as Record<string, unknown>;
        if (obj.type === 'text' && typeof obj.text === 'string' && obj.text.trim() !== '') {
          texts.push(obj.text.trim());
        }
      }
    }
    return texts.join('\n').trim();
  }
  return '';
}

function scanOpenCodeDb(
  dbPath: string,
  cairnDirs: readonly string[],
  out: SqliteScanAccumulator,
  maxEntries: number,
  entryHashes?: ReadonlyMap<string, string>,
): void {
  const sig = dbSignature(dbPath);
  if (sig === null) return;
  try {
    // Open the live database read-only: OpenCode runs in WAL mode with concurrent readers, so
    // opening read-only avoids copying a potentially multi-GB DB on every bounded scan round.
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, readBigInts: true });
    } catch {
      withReadOnlySqliteSnapshot(dbPath, (snap) => {
        scanOpenCodeDbInner(snap, dbPath, sig, cairnDirs, out, maxEntries, entryHashes);
      });
      return;
    }
    try {
      scanOpenCodeDbInner(db, dbPath, sig, cairnDirs, out, maxEntries, entryHashes);
    } finally {
      db.close();
    }
  } catch {
    out.errors += 1;
  }
}

function scanOpenCodeDbInner(
  db: DatabaseSync,
  dbPath: string,
  sig: DbSignature,
  cairnDirs: readonly string[],
  out: SqliteScanAccumulator,
  maxEntries: number,
  entryHashes?: ReadonlyMap<string, string>,
): void {
  const sessionCols = tableColumns(db, 'session_v2');
  if (!sessionCols.has('id')) return;
  const selectCols = [
    'id',
    sessionCols.has('directory') ? 'directory' : "'' AS directory",
    sessionCols.has('title') ? 'title' : "'' AS title",
    sessionCols.has('time_updated')
      ? 'time_updated'
      : sessionCols.has('time_created')
        ? 'time_created AS time_updated'
        : '0 AS time_updated',
  ];
  const sessions = db.prepare(`SELECT ${selectCols.join(', ')} FROM session_v2`).all() as Array<{
    id: unknown;
    directory: unknown;
    title: unknown;
    time_updated: unknown;
  }>;

  const msgCols = tableColumns(db, 'session_message');
  const hasMsgQuery = msgCols.has('session_id') && msgCols.has('data');
  const msgIdExpr = msgCols.has('id') ? 'id' : "'' AS id";
  const msgTypeExpr = msgCols.has('type') ? 'type' : "'' AS type";
  const msgTimeExpr = msgCols.has('time_created') ? 'time_created' : '0 AS time_created';
  const msgOrder = msgCols.has('time_created') ? 'time_created ASC, rowid ASC' : 'rowid ASC';
  const msgStmt = hasMsgQuery
    ? db.prepare(
        `SELECT ${msgIdExpr}, session_id, ${msgTypeExpr}, ${msgTimeExpr}, data FROM session_message WHERE session_id = ? ORDER BY ${msgOrder}`,
      )
    : null;

  // OpenCode session_v2 stores text parts in session_part, not legacy v1 part; read part only as a fallback
  // for schemas that predate session_part. Filter to text parts in SQL when type is available so tool and
  // reasoning JSON payloads are never read or parsed.
  const sessionPartCols = tableColumns(db, 'session_part');
  const hasSessionPartTable = sessionPartCols.has('session_id') && sessionPartCols.has('data');
  const partTableName = hasSessionPartTable ? 'session_part' : 'part';
  const partCols = hasSessionPartTable ? sessionPartCols : tableColumns(db, 'part');
  const partHasType = partCols.has('type');
  const partTypeExpr = partHasType ? 'type' : "'' AS type";
  const partWhereSession = `session_id = ?${partHasType ? " AND type = 'text'" : ''}`;
  const partWhereMsg = `message_id = ?${partHasType ? " AND type = 'text'" : ''}`;
  const partSelectCols = `${partCols.has('session_id') ? 'session_id' : "'' AS session_id"}, message_id, ${partTypeExpr}, data`;
  const partStmt =
    partCols.has('data') && partCols.has('session_id')
      ? db.prepare(
          `SELECT ${partSelectCols} FROM ${partTableName} WHERE ${partWhereSession} ORDER BY rowid ASC`,
        )
      : null;
  const partByMsgStmt =
    partCols.has('data') && partCols.has('message_id')
      ? db.prepare(
          `SELECT ${partSelectCols} FROM ${partTableName} WHERE ${partWhereMsg} ORDER BY rowid ASC`,
        )
      : null;

  // session_v2.time_updated reflects metadata updates and does not reliably advance when messages or parts
  // change. Index-ranged per-session aggregates cover every message/part row of the session without scanning
  // the whole message table or touching unchanged sessions' data payloads.
  const msgAggMaxTs = msgCols.has('time_updated')
    ? 'MAX(time_updated)'
    : msgCols.has('time_created')
      ? 'MAX(time_created)'
      : '0';
  const msgAggStmt = hasMsgQuery
    ? db.prepare(
        `SELECT COUNT(*) AS c, MAX(rowid) AS mr, ${msgAggMaxTs} AS mt FROM session_message WHERE session_id = ?`,
      )
    : null;
  const partAggMaxTs = partCols.has('time_updated')
    ? 'MAX(time_updated)'
    : partCols.has('time_created')
      ? 'MAX(time_created)'
      : '0';
  const partAggStmt = partCols.has('session_id')
    ? db.prepare(
        `SELECT COUNT(*) AS c, MAX(rowid) AS mr, ${partAggMaxTs} AS mt FROM ${partTableName} WHERE session_id = ?`,
      )
    : null;

  const localHashes = new Map<string, string>();
  let deferredInDb = 0;
  for (const s of sessions) {
    const sessionId = typeof s.id === 'string' ? s.id.trim() : '';
    if (sessionId === '') continue;
    const cwd = typeof s.directory === 'string' ? s.directory.trim() : '';
    if (cwd !== '' && ownedByCairn(cwd, cairnDirs)) {
      out.seenPaths.add(`${dbPath}#${sessionId}`);
      out.skipped += 1;
      continue;
    }
    const virtualPath = `${dbPath}#${sessionId}`;
    out.seenPaths.add(virtualPath);
    const titleText = typeof s.title === 'string' ? s.title.trim() : '';
    const sessionUpdatedAt = normalizeTs(s.time_updated, 0);
    const msgAgg =
      msgAggStmt !== null
        ? (msgAggStmt.get(sessionId) as { c: unknown; mr: unknown; mt: unknown } | undefined)
        : undefined;
    const partAgg =
      partAggStmt !== null
        ? (partAggStmt.get(sessionId) as { c: unknown; mr: unknown; mt: unknown } | undefined)
        : undefined;
    const contentHash = hashSessionContent(
      [
        titleText,
        String(sessionUpdatedAt),
        `${Number(msgAgg?.c ?? 0)}:${Number(msgAgg?.mr ?? 0)}:${Number(msgAgg?.mt ?? 0)}`,
        `${Number(partAgg?.c ?? 0)}:${Number(partAgg?.mr ?? 0)}:${Number(partAgg?.mt ?? 0)}`,
      ].join('\u0000'),
    );
    const prevHash = entryHashes?.get(virtualPath);
    if (prevHash !== undefined && prevHash === contentHash) {
      out.skipped += 1;
      continue;
    }
    if (out.entries.length >= maxEntries) {
      deferredInDb += 1;
      continue;
    }

    let firstUserText = '';
    const turns: string[] = [];
    let updatedAt = sessionUpdatedAt;
    const msgRoles = new Map<string, { role: string; ts: number }>();
    const pushTurn = (role: string, text: string, ts: number) => {
      if (text === '') return;
      if (ts > updatedAt) updatedAt = ts;
      if (role === 'user' && firstUserText === '') firstUserText = text;
      if (turns.length < 200) turns.push(text);
    };
    if (msgStmt !== null) {
      const messages = msgStmt.all(sessionId) as Array<{
        id: unknown;
        session_id: unknown;
        type: unknown;
        time_created: unknown;
        data: unknown;
      }>;
      for (const msg of messages) {
        const rec = parseJsonRecord(msg.data);
        const rowType = typeof msg.type === 'string' ? msg.type.toLowerCase() : '';
        const role =
          rowType === 'user'
            ? 'user'
            : rec !== null && typeof rec.role === 'string'
              ? rec.role.toLowerCase()
              : 'assistant';
        const ts = normalizeTs(msg.time_created, 0);
        if (typeof msg.id === 'string' && msg.id !== '') msgRoles.set(msg.id, { role, ts });
        if (rec !== null) {
          const text = extractOpenCodeText(rec);
          if (text !== '') pushTurn(role, text, ts);
        }
      }
      if (partStmt !== null) {
        const parts = partStmt.all(sessionId) as Array<{
          session_id: unknown;
          message_id: unknown;
          type: unknown;
          data: unknown;
        }>;
        collectOpenCodeParts(parts, sessionId, msgRoles, pushTurn);
      } else if (partByMsgStmt !== null) {
        for (const mid of msgRoles.keys()) {
          const parts = partByMsgStmt.all(mid) as Array<{
            session_id: unknown;
            message_id: unknown;
            type: unknown;
            data: unknown;
          }>;
          collectOpenCodeParts(parts, sessionId, msgRoles, pushTurn);
        }
      }
    } else {
      out.skipped += 1;
      continue;
    }
    const allTurns = titleText !== '' && !turns.includes(titleText) ? [titleText, ...turns] : turns;
    const parsed = buildParsedSession('opencode', virtualPath, sig.mtimeMs, {
      sessionId,
      cwd,
      updatedAt,
      firstUserText: titleText !== '' ? titleText : firstUserText,
      turns: allTurns,
    });
    localHashes.set(virtualPath, contentHash);
    if (parsed === null) {
      out.skipped += 1;
      continue;
    }
    out.entries.push({ virtualPath, mtimeMs: sig.mtimeMs, size: sig.size, parsed });
  }
  for (const [virtualPath, hash] of localHashes) out.entryHashes.set(virtualPath, hash);
  out.deferredEntries += deferredInDb;
}

function collectOpenCodeParts(
  parts: Array<{ session_id: unknown; message_id: unknown; type?: unknown; data: unknown }>,
  targetSessionId: string,
  msgRoles: ReadonlyMap<string, { role: string; ts: number }>,
  pushTurn: (role: string, text: string, ts: number) => void,
): void {
  for (const part of parts) {
    const rec = parseJsonRecord(part.data);
    if (rec === null) continue;
    const partType = typeof part.type === 'string' && part.type !== '' ? part.type : rec.type;
    if (partType !== 'text' || typeof rec.text !== 'string') continue;
    const text = rec.text.trim();
    if (text === '') continue;
    const msgInfo = typeof part.message_id === 'string' ? msgRoles.get(part.message_id) : undefined;
    const partSession =
      typeof part.session_id === 'string' && part.session_id !== ''
        ? part.session_id
        : msgInfo
          ? targetSessionId
          : '';
    if (partSession !== targetSessionId && msgInfo === undefined) continue;
    pushTurn(msgInfo?.role ?? 'assistant', text, msgInfo?.ts ?? 0);
  }
}

function readVarint(buf: Uint8Array, pos: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let i = pos;
  while (i < buf.length && shift < 53) {
    const b = buf[i];
    if (b === undefined) return null;
    value += (b & 0x7f) * 2 ** shift;
    i += 1;
    if ((b & 0x80) === 0) return { value, next: i };
    shift += 7;
  }
  return null;
}

function firstLengthDelimitedField(buf: Uint8Array, fieldNumber: number): Uint8Array | undefined {
  let i = 0;
  while (i < buf.length) {
    const tag = readVarint(buf, i);
    if (tag === null) return undefined;
    i = tag.next;
    const wire = tag.value & 7;
    const num = Math.floor(tag.value / 8);
    if (wire === 0) {
      const v = readVarint(buf, i);
      if (v === null) return undefined;
      i = v.next;
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 2) {
      const len = readVarint(buf, i);
      if (len === null || len.next + len.value > buf.length) return undefined;
      const slice = buf.subarray(len.next, len.next + len.value);
      if (num === fieldNumber) return slice;
      i = len.next + len.value;
    } else if (wire === 5) {
      i += 4;
    } else {
      return undefined;
    }
  }
  return undefined;
}

function isReadableUtf8Text(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4 || trimmed.includes('\uFFFD')) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false;
  }
  return /[A-Za-z0-9\u4E00-\u9FFF]/.test(trimmed);
}

function collectProtobufStrings(buf: Uint8Array, out: string[], depth = 0): void {
  if (depth > 4 || out.length >= 120) return;
  let i = 0;
  while (i < buf.length && out.length < 120) {
    const tag = readVarint(buf, i);
    if (tag === null || tag.value <= 0) return;
    i = tag.next;
    const wire = tag.value & 7;
    if (wire === 0) {
      const v = readVarint(buf, i);
      if (v === null) return;
      i = v.next;
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 2) {
      const len = readVarint(buf, i);
      if (len === null || len.next + len.value > buf.length) return;
      const slice = buf.subarray(len.next, len.next + len.value);
      i = len.next + len.value;
      if (slice.length === 0) continue;
      const asText = Buffer.from(slice).toString('utf8');
      if (isReadableUtf8Text(asText) && !asText.startsWith('file://')) {
        out.push(asText.trim());
      } else {
        collectProtobufStrings(slice, out, depth + 1);
      }
    } else if (wire === 5) {
      i += 4;
    } else {
      return;
    }
  }
}

function extractAntigravityFolder(db: DatabaseSync): string {
  try {
    const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get() as
      | { data?: unknown }
      | undefined;
    if (!(row?.data instanceof Uint8Array)) return '';
    const workspace = firstLengthDelimitedField(row.data, 1);
    const uri = workspace === undefined ? undefined : firstLengthDelimitedField(workspace, 1);
    const url = uri === undefined ? '' : Buffer.from(uri).toString('utf8');
    return URL.canParse(url) && url.startsWith('file:') ? fileURLToPath(url) : '';
  } catch {
    return '';
  }
}

function scanAntigravityDb(
  dbPath: string,
  existingByPath: ReadonlyMap<string, StoredSessionMeta>,
  cairnDirs: readonly string[],
  out: SqliteScanAccumulator,
): void {
  const sig = dbSignature(dbPath);
  if (sig === null) return;
  const sessionId = basename(dbPath).replace(/\.db$/i, '');
  const virtualPath = `${dbPath}#${sessionId}`;
  out.seenPaths.add(virtualPath);
  const prev = existingByPath.get(virtualPath);
  if (prev !== undefined && prev.mtime_ms === sig.mtimeMs && prev.size === sig.size) {
    out.skipped += 1;
    return;
  }
  try {
    withReadOnlySqliteSnapshot(dbPath, (db) => {
      const cwd = extractAntigravityFolder(db);
      if (cwd !== '' && ownedByCairn(cwd, cairnDirs)) {
        out.skipped += 1;
        return;
      }
      const stepCols = tableColumns(db, 'steps');
      const turns: string[] = [];
      if (stepCols.has('data')) {
        const orderCol = stepCols.has('idx') ? 'idx ASC' : 'rowid ASC';
        const rows = db.prepare(`SELECT data FROM steps ORDER BY ${orderCol}`).all() as Array<{
          data?: unknown;
        }>;
        for (const row of rows) {
          if (turns.length >= 120) break;
          if (row.data instanceof Uint8Array) {
            collectProtobufStrings(row.data, turns);
          } else if (typeof row.data === 'string' && isReadableUtf8Text(row.data)) {
            turns.push(row.data.trim());
          }
        }
      }
      const parsed = buildParsedSession('antigravity', virtualPath, sig.mtimeMs, {
        sessionId,
        cwd,
        updatedAt: sig.mtimeMs,
        firstUserText: turns[0] ?? '',
        turns,
      });
      if (parsed === null) {
        out.skipped += 1;
        return;
      }
      out.entries.push({ virtualPath, mtimeMs: sig.mtimeMs, size: sig.size, parsed });
    });
  } catch {
    out.errors += 1;
  }
}

export function scanSqliteLocalSessions(
  userHome: string,
  cairnDirs: readonly string[],
  existingByPath: ReadonlyMap<string, StoredSessionMeta>,
  options?: SqliteScanOptions,
): SqliteSessionScanResult {
  const maxEntries = options?.maxEntries ?? Number.POSITIVE_INFINITY;
  const acc: SqliteScanAccumulator = {
    entries: [],
    seenPaths: new Set<string>(),
    skipped: 0,
    errors: 0,
    entryHashes: new Map<string, string>(),
    deferredEntries: 0,
  };
  const locations = localSessionSqliteLocations(userHome);
  if (!ownedByCairn(locations.opencodeDbPath, cairnDirs) && maxEntries > 0) {
    scanOpenCodeDb(locations.opencodeDbPath, cairnDirs, acc, maxEntries, options?.entryHashes);
  }

  const maxAgy = Math.min(
    options?.maxAntigravityDbs ?? Number.POSITIVE_INFINITY,
    Math.max(0, maxEntries - acc.entries.length),
  );
  const dirtyAgy: { dbPath: string; sig: DbSignature }[] = [];
  for (const dir of locations.antigravityDirs) {
    if (!existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      acc.errors += 1;
      continue;
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.db')) continue;
      const dbPath = join(dir, name);
      if (ownedByCairn(dbPath, cairnDirs)) {
        acc.skipped += 1;
        continue;
      }
      const sig = dbSignature(dbPath);
      if (sig === null) continue;
      const sessionId = basename(dbPath).replace(/\.db$/i, '');
      const virtualPath = `${dbPath}#${sessionId}`;
      const prev = existingByPath.get(virtualPath);
      if (prev !== undefined && prev.mtime_ms === sig.mtimeMs && prev.size === sig.size) {
        acc.seenPaths.add(virtualPath);
        acc.skipped += 1;
        continue;
      }
      const storedSig = options?.dbSignatures?.get(dbPath);
      if (
        prev === undefined &&
        storedSig !== undefined &&
        storedSig.mtime_ms === sig.mtimeMs &&
        storedSig.size === sig.size
      ) {
        // Non-indexable (empty or non-text) DB already examined at this signature.
        acc.skipped += 1;
        continue;
      }
      dirtyAgy.push({ dbPath, sig });
    }
  }

  dirtyAgy.sort((a, b) => b.sig.mtimeMs - a.sig.mtimeMs || a.dbPath.localeCompare(b.dbPath));
  const selected = dirtyAgy.slice(0, maxAgy);
  const deferred = dirtyAgy.slice(maxAgy);
  const examined: { dbPath: string; mtimeMs: number; size: number }[] = [];
  for (const item of selected) {
    scanAntigravityDb(item.dbPath, existingByPath, cairnDirs, acc);
    examined.push({ dbPath: item.dbPath, mtimeMs: item.sig.mtimeMs, size: item.sig.size });
  }
  for (const item of deferred) {
    const sessionId = basename(item.dbPath).replace(/\.db$/i, '');
    const virtualPath = `${item.dbPath}#${sessionId}`;
    if (existingByPath.has(virtualPath)) acc.seenPaths.add(virtualPath);
  }
  return {
    entries: acc.entries,
    seenPaths: acc.seenPaths,
    skipped: acc.skipped,
    errors: acc.errors,
    examinedAntigravityDbs: examined,
    deferredAntigravityDbs: deferred.length,
    deferredEntries: acc.deferredEntries,
    entryHashes: acc.entryHashes,
  };
}
