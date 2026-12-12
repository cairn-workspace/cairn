import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type HostMigrationCounts,
  type HostMigrationEnrollRunner,
  type HostMigrationMoveBody,
  type HostMigrationMoveResult,
  type HostMigrationStatus,
  hostMigrationStatusSchema,
} from '@cairn/shared';
import * as tar from 'tar';
import type { Db } from '../db/client.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId } from '../lib/ids.js';
import { newMachineToken } from '../lib/keys.js';
import type { KeySecretBox } from '../lib/secret-box.js';

type SqliteDb = {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => unknown[];
    get: (...args: unknown[]) => unknown;
    run: (...args: unknown[]) => unknown;
  };
  exec: (sql: string) => void;
  pragma: (stmt: string, opts?: { simple?: boolean }) => unknown;
  close: () => void;
};

type BetterSqliteCtor = new (path: string) => SqliteDb;

async function loadBetterSqlite(): Promise<BetterSqliteCtor> {
  const mod = (await import('better-sqlite3')) as unknown as {
    default?: BetterSqliteCtor;
  } & BetterSqliteCtor;
  return (mod.default ?? mod) as BetterSqliteCtor;
}

function sqliteOf(db: Db): SqliteDb {
  return (db as unknown as { $client: SqliteDb }).$client;
}

type HostMigrationCtx = {
  db: Db;
  secretBox: KeySecretBox;
  dataDir: string;
  homeDir: string;
  attachmentsDir: string;
  skillsDir: string;
  team: { id: string };
  user: { id: string };
};

const CREDENTIAL_COLUMNS: Array<{ table: string; id: string; columns: string[] }> = [
  { table: 'provider', id: 'id', columns: ['apiKeyCipher'] },
  {
    table: 'github_connection',
    id: 'teamId',
    columns: ['accessTokenCipher', 'refreshTokenCipher'],
  },
  { table: 'mcp_connector', id: 'id', columns: ['valuesCipher', 'oauthCipher'] },
  { table: 'im_connection', id: 'id', columns: ['secretCipher'] },
  { table: 'secret', id: 'id', columns: ['valueCipher', 'usernameCipher', 'envSeal'] },
  { table: 'antigravity_subscription', id: 'id', columns: ['tokenCipher'] },
];

function countTable(db: Db, table: string, where = ''): number {
  const row = sqliteOf(db)
    .prepare(`SELECT COUNT(*) as n FROM ${table}${where ? ` WHERE ${where}` : ''}`)
    .get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function countCustomSkills(skillsDir: string): number {
  if (!existsSync(skillsDir)) return 0;
  let n = 0;
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = join(skillsDir, entry.name);
    if (entry.isDirectory()) {
      if (existsSync(join(full, 'SKILL.md')) || existsSync(join(full, 'skill.md'))) n++;
      else n++; // any custom dir counts as custom skill content
    } else if (entry.isFile()) {
      // ignore stray files
    }
  }
  return n;
}

export function hostMigrationCounts(
  ctx: Pick<HostMigrationCtx, 'db' | 'skillsDir' | 'team'>,
): HostMigrationCounts {
  const teamId = ctx.team.id;
  const projects = countTable(ctx.db, 'project', `id != 'research-${teamId.replace(/'/g, "''")}'`);
  const messages = countTable(ctx.db, 'chief_message', `role IN ('user','assistant')`);
  const tasks = countTable(ctx.db, 'todo');
  const providers = countTable(ctx.db, 'provider');
  const secrets = countTable(ctx.db, 'secret');
  const connectors = countTable(ctx.db, 'mcp_connector');
  const skills = countCustomSkills(ctx.skillsDir);
  return { projects, messages, tasks, providers, secrets, connectors, skills };
}

export function hostMigrationStatus(
  ctx: Pick<HostMigrationCtx, 'db' | 'skillsDir' | 'team'>,
): HostMigrationStatus {
  const counts = hostMigrationCounts(ctx);
  const empty = Object.values(counts).every((v) => v === 0);
  return empty ? { empty: true, counts } : { empty: false, reason: 'target_has_data', counts };
}

const MANIFEST_VERSION = 1;

type CredentialMap = Record<string, Record<string, Record<string, string>>>; // table -> rowId -> column -> sealed

function b64(buf: Buffer): string {
  return buf.toString('base64');
}
function unb64(s: string): Buffer {
  return Buffer.from(s, 'base64');
}

function makeEphemeralBox(key: Buffer) {
  // same envelope format as SecretBox but standalone
  const KEY_BYTES = 32;
  if (key.length !== KEY_BYTES) throw new Error('bad ephemeral key');
  return {
    key,
    seal(plaintext: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const body = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]);
      return `v1:${body.toString('base64')}`;
    },
    open(envelope: string): string {
      const sep = envelope.indexOf(':');
      const version = sep >= 0 ? envelope.slice(0, sep) : '';
      if (version !== 'v1') throw new Error(`unknown envelope version: ${version}`);
      const body = Buffer.from(envelope.slice(sep + 1), 'base64');
      const iv = body.subarray(0, 12);
      const authTag = body.subarray(body.length - 16);
      const ciphertext = body.subarray(12, body.length - 16);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    },
  };
}

function hasTable(sqlite: SqliteDb, name: string): boolean {
  const row = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .get(name) as { name?: string } | undefined;
  return !!row?.name;
}

function getColumns(sqlite: SqliteDb, table: string): Set<string> {
  const rows = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function resealAndStripExportDb(
  sqlite: SqliteDb,
  sourceBox: KeySecretBox,
  ephemeral: ReturnType<typeof makeEphemeralBox>,
): CredentialMap {
  const creds: CredentialMap = {};

  for (const spec of CREDENTIAL_COLUMNS) {
    if (!hasTable(sqlite, spec.table)) continue;
    const cols = getColumns(sqlite, spec.table);
    const present = spec.columns.filter((c) => cols.has(c));
    if (present.length === 0) continue;
    const rows = sqlite
      .prepare(
        `SELECT ${spec.id} as _id, ${present.map((c) => `"${c}"`).join(', ')} FROM "${spec.table}"`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const rowId = String(row._id);
      for (const col of present) {
        const val = row[col];
        if (typeof val !== 'string' || !val) continue;
        // For antigravity_subscription: only move key-mode (no runnerId). host-mode stays local.
        if (spec.table === 'antigravity_subscription' && col === 'tokenCipher') {
          const r = sqlite
            .prepare(`SELECT runnerId FROM antigravity_subscription WHERE id=?`)
            .get(rowId) as { runnerId?: string | null } | undefined;
          if (r?.runnerId) continue; // local runner-bound, skip
        }
        const plain = sourceBox.open(val);
        let tableCreds = creds[spec.table];
        if (!tableCreds) {
          tableCreds = {};
          creds[spec.table] = tableCreds;
        }
        let rowCreds = tableCreds[rowId];
        if (!rowCreds) {
          rowCreds = {};
          tableCreds[rowId] = rowCreds;
        }
        rowCreds[col] = ephemeral.seal(plain);
        sqlite
          .prepare(`UPDATE "${spec.table}" SET "${col}" = NULL WHERE "${spec.id}" = ?`)
          .run(rowId);
      }
    }
  }

  // Strip local-runner-bound subscription rows (stay on this computer's runner)
  if (hasTable(sqlite, 'claude_subscription')) {
    sqlite.exec('DELETE FROM claude_subscription');
  }
  if (hasTable(sqlite, 'devin_subscription')) {
    sqlite.exec('DELETE FROM devin_subscription');
  }
  if (hasTable(sqlite, 'antigravity_subscription')) {
    // keep key-mode rows (runnerId IS NULL) - they were resealed; drop host-mode rows
    sqlite.exec(
      'DELETE FROM antigravity_subscription WHERE runnerId IS NOT NULL OR tokenCipher IS NULL AND runnerId IS NOT NULL',
    );
    // more explicitly drop runner-bound ones
    sqlite.exec('DELETE FROM antigravity_subscription WHERE runnerId IS NOT NULL');
  }
  // Also remove codex/xai? not specified; keep unless runner-local. codex_subscription/xai not in schema shown.

  // Strip machine identity/tokens to avoid collision; target will mint fresh enrollment.
  if (hasTable(sqlite, 'machine')) {
    sqlite.exec('DELETE FROM machine');
  }
  if (hasTable(sqlite, 'team')) {
    // clear defaultMachineId since machines are stripped
    try {
      sqlite.exec('UPDATE team SET defaultMachineId = NULL WHERE defaultMachineId IS NOT NULL');
    } catch {
      /* column may not exist */
    }
  }
  // Remove enrollment/pairing secret material if any table exists
  if (hasTable(sqlite, 'machine_enrollment')) {
    sqlite.exec('DELETE FROM machine_enrollment');
  }
  if (hasTable(sqlite, 'device_pairing')) {
    sqlite.exec('DELETE FROM device_pairing');
  }

  return creds;
}

function copyDirIfExists(src: string, dest: string): void {
  if (!existsSync(src)) return;
  mkdirSync(dest, { recursive: true });
  // cpSync preserves contents
  cpSync(src, dest, { recursive: true });
}

function rmIfExists(path: string): void {
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

function safeReplaceDir(src: string | null, dest: string): void {
  // replace dest contents with src contents. If src is null/missing, ensure dest exists empty.
  rmIfExists(dest);
  ensureDir(dest);
  if (src && existsSync(src)) {
    // copy contents of src into dest
    for (const entry of readdirSync(src)) {
      cpSync(join(src, entry), join(dest, entry), { recursive: true });
    }
  }
}

function remapTeamDirs(parent: string, targetTeamId: string): void {
  if (!existsSync(parent)) return;
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === targetTeamId) continue;
    const from = join(parent, entry.name);
    const to = join(parent, targetTeamId);
    if (existsSync(to)) {
      // merge contents into existing target dir
      for (const child of readdirSync(from)) {
        cpSync(join(from, child), join(to, child), { recursive: true });
      }
      rmIfExists(from);
    } else {
      renameSync(from, to);
    }
  }
}

async function writeTarGz(root: string, outPath: string): Promise<void> {
  const entries = readdirSync(root).sort();
  await tar.create({ gzip: true, file: outPath, cwd: root }, entries);
}

async function extractTarGz(bundlePath: string, outDir: string): Promise<void> {
  ensureDir(outDir);
  await tar.extract({ file: bundlePath, cwd: outDir, strict: true });
}

function sqlQuotePath(p: string): string {
  return `'${p.replace(/'/g, "''")}'`;
}

function vacuumInto(sqlite: SqliteDb, destPath: string): void {
  rmIfExists(destPath);
  sqlite.exec(`VACUUM INTO ${sqlQuotePath(destPath)}`);
}

export async function exportHostMigrationBundle(ctx: HostMigrationCtx): Promise<{
  bundlePath: string;
  counts: HostMigrationCounts;
  cleanup: () => void;
}> {
  const tmp = mkdtempSync(join(tmpdir(), 'cairn-host-migration-export-'));
  const root = join(tmp, 'root');
  ensureDir(root);
  const cleanup = () => rmIfExists(tmp);
  try {
    const stagedDbPath = join(root, 'server.db');
    vacuumInto(sqliteOf(ctx.db), stagedDbPath);

    const BetterSqlite = await loadBetterSqlite();
    const staged = new BetterSqlite(stagedDbPath);
    try {
      staged.pragma('foreign_keys = OFF');
      const ephemeral = makeEphemeralBox(randomBytes(32));
      const creds = resealAndStripExportDb(staged, ctx.secretBox, ephemeral);
      staged.pragma('foreign_keys = ON');
      writeFileSync(join(root, 'credentials.json'), JSON.stringify(creds));
      writeFileSync(join(root, 'credentials.key'), `${b64(ephemeral.key)}\n`);
    } finally {
      staged.close();
    }

    copyDirIfExists(join(ctx.homeDir, 'streams'), join(root, 'streams'));
    copyDirIfExists(ctx.attachmentsDir, join(root, 'attachments'));
    copyDirIfExists(join(ctx.dataDir, 'coordinator'), join(root, 'coordinator'));
    copyDirIfExists(join(ctx.dataDir, 'memory'), join(root, 'memory'));
    copyDirIfExists(ctx.skillsDir, join(root, 'skills'));

    const counts = hostMigrationCounts(ctx);
    const manifest = { version: MANIFEST_VERSION, createdAt: new Date().toISOString(), counts };
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest));

    const bundlePath = join(tmp, 'bundle.tar.gz');
    await writeTarGz(root, bundlePath);
    return { bundlePath, counts, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function assertIntegrity(sqlite: SqliteDb): void {
  const row = sqlite.prepare('PRAGMA integrity_check').get() as
    | { integrity_check?: string }
    | Record<string, string>
    | undefined;
  const value = row ? (Object.values(row)[0] as string) : undefined;
  if (value !== 'ok') {
    throw new HttpError(
      400,
      `migration bundle sqlite integrity_check failed: ${value ?? 'unknown'}`,
    );
  }
}

function readCredentialMap(root: string): {
  ephemeral: ReturnType<typeof makeEphemeralBox>;
  creds: CredentialMap;
} {
  const keyPath = join(root, 'credentials.key');
  const credsPath = join(root, 'credentials.json');
  if (!existsSync(keyPath) || !existsSync(credsPath)) {
    // Older/partial bundles: no credentials
    return { ephemeral: makeEphemeralBox(randomBytes(32)), creds: {} };
  }
  const key = unb64(readFileSync(keyPath, 'utf8').trim());
  const ephemeral = makeEphemeralBox(key);
  const creds = JSON.parse(readFileSync(credsPath, 'utf8')) as CredentialMap;
  return { ephemeral, creds };
}

function resealImportedDb(
  sqlite: SqliteDb,
  ephemeral: ReturnType<typeof makeEphemeralBox>,
  creds: CredentialMap,
  targetBox: KeySecretBox,
): void {
  for (const [table, rows] of Object.entries(creds)) {
    if (!hasTable(sqlite, table)) continue;
    const spec = CREDENTIAL_COLUMNS.find((s) => s.table === table);
    if (!spec) continue;
    const cols = getColumns(sqlite, table);
    for (const [rowId, colMap] of Object.entries(rows)) {
      for (const [col, sealed] of Object.entries(colMap)) {
        if (!cols.has(col)) continue;
        if (typeof sealed !== 'string' || !sealed) continue;
        const plain = ephemeral.open(sealed);
        const targetSealed = targetBox.seal(plain);
        sqlite
          .prepare(`UPDATE "${table}" SET "${col}" = ? WHERE "${spec.id}" = ?`)
          .run(targetSealed, rowId);
      }
    }
  }
}

function bumpNonTerminalSessionRunEpoch(sqlite: SqliteDb): void {
  if (!hasTable(sqlite, 'session')) return;
  const terminal = ['completed', 'failed', 'interrupted', 'disposed'];
  const placeholders = terminal.map(() => '?').join(',');
  sqlite
    .prepare(
      `UPDATE session SET runEpoch = COALESCE(runEpoch, 0) + 1 WHERE status NOT IN (${placeholders})`,
    )
    .run(...terminal);
}

function stripMachinesInStaged(sqlite: SqliteDb): void {
  if (hasTable(sqlite, 'machine')) sqlite.exec('DELETE FROM machine');
  if (hasTable(sqlite, 'team')) {
    try {
      sqlite.exec('UPDATE team SET defaultMachineId = NULL WHERE defaultMachineId IS NOT NULL');
    } catch {}
  }
  if (hasTable(sqlite, 'machine_enrollment')) sqlite.exec('DELETE FROM machine_enrollment');
  if (hasTable(sqlite, 'device_pairing')) sqlite.exec('DELETE FROM device_pairing');
}

function insertEnrollmentMachine(
  sqlite: SqliteDb,
  teamId: string,
  enroll: HostMigrationEnrollRunner,
): { machineId: string; token: string; teamId: string } {
  const machineId = newRecordId();
  const token = newMachineToken();
  const now = Date.now();
  const cols = getColumns(sqlite, 'machine');
  const name = enroll.name;
  // minimal insert that satisfies schema
  const row: Record<string, unknown> = {
    id: machineId,
    teamId,
    name,
    online: 0,
    tokenHash: token.hash,
    apiKeyId: null,
    latestCliVersion: null,
    kind: 'remote',
    createdAt: now,
    updatedAt: now,
  };
  if (cols.has('hostKey')) row.hostKey = enroll.hostKey ?? null;
  if (cols.has('osPlatform')) row.osPlatform = enroll.osPlatform ?? null;
  if (cols.has('retiredAt')) row.retiredAt = null;
  if (cols.has('lastSeenAt')) row.lastSeenAt = null;
  if (cols.has('capabilities')) row.capabilities = null;
  if (cols.has('claudeCodeReport')) row.claudeCodeReport = null;
  if (cols.has('enabledRuntimes')) row.enabledRuntimes = null;
  if (cols.has('uiPort')) row.uiPort = null;
  if (cols.has('uiBaseUrl')) row.uiBaseUrl = null;
  const keys = Object.keys(row).filter((k) => cols.has(k));
  const sqlText = `INSERT INTO machine (${keys.map((k) => `"${k}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
  sqlite.prepare(sqlText).run(...keys.map((k) => row[k]));
  return { machineId, token: token.plain, teamId };
}

function isFtsShadowTableName(name: string): boolean {
  return /_(data|idx|content|docsize|config|config_map)$/.test(name) && /fts/i.test(name);
}

function listDataTables(sqlite: SqliteDb): string[] {
  const rows = sqlite
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle_%'",
    )
    .all() as Array<{ name: string; sql: string | null }>;
  return rows
    .filter((r) => r.name !== 'drizzle_migrations')
    .filter((r) => typeof r.sql === 'string')
    .filter((r) => !/\bvirtual\s+table\b/i.test(r.sql as string))
    .filter((r) => !isFtsShadowTableName(r.name))
    .map((r) => r.name);
}

function remapIds(sqlite: SqliteDb, target: { teamId: string; userId: string }): void {
  if (!hasTable(sqlite, 'team') || !hasTable(sqlite, 'user')) return;
  const srcTeam = sqlite.prepare('SELECT id FROM team LIMIT 1').get() as
    | { id?: string }
    | undefined;
  const srcUser = sqlite.prepare('SELECT id FROM user LIMIT 1').get() as
    | { id?: string }
    | undefined;
  const srcTeamId = srcTeam?.id;
  const srcUserId = srcUser?.id;
  if (!srcTeamId || !srcUserId) return;
  if (srcTeamId === target.teamId && srcUserId === target.userId) return;

  const tables = listDataTables(sqlite);
  for (const table of tables) {
    const cols = getColumns(sqlite, table);
    if (srcTeamId !== target.teamId && cols.has('teamId')) {
      sqlite
        .prepare(`UPDATE "${table}" SET teamId = ? WHERE teamId = ?`)
        .run(target.teamId, srcTeamId);
    }
    if (srcUserId !== target.userId && cols.has('userId')) {
      sqlite
        .prepare(`UPDATE "${table}" SET userId = ? WHERE userId = ?`)
        .run(target.userId, srcUserId);
    }
    if (srcUserId !== target.userId && cols.has('createdBy')) {
      sqlite
        .prepare(`UPDATE "${table}" SET createdBy = ? WHERE createdBy = ?`)
        .run(target.userId, srcUserId);
    }
  }
  if (srcTeamId !== target.teamId && hasTable(sqlite, 'project')) {
    const oldResearch = `research-${srcTeamId}`;
    const newResearch = `research-${target.teamId}`;
    for (const table of tables) {
      const cols = getColumns(sqlite, table);
      if (cols.has('projectId')) {
        sqlite
          .prepare(`UPDATE "${table}" SET projectId = ? WHERE projectId = ?`)
          .run(newResearch, oldResearch);
      }
    }
    sqlite.prepare(`UPDATE project SET id = ? WHERE id = ?`).run(newResearch, oldResearch);
  }
  // primary keys last
  if (srcTeamId !== target.teamId) {
    sqlite.prepare(`UPDATE team SET id = ? WHERE id = ?`).run(target.teamId, srcTeamId);
  }
  if (srcUserId !== target.userId) {
    sqlite.prepare(`UPDATE user SET id = ? WHERE id = ?`).run(target.userId, srcUserId);
  }
}

function copyTableFromAttached(main: SqliteDb, table: string): void {
  const mainCols = getColumns(main, table);
  // attached db name is "migrated"
  const migratedColsRows = main.prepare(`PRAGMA migrated.table_info("${table}")`).all() as Array<{
    name: string;
  }>;
  const migratedCols = new Set(migratedColsRows.map((r) => r.name));
  const cols = [...mainCols].filter((c) => migratedCols.has(c));
  if (cols.length === 0) return;
  const colList = cols.map((c) => `"${c}"`).join(',');
  main.exec(`DELETE FROM main."${table}"`);
  main
    .prepare(`INSERT INTO main."${table}" (${colList}) SELECT ${colList} FROM migrated."${table}"`)
    .run();
}

function attachCopyStagedIntoLive(live: SqliteDb, stagedDbPath: string): void {
  const quoted = sqlQuotePath(stagedDbPath);
  live.exec(`ATTACH DATABASE ${quoted} AS migrated`);
  const prevFk = live.pragma('foreign_keys', { simple: true });
  try {
    live.pragma('foreign_keys = OFF');
    live.exec('BEGIN IMMEDIATE');
    try {
      const tables = listDataTables(live);
      // copy every main table that also exists in migrated
      const migratedTables = new Set(
        (
          live
            .prepare(
              "SELECT name, sql FROM migrated.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            )
            .all() as Array<{ name: string; sql: string | null }>
        )
          .filter((r) => typeof r.sql === 'string')
          .filter((r) => !/\bvirtual\s+table\b/i.test(r.sql as string))
          .filter((r) => !isFtsShadowTableName(r.name))
          .map((r) => r.name),
      );
      // delete+copy tables present in both
      for (const table of tables) {
        if (!migratedTables.has(table)) continue;
        copyTableFromAttached(live, table);
      }
      // also insert any migrated-only tables? unlikely
      live.exec('COMMIT');
    } catch (err) {
      try {
        live.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  } finally {
    try {
      live.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    } catch {}
    try {
      live.exec('DETACH DATABASE migrated');
    } catch {}
  }
}

export async function importHostMigrationBundle(
  ctx: HostMigrationCtx,
  bundleBytes: Buffer,
  opts?: { enrollRunner?: HostMigrationEnrollRunner },
): Promise<{
  imported: true;
  counts: HostMigrationCounts;
  runner?: { machineId: string; token: string; teamId: string };
}> {
  const status = hostMigrationStatus(ctx);
  if (!status.empty) {
    throw new HttpError(409, 'target host already has data', undefined, {
      code: 'target_has_data',
    });
  }

  const tmp = mkdtempSync(join(tmpdir(), 'cairn-host-migration-import-'));
  try {
    const bundlePath = join(tmp, 'bundle.tar.gz');
    writeFileSync(bundlePath, bundleBytes);
    const root = join(tmp, 'root');
    await extractTarGz(bundlePath, root);

    const stagedDbPath = join(root, 'server.db');
    if (!existsSync(stagedDbPath)) throw new HttpError(400, 'migration bundle missing server.db');

    const BetterSqlite = await loadBetterSqlite();
    let runner: { machineId: string; token: string; teamId: string } | undefined;
    const staged = new BetterSqlite(stagedDbPath);
    try {
      assertIntegrity(staged);
      staged.pragma('foreign_keys = OFF');
      staged.exec('BEGIN IMMEDIATE');
      try {
        const { ephemeral, creds } = readCredentialMap(root);
        resealImportedDb(staged, ephemeral, creds, ctx.secretBox);
        remapIds(staged, { teamId: ctx.team.id, userId: ctx.user.id });
        bumpNonTerminalSessionRunEpoch(staged);
        stripMachinesInStaged(staged);
        // Mint enrollment in staged DB so it lands atomically with the copied data.
        if (opts?.enrollRunner) {
          runner = insertEnrollmentMachine(staged, ctx.team.id, opts.enrollRunner);
        }
        staged.exec('COMMIT');
      } catch (err) {
        try {
          staged.exec('ROLLBACK');
        } catch {}
        throw err;
      }
      staged.pragma('foreign_keys = ON');
    } finally {
      staged.close();
    }

    // Copy staged DB into live db via ATTACH
    const live = sqliteOf(ctx.db);
    attachCopyStagedIntoLive(live, stagedDbPath);

    // Install dirs
    safeReplaceDir(join(root, 'streams'), join(ctx.homeDir, 'streams'));
    safeReplaceDir(join(root, 'attachments'), ctx.attachmentsDir);
    safeReplaceDir(join(root, 'coordinator'), join(ctx.dataDir, 'coordinator'));
    safeReplaceDir(join(root, 'memory'), join(ctx.dataDir, 'memory'));
    safeReplaceDir(join(root, 'skills'), ctx.skillsDir);

    // Remap on-disk team-scoped paths (memory/coordinator) from source team id to target team id.
    remapTeamDirs(join(ctx.dataDir, 'memory', 'teams'), ctx.team.id);
    remapTeamDirs(join(ctx.dataDir, 'coordinator'), ctx.team.id);

    // If runner was created in staged DB, it was copied over. Return it.
    // If enrollRunner was requested but we somehow didn't create it (shouldn't happen), create now.
    if (opts?.enrollRunner && !runner) {
      runner = insertEnrollmentMachine(live, ctx.team.id, opts.enrollRunner);
    }

    const counts = hostMigrationCounts(ctx);
    return { imported: true as const, counts, ...(runner ? { runner } : {}) };
  } finally {
    rmIfExists(tmp);
  }
}

function trimTrailingSlash(s: string): string {
  return s.replace(/\/+$/, '');
}

async function readJsonOrText(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export const REMOTE_RUNNER_SUBDIR = 'remote-runner';

export function remoteRunnerCredentialPath(homeDir: string): string {
  return join(homeDir, REMOTE_RUNNER_SUBDIR, 'machine.json');
}

export async function moveHostMigration(
  ctx: HostMigrationCtx,
  body: HostMigrationMoveBody,
): Promise<HostMigrationMoveResult> {
  const target = trimTrailingSlash(body.targetOrigin);
  const headers: Record<string, string> = {};
  if (body.targetAuthToken) headers.authorization = `Bearer ${body.targetAuthToken}`;
  if (body.targetCookie) headers.cookie = body.targetCookie;

  // 1) check target status
  const statusRes = await fetch(`${target}/api/server/host-migration/status`, { headers });
  if (!statusRes.ok) {
    const detail = await readJsonOrText(statusRes);
    throw new HttpError(
      502,
      `target status check failed (${statusRes.status}): ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`,
    );
  }
  const statusJson = (await statusRes.json()) as unknown;
  const status = hostMigrationStatusSchema.parse(statusJson);
  if (!status.empty) {
    return { moved: false, reason: 'target_has_data', counts: status.counts };
  }

  // 2) export local bundle
  const { bundlePath, counts, cleanup } = await exportHostMigrationBundle(ctx);
  try {
    const bundle = readFileSync(bundlePath);
    const importHeaders: Record<string, string> = {
      ...headers,
      'content-type': 'application/octet-stream',
    };
    const enrollRunner = body.enrollLocalRunner
      ? { name: body.runnerName ?? 'Local runner' }
      : undefined;
    const url = new URL(`${target}/api/server/host-migration/import`);
    if (enrollRunner) url.searchParams.set('enrollRunnerName', enrollRunner.name);
    // also send as header for name; body is raw tar.gz
    if (enrollRunner) importHeaders['x-cairn-enroll-runner-name'] = enrollRunner.name;

    const importRes = await fetch(url.toString(), {
      method: 'POST',
      headers: importHeaders,
      body: bundle,
    });
    const importJson = (await readJsonOrText(importRes)) as {
      code?: string;
      counts?: HostMigrationCounts;
      runner?: { machineId: string; token: string; teamId: string };
    };
    if (!importRes.ok) {
      // If target became non-empty between status and import, report cleanly
      if (
        importRes.status === 409 &&
        importJson &&
        typeof importJson === 'object' &&
        importJson.code === 'target_has_data'
      ) {
        return {
          moved: false,
          reason: 'target_has_data',
          counts: importJson.counts ?? status.counts,
        };
      }
      throw new HttpError(
        502,
        `target import failed (${importRes.status}): ${typeof importJson === 'string' ? importJson : JSON.stringify(importJson)}`,
      );
    }

    const runner = importJson?.runner as
      | { machineId: string; token: string; teamId: string }
      | undefined;
    if (body.enrollLocalRunner && runner) {
      // Write to remote-runner/machine.json (the single home Tauri remote mode starts from)
      // so the local runner's own homeDir/machine.json is never overwritten.
      try {
        const remoteDir = join(ctx.homeDir, REMOTE_RUNNER_SUBDIR);
        mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
        const machineJson = {
          machineId: runner.machineId,
          token: runner.token,
          teamId: runner.teamId,
          serverUrl: target,
        };
        writeFileSync(
          remoteRunnerCredentialPath(ctx.homeDir),
          `${JSON.stringify(machineJson, null, 2)}\n`,
          { mode: 0o600 },
        );
      } catch {
        // ignore
      }
    }

    return { moved: true, counts, ...(runner ? { runner } : {}) };
  } finally {
    cleanup();
  }
}

export function deleteLocalHostMigrationData(
  ctx: HostMigrationCtx,
  confirm: boolean,
): { deleted: true } {
  if (confirm !== true) throw new HttpError(400, 'confirm must be true');
  const dbPath = join(ctx.dataDir, 'server.db');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    rmIfExists(dbPath + suffix);
  }
  // also remove temp vacuum files if any
  safeReplaceDir(null, join(ctx.homeDir, 'streams'));
  safeReplaceDir(null, ctx.attachmentsDir);
  safeReplaceDir(null, join(ctx.dataDir, 'coordinator'));
  safeReplaceDir(null, join(ctx.dataDir, 'memory'));
  safeReplaceDir(null, ctx.skillsDir);
  // remove the dirs themselves? spec says "deleted" / "wiped" - empty dirs are clean.
  rmIfExists(join(ctx.homeDir, 'streams'));
  rmIfExists(ctx.attachmentsDir);
  rmIfExists(join(ctx.dataDir, 'coordinator'));
  rmIfExists(join(ctx.dataDir, 'memory'));
  rmIfExists(ctx.skillsDir);
  return { deleted: true };
}
