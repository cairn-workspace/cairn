import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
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
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RemoteRoute } from '@cairn/shared';
import {
  AES_256_GCM_KEY_BYTES,
  chiefIdFormat,
  type HostMigrationBatchEnrollRunner,
  type HostMigrationCounts,
  type HostMigrationEnrollRunner,
  type HostMigrationMintedRunner,
  type HostMigrationMoveBody,
  type HostMigrationMoveResult,
  type HostMigrationRepointResult,
  type HostMigrationStatus,
  hostMigrationStatusSchema,
  REMOTE_RUNNER_SUBDIR,
} from '@cairn/shared';
import * as tar from 'tar';
import type { Db } from '../db/client.js';
import { defaultOwnerName, seed } from '../db/seed.js';
import { invalidateSkillSourcesCache } from '../integrations/skill-source-store.js';
import { invalidateSkillHashCacheUnder, invalidateSkillScanCache } from '../integrations/skills.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId } from '../lib/ids.js';
import { newMachineToken } from '../lib/keys.js';
import { buildRunnerFallbackUrls } from '../lib/remote-routes.js';
import { createAesGcmEnvelopeCodec, type KeySecretBox } from '../lib/secret-box.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import { clearOarStreamTailCache } from '../runtime/oar/oar-stream-tail-cache.js';
import {
  bootstrapCloudServerTarget,
  bootstrapTargetRunner,
  type CloudMigrationRuntimeDeps,
  runCloudPostMoveVerificationAndCleanup,
} from './cloud-server-migration.js';

export const HOST_MIGRATION_ENROLL_RUNNERS_HEADER = 'x-cairn-enroll-runners';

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
  const mod = await import('better-sqlite3');
  const ctor: unknown = 'default' in mod ? mod.default : mod;
  return ctor as BetterSqliteCtor;
}

function sqliteOf(db: Db): SqliteDb {
  const client: unknown = Reflect.get(db, '$client');
  return client as SqliteDb;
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
  machineHub?: MachineWakeHub;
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
const REPLACED_DATA_SUBDIR = 'replaced-by-move';

type CredentialMap = Record<string, Record<string, Record<string, string>>>; // table -> rowId -> column -> sealed

function b64(buf: Buffer): string {
  return buf.toString('base64');
}
function unb64(s: string): Buffer {
  return Buffer.from(s, 'base64');
}

function makeEphemeralBox(key: Buffer) {
  if (key.length !== AES_256_GCM_KEY_BYTES) throw new Error('bad ephemeral key');
  const box = createAesGcmEnvelopeCodec(key);
  return { key: box.keyBytes, seal: box.seal, open: box.open };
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
  // Remove host-local enrollment/pairing/sign-in secret material so source credentials never travel.
  for (const tbl of [
    'machine_enrollment',
    'device_pairing',
    'paired_device',
    'pairing_grant',
    'browser_session',
  ]) {
    if (hasTable(sqlite, tbl)) {
      sqlite.exec(`DELETE FROM ${tbl}`);
    }
  }

  return creds;
}

function copyDirIfExists(src: string, dest: string): void {
  if (!existsSync(src)) return;
  mkdirSync(dest, { recursive: true });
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
  try {
    await tar.extract({ file: bundlePath, cwd: outDir, strict: true });
  } catch {
    throw new HttpError(400, 'migration bundle is not a valid tar.gz archive');
  }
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
      staged
        .prepare(
          'UPDATE user SET displayNameEdited = 0 WHERE displayNameEdited IS NULL AND displayName = ?',
        )
        .run(defaultOwnerName());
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
  let row: { integrity_check?: string } | Record<string, string> | undefined;
  try {
    row = sqlite.prepare('PRAGMA integrity_check').get() as typeof row;
  } catch {
    throw new HttpError(400, 'migration bundle server.db is not a readable sqlite database');
  }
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

function warnHostMigrationError(context: string, err: unknown, ignoreNoSuchColumn = false): void {
  const detail = err instanceof Error ? err.message : String(err);
  if (ignoreNoSuchColumn && detail.includes('no such column')) return;
  console.warn(`[host-migration] ${context}: ${detail}`);
}

function stripMachinesInStaged(sqlite: SqliteDb): void {
  if (hasTable(sqlite, 'machine')) sqlite.exec('DELETE FROM machine');
  if (hasTable(sqlite, 'team')) {
    try {
      sqlite.exec('UPDATE team SET defaultMachineId = NULL WHERE defaultMachineId IS NOT NULL');
    } catch (err) {
      warnHostMigrationError('clear team.defaultMachineId in staged DB failed', err, true);
    }
  }
  for (const tbl of [
    'machine_enrollment',
    'device_pairing',
    'paired_device',
    'pairing_grant',
    'browser_session',
  ]) {
    if (hasTable(sqlite, tbl)) sqlite.exec(`DELETE FROM ${tbl}`);
  }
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
  const oldChief = chiefIdFormat(srcUserId, srcTeamId);
  const newChief = chiefIdFormat(target.userId, target.teamId);
  for (const table of tables) {
    if (getColumns(sqlite, table).has('chiefId')) {
      sqlite.prepare(`UPDATE "${table}" SET chiefId = ? WHERE chiefId = ?`).run(newChief, oldChief);
    }
  }
  if (hasTable(sqlite, 'chief')) {
    sqlite.prepare('UPDATE chief SET id = ? WHERE id = ?').run(newChief, oldChief);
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
  if (srcTeamId !== target.teamId) {
    sqlite.prepare(`UPDATE team SET id = ? WHERE id = ?`).run(target.teamId, srcTeamId);
  }
  if (srcUserId !== target.userId) {
    sqlite.prepare(`UPDATE user SET id = ? WHERE id = ?`).run(target.userId, srcUserId);
  }
}

function copyTableFromAttached(main: SqliteDb, table: string, keepExisting: boolean): void {
  const mainCols = getColumns(main, table);
  const migratedColsRows = main.prepare(`PRAGMA migrated.table_info("${table}")`).all() as Array<{
    name: string;
  }>;
  const migratedCols = new Set(migratedColsRows.map((r) => r.name));
  const cols = [...mainCols].filter((c) => migratedCols.has(c));
  if (cols.length === 0) return;
  const colList = cols.map((c) => `"${c}"`).join(',');
  if (!keepExisting) main.exec(`DELETE FROM main."${table}"`);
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
      // Preserve the target host's own sign-in/pairing tables so importing a bundle never locks out
      // the device or browser session currently operating the target server.
      const hostLocalAccessTables = new Set(['paired_device', 'pairing_grant', 'browser_session']);
      for (const table of tables) {
        if (hostLocalAccessTables.has(table)) continue;
        if (!migratedTables.has(table)) continue;
        copyTableFromAttached(live, table, table === 'machine' || table === 'machine_enrollment');
      }
      live.exec('COMMIT');
    } catch (err) {
      try {
        live.exec('ROLLBACK');
      } catch (rollbackErr) {
        warnHostMigrationError('live DB rollback failed', rollbackErr);
      }
      throw err;
    }
  } finally {
    try {
      live.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    } catch (err) {
      warnHostMigrationError('restore live DB foreign_keys pragma failed', err);
    }
    try {
      live.exec('DETACH DATABASE migrated');
    } catch (err) {
      warnHostMigrationError('detach migrated DB failed', err);
    }
  }
}

async function backUpBeforeReplace(ctx: HostMigrationCtx): Promise<void> {
  const { bundlePath, cleanup } = await exportHostMigrationBundle(ctx);
  try {
    const dir = join(ctx.dataDir, REPLACED_DATA_SUBDIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const kept = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.tar.gz`);
    copyFileSync(bundlePath, kept);
    chmodSync(kept, 0o600);
  } finally {
    cleanup();
  }
}

function readSourceMachines(sqlite: SqliteDb): {
  defaultMachineId: string | null;
  machines: Array<{
    id: string;
    name: string;
    kind: string;
    hostKey: string | null;
    retiredAt: number | null;
  }>;
} {
  let defaultMachineId: string | null = null;
  if (hasTable(sqlite, 'team') && getColumns(sqlite, 'team').has('defaultMachineId')) {
    const row = sqlite.prepare('SELECT defaultMachineId FROM team LIMIT 1').get() as
      | { defaultMachineId?: string | null }
      | undefined;
    defaultMachineId = row?.defaultMachineId ?? null;
  }
  if (!hasTable(sqlite, 'machine')) {
    return { defaultMachineId, machines: [] };
  }
  const cols = getColumns(sqlite, 'machine');
  const selectHostKey = cols.has('hostKey') ? 'hostKey' : 'NULL as hostKey';
  const selectRetiredAt = cols.has('retiredAt') ? 'retiredAt' : 'NULL as retiredAt';
  const rows = sqlite
    .prepare(`SELECT id, name, kind, ${selectHostKey}, ${selectRetiredAt} FROM machine`)
    .all() as Array<{
    id: string;
    name: string;
    kind: string;
    hostKey?: string | null;
    retiredAt?: number | null;
  }>;
  return {
    defaultMachineId,
    machines: rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      hostKey: r.hostKey ?? null,
      retiredAt: r.retiredAt ?? null,
    })),
  };
}

function remapProjectMachineColumns(
  sqlite: SqliteDb,
  sourceToNewId: ReadonlyMap<string, string>,
): void {
  if (sourceToNewId.size === 0 || !hasTable(sqlite, 'project')) return;
  const cols = getColumns(sqlite, 'project');
  for (const col of ['localMachineId', 'preferredMachineId'] as const) {
    if (!cols.has(col)) continue;
    const stmt = sqlite.prepare(`UPDATE project SET "${col}" = ? WHERE "${col}" = ?`);
    for (const [oldId, newId] of sourceToNewId) {
      stmt.run(newId, oldId);
    }
  }
}

export async function importHostMigrationBundle(
  ctx: HostMigrationCtx,
  bundleBytes: Buffer,
  opts?: {
    enrollRunner?: HostMigrationEnrollRunner;
    enrollRunners?: HostMigrationBatchEnrollRunner[];
    replaceExisting?: boolean;
  },
): Promise<{
  imported: true;
  counts: HostMigrationCounts;
  runner?: { machineId: string; token: string; teamId: string };
  runners?: HostMigrationMintedRunner[];
}> {
  if (bundleBytes.length === 0) throw new HttpError(400, 'migration bundle is empty');
  const status = hostMigrationStatus(ctx);
  if (!status.empty && !opts?.replaceExisting) {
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
    const mintedRunners: HostMigrationMintedRunner[] = [];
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
        // Mint enrollments in staged DB so they land atomically with the copied data.
        const batch = opts?.enrollRunners ?? [];
        if (batch.length > 0) {
          const sourceToNewId = new Map<string, string>();
          let defaultMachineId: string | null = null;
          let targetMachineId: string | null = null;
          let localMachineId: string | null = null;
          for (const spec of batch) {
            const minted = insertEnrollmentMachine(staged, ctx.team.id, {
              name: spec.name,
              ...(spec.hostKey ? { hostKey: spec.hostKey } : {}),
              ...(spec.osPlatform ? { osPlatform: spec.osPlatform } : {}),
            });
            sourceToNewId.set(spec.sourceMachineId, minted.machineId);
            mintedRunners.push({
              sourceMachineId: spec.sourceMachineId,
              role: spec.role,
              machineId: minted.machineId,
              token: minted.token,
              teamId: minted.teamId,
              name: spec.name,
            });
            if (spec.isDefault) defaultMachineId = minted.machineId;
            if (spec.role === 'target') targetMachineId = minted.machineId;
            if (spec.role === 'local') {
              localMachineId = minted.machineId;
              runner = minted;
            }
          }
          const resolvedDefault = defaultMachineId ?? targetMachineId ?? localMachineId;
          if (
            resolvedDefault &&
            hasTable(staged, 'team') &&
            getColumns(staged, 'team').has('defaultMachineId')
          ) {
            staged
              .prepare('UPDATE team SET defaultMachineId = ? WHERE id = ?')
              .run(resolvedDefault, ctx.team.id);
          }
          remapProjectMachineColumns(staged, sourceToNewId);
        } else if (opts?.enrollRunner) {
          runner = insertEnrollmentMachine(staged, ctx.team.id, opts.enrollRunner);
        }
        staged.exec('COMMIT');
      } catch (err) {
        try {
          staged.exec('ROLLBACK');
        } catch (rollbackErr) {
          warnHostMigrationError('staged DB rollback failed', rollbackErr);
        }
        throw err;
      }
      staged.pragma('foreign_keys = ON');
    } finally {
      staged.close();
    }

    if (!status.empty) await backUpBeforeReplace(ctx);
    const live = sqliteOf(ctx.db);
    attachCopyStagedIntoLive(live, stagedDbPath);
    const moved = seed(ctx.db);
    Object.assign(ctx.user, moved.user);
    Object.assign(ctx.team, moved.team);

    safeReplaceDir(join(root, 'streams'), join(ctx.homeDir, 'streams'));
    clearOarStreamTailCache();
    safeReplaceDir(join(root, 'attachments'), ctx.attachmentsDir);
    safeReplaceDir(join(root, 'coordinator'), join(ctx.dataDir, 'coordinator'));
    safeReplaceDir(join(root, 'memory'), join(ctx.dataDir, 'memory'));
    safeReplaceDir(join(root, 'skills'), ctx.skillsDir);
    invalidateSkillScanCache(ctx.skillsDir);
    invalidateSkillHashCacheUnder(ctx.skillsDir);
    invalidateSkillSourcesCache();

    // Remap on-disk team-scoped paths (memory/coordinator) from source team id to target team id.
    remapTeamDirs(join(ctx.dataDir, 'memory', 'teams'), ctx.team.id);
    remapTeamDirs(join(ctx.dataDir, 'coordinator'), ctx.team.id);

    // If runner was created in staged DB, it was copied over. Return it.
    // If enrollRunner was requested but we somehow didn't create it (shouldn't happen), create now.
    if (opts?.enrollRunner && !runner && mintedRunners.length === 0) {
      runner = insertEnrollmentMachine(live, ctx.team.id, opts.enrollRunner);
    }

    const counts = hostMigrationCounts(ctx);
    return {
      imported: true as const,
      counts,
      ...(runner ? { runner } : {}),
      ...(mintedRunners.length > 0 ? { runners: mintedRunners } : {}),
    };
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

export function remoteRunnerCredentialPath(homeDir: string): string {
  return join(homeDir, REMOTE_RUNNER_SUBDIR, 'machine.json');
}

export async function moveHostMigration(
  ctx: HostMigrationCtx,
  body: HostMigrationMoveBody,
  deps?: CloudMigrationRuntimeDeps,
): Promise<HostMigrationMoveResult> {
  const fetchFn = deps?.fetchImpl ?? fetch;
  const bootstrapOutcome = body.bootstrapTarget
    ? await bootstrapCloudServerTarget(body.bootstrapTarget, body.targetOrigin, deps)
    : null;
  const target = trimTrailingSlash(bootstrapOutcome?.origin ?? body.targetOrigin);
  const headers: Record<string, string> = {};
  if (body.targetAuthToken) headers.authorization = `Bearer ${body.targetAuthToken}`;
  if (body.targetCookie) headers.cookie = body.targetCookie;

  const statusRes = await fetchFn(`${target}/api/server/host-migration/status`, { headers });
  if (!statusRes.ok) {
    const detail = await readJsonOrText(statusRes);
    throw new HttpError(
      502,
      `target status check failed (${statusRes.status}): ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`,
    );
  }
  const statusJson = (await statusRes.json()) as unknown;
  const status = hostMigrationStatusSchema.parse(statusJson);
  if (!status.empty && !body.replaceTargetData) {
    return { moved: false, reason: 'target_has_data', counts: status.counts };
  }

  const sourceState = readSourceMachines(sqliteOf(ctx.db));
  const localMachineRow = sourceState.machines.find((m) => m.kind === 'local' && !m.retiredAt);
  const targetMachineRow = body.targetMachineId
    ? sourceState.machines.find((m) => m.id === body.targetMachineId && !m.retiredAt)
    : undefined;
  const shouldRepointPeers = body.repointOtherRunners !== false;
  const otherPeerRows = shouldRepointPeers
    ? sourceState.machines.filter(
        (m) =>
          !m.retiredAt &&
          m.kind !== 'local' &&
          m.id !== localMachineRow?.id &&
          m.id !== body.targetMachineId,
      )
    : [];

  const { bundlePath, counts, cleanup } = await exportHostMigrationBundle(ctx);
  try {
    const bundle = readFileSync(bundlePath);
    const enrollRunner = body.enrollLocalRunner
      ? { name: body.runnerName ?? localMachineRow?.name ?? hostname() }
      : undefined;
    const batchEnroll: HostMigrationBatchEnrollRunner[] = [];
    if (enrollRunner) {
      batchEnroll.push({
        sourceMachineId: localMachineRow?.id ?? '__local__',
        role: 'local',
        name: enrollRunner.name,
        ...(localMachineRow?.hostKey ? { hostKey: localMachineRow.hostKey } : {}),
        ...(localMachineRow && sourceState.defaultMachineId === localMachineRow.id
          ? { isDefault: true }
          : {}),
      });
    }
    if (body.enrollTargetRunner) {
      const targetFallbackName =
        body.targetRunnerName ??
        targetMachineRow?.name ??
        body.bootstrapTarget?.target.replace(/^[^@]+@/, '') ??
        new URL(target).hostname;
      batchEnroll.push({
        sourceMachineId: targetMachineRow?.id ?? '__target__',
        role: 'target',
        name: targetFallbackName,
        ...(targetMachineRow?.hostKey ? { hostKey: targetMachineRow.hostKey } : {}),
        ...(targetMachineRow && sourceState.defaultMachineId === targetMachineRow.id
          ? { isDefault: true }
          : {}),
      });
    }
    for (const peer of otherPeerRows) {
      batchEnroll.push({
        sourceMachineId: peer.id,
        role: 'peer',
        name: peer.name,
        ...(peer.hostKey ? { hostKey: peer.hostKey } : {}),
        ...(sourceState.defaultMachineId === peer.id ? { isDefault: true } : {}),
      });
    }

    const importHeaders: Record<string, string> = {
      ...headers,
      'content-type': 'application/octet-stream',
      ...(batchEnroll.length > 0
        ? {
            [HOST_MIGRATION_ENROLL_RUNNERS_HEADER]: Buffer.from(
              JSON.stringify(batchEnroll),
              'utf8',
            ).toString('base64url'),
          }
        : {}),
    };
    const url = new URL(`${target}/api/server/host-migration/import`);
    if (enrollRunner) url.searchParams.set('enrollRunnerName', enrollRunner.name);
    if (body.replaceTargetData) url.searchParams.set('replaceExisting', '1');

    const importRes = await fetchFn(url.toString(), {
      method: 'POST',
      headers: importHeaders,
      body: bundle,
    });
    const importJson = (await readJsonOrText(importRes)) as {
      code?: string;
      counts?: HostMigrationCounts;
      runner?: { machineId: string; token: string; teamId: string };
      runners?: HostMigrationMintedRunner[];
    };
    if (!importRes.ok) {
      // If target became non-empty between status and import, report cleanly
      if (
        importRes.status === 409 &&
        importJson &&
        typeof importJson === 'object' &&
        importJson.code === 'target_has_data'
      ) {
        if (body.replaceTargetData) {
          throw new HttpError(409, 'target server is too old to replace its data', undefined, {
            code: 'target_too_old',
          });
        }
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

    const mintedList = Array.isArray(importJson?.runners) ? importJson.runners : [];
    let targetFallbackServerUrls: string[] = [];
    try {
      const routesRes = await fetchFn(`${target}/api/remote/routes`, {
        method: 'GET',
        headers,
      });
      if (routesRes.ok) {
        const routesJson = (await routesRes.json()) as { routes?: RemoteRoute[] };
        if (Array.isArray(routesJson?.routes)) {
          targetFallbackServerUrls = buildRunnerFallbackUrls(target, routesJson.routes);
        }
      }
    } catch {
      // Best-effort fallback route discovery; primary target remains valid.
    }
    const localMinted = mintedList.find((r) => r.role === 'local');
    const runner = localMinted
      ? {
          machineId: localMinted.machineId,
          token: localMinted.token,
          teamId: localMinted.teamId,
        }
      : (importJson?.runner as { machineId: string; token: string; teamId: string } | undefined);
    const targetMinted = mintedList.find((r) => r.role === 'target');
    const peerMintedList = mintedList.filter((r) => r.role === 'peer');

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
          ...(targetFallbackServerUrls.length > 0
            ? { fallbackServerUrls: targetFallbackServerUrls }
            : {}),
        };
        writeFileSync(
          remoteRunnerCredentialPath(ctx.homeDir),
          `${JSON.stringify(machineJson, null, 2)}\n`,
          { mode: 0o600 },
        );
      } catch (err) {
        warnHostMigrationError('write remote runner credentials failed', err);
      }
    }

    let targetRunnerBootstrapped: boolean | undefined;
    let targetRunnerError: string | undefined;
    if (body.enrollTargetRunner && targetMinted) {
      const repointedExisting =
        body.targetMachineId !== undefined
          ? (ctx.machineHub?.pushRepoint(body.targetMachineId, {
              serverUrl: target,
              ...(targetFallbackServerUrls.length > 0
                ? { fallbackServerUrls: targetFallbackServerUrls }
                : {}),
              machineId: targetMinted.machineId,
              token: targetMinted.token,
              teamId: targetMinted.teamId,
            }) ?? false)
          : false;
      if (repointedExisting) {
        targetRunnerBootstrapped = true;
      } else if (body.bootstrapTarget) {
        try {
          await bootstrapTargetRunner(
            body.bootstrapTarget,
            {
              machineId: targetMinted.machineId,
              token: targetMinted.token,
              teamId: targetMinted.teamId,
              runnerName: targetMinted.name,
            },
            deps,
          );
          targetRunnerBootstrapped = true;
        } catch (err) {
          targetRunnerBootstrapped = false;
          targetRunnerError = err instanceof Error ? err.message : String(err);
          warnHostMigrationError('target runner bootstrap failed after import', err);
        }
      } else {
        targetRunnerBootstrapped = false;
      }
    }

    const repointedRunners: HostMigrationRepointResult[] = peerMintedList.map((peer) => ({
      sourceMachineId: peer.sourceMachineId,
      name: peer.name,
      machineId: peer.machineId,
      delivered:
        ctx.machineHub?.pushRepoint(peer.sourceMachineId, {
          serverUrl: target,
          ...(targetFallbackServerUrls.length > 0
            ? { fallbackServerUrls: targetFallbackServerUrls }
            : {}),
          machineId: peer.machineId,
          token: peer.token,
          teamId: peer.teamId,
        }) ?? false,
    }));

    const postMove = await runCloudPostMoveVerificationAndCleanup({
      targetOrigin: target,
      headers,
      expectedCounts: counts,
      bundlePath,
      homeDir: ctx.homeDir,
      verifyHealth: Boolean(bootstrapOutcome),
      compactLocalBackup: Boolean(body.compactLocalBackup),
      deleteLocalAfterVerified: Boolean(body.deleteLocalAfterVerified),
      deleteLocalData: () => {
        deleteLocalHostMigrationData(ctx, true);
      },
      deps,
    });

    return {
      moved: true,
      counts,
      ...(runner ? { runner } : {}),
      ...(targetMinted
        ? {
            targetRunner: {
              machineId: targetMinted.machineId,
              token: targetMinted.token,
              teamId: targetMinted.teamId,
            },
          }
        : {}),
      ...(targetRunnerBootstrapped !== undefined ? { targetRunnerBootstrapped } : {}),
      ...(targetRunnerError !== undefined ? { targetRunnerError } : {}),
      ...(repointedRunners.length > 0 ? { repointedRunners } : {}),
      ...(bootstrapOutcome
        ? { bootstrapped: true, targetOrigin: target, litestream: bootstrapOutcome.litestream }
        : {}),
      ...postMove,
    };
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
  safeReplaceDir(null, join(ctx.homeDir, 'streams'));
  safeReplaceDir(null, ctx.attachmentsDir);
  safeReplaceDir(null, join(ctx.dataDir, 'coordinator'));
  safeReplaceDir(null, join(ctx.dataDir, 'memory'));
  safeReplaceDir(null, ctx.skillsDir);
  // remove the dirs themselves? spec says "deleted" / "wiped" - empty dirs are clean.
  rmIfExists(join(ctx.homeDir, 'streams'));
  clearOarStreamTailCache();
  rmIfExists(ctx.attachmentsDir);
  rmIfExists(join(ctx.dataDir, 'coordinator'));
  rmIfExists(join(ctx.dataDir, 'memory'));
  rmIfExists(ctx.skillsDir);
  invalidateSkillScanCache(ctx.skillsDir);
  invalidateSkillHashCacheUnder(ctx.skillsDir);
  invalidateSkillSourcesCache();
  return { deleted: true };
}
