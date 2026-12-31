import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type HostMigrationCounts,
  type HostMigrationLitestreamConfig,
  type HostMigrationLitestreamStatus,
  type HostMigrationLocalBackup,
  hostMigrationStatusSchema,
} from '@cairn/shared';
import * as tar from 'tar';
import { HttpError } from '../lib/errors.js';
import {
  RESTORE_DRILL_TIMER_UNIT,
  validateLitestreamConfig,
} from './cloud-server-bootstrap-script.js';

export type MigrationFetchImpl = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const REQUIRED_ARCHIVE_ENTRIES = ['manifest.json', 'server.db'] as const;

export async function verifyCompactLocalMigrationBackup(archivePath: string): Promise<boolean> {
  if (!existsSync(archivePath)) return false;
  const stats = statSync(archivePath);
  if (!stats.isFile() || stats.size <= 0) return false;
  const seen = new Set<string>();
  try {
    await tar.t({
      file: archivePath,
      onReadEntry: (entry) => {
        seen.add(entry.path.replace(/^\.\//, ''));
      },
    });
  } catch {
    return false;
  }
  return REQUIRED_ARCHIVE_ENTRIES.every((required) => seen.has(required));
}

export async function saveCompactLocalMigrationBackup(
  bundlePath: string,
  homeDir: string,
  nowMs = Date.now(),
): Promise<HostMigrationLocalBackup> {
  const backupsDir = join(homeDir, 'backups');
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const stamp = new Date(nowMs).toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const finalPath = join(backupsDir, `cairn-migration-${stamp}.tar.gz`);
  const tmpPath = `${finalPath}.tmp-${process.pid}`;
  try {
    copyFileSync(bundlePath, tmpPath);
    chmodSync(tmpPath, 0o600);
    const valid = await verifyCompactLocalMigrationBackup(tmpPath);
    if (!valid) {
      throw new HttpError(500, 'compact local backup integrity verification failed');
    }
    const bytes = readFileSync(tmpPath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    renameSync(tmpPath, finalPath);
    chmodSync(finalPath, 0o600);
    return { path: finalPath, bytes: bytes.byteLength, sha256 };
  } catch (err) {
    if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    throw err;
  }
}

export async function verifyTargetCloudHealth(opts: {
  targetOrigin: string;
  headers: Record<string, string>;
  expectedCounts: HostMigrationCounts;
  fetchImpl?: MigrationFetchImpl;
}): Promise<boolean> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const target = opts.targetOrigin.replace(/\/+$/, '');
  const res = await fetchFn(`${target}/api/server/host-migration/status`, {
    headers: opts.headers,
  });
  if (!res.ok) {
    throw new HttpError(502, `target health verification failed (${res.status})`);
  }
  const raw = (await res.json()) as unknown;
  const status = hostMigrationStatusSchema.parse(raw);
  if (
    status.counts.projects < opts.expectedCounts.projects ||
    status.counts.tasks < opts.expectedCounts.tasks ||
    status.counts.messages < opts.expectedCounts.messages ||
    status.counts.secrets < opts.expectedCounts.secrets
  ) {
    throw new HttpError(
      502,
      'target health verification failed: migrated record counts did not match expected export',
    );
  }
  return true;
}

export function buildLitestreamRecoveryInfo(opts: {
  enabled: boolean;
  config?: HostMigrationLitestreamConfig;
  restoreDrillTimer?: string;
}): HostMigrationLitestreamStatus {
  const timer = opts.restoreDrillTimer ?? RESTORE_DRILL_TIMER_UNIT;
  if (!opts.enabled || !opts.config) {
    return {
      enabled: false,
      restoreDrillTimer: timer,
      recoveryCommand:
        'litestream restore -if-db-not-exists -if-replica-exists -config /etc/cairn/litestream.yml /data/server/server.db',
    };
  }
  const validated = validateLitestreamConfig(opts.config);
  const s3Url = `s3://${validated.bucket}/${validated.path}`;
  return {
    enabled: true,
    bucket: validated.bucket,
    restoreDrillTimer: timer,
    recoveryCommand: `litestream restore -if-db-not-exists -o /data/server/server.db ${s3Url}`,
  };
}
