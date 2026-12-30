import { hostname } from 'node:os';
import type {
  DesiredHarnessVersions,
  MachineAccountsCapabilities,
  MachineCapabilities,
} from '@cairn/shared';
import {
  claudeLoginSchema,
  computeMachineHarnessDrift,
  machineRecordSchema,
  parseReportedCapabilities,
  parseStoredCapabilities,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { apiKey, type machine } from '../db/schema.js';
import { hashCredential } from '../lib/hash.js';
import { availableRuntimes } from '../services/tasks/dispatch-eligibility.js';

export function normalizeAccountsForDiff(
  accounts: MachineAccountsCapabilities | null | undefined,
): Record<string, unknown> | null {
  if (accounts == null || typeof accounts !== 'object') return null;
  const entries = Object.entries(accounts).sort(([a], [b]) => a.localeCompare(b));
  const out: Record<string, unknown> = Object.create(null);
  for (const [vendor, slot] of entries) {
    if (slot == null || typeof slot !== 'object' || !Array.isArray(slot.accounts)) continue;
    out[vendor] = {
      ...slot,
      accounts: slot.accounts.map((entry) => {
        if (
          entry == null ||
          typeof entry !== 'object' ||
          entry.usage == null ||
          typeof entry.usage !== 'object'
        ) {
          return entry;
        }
        const normalizedUsage = Object.fromEntries(
          Object.entries(entry.usage).filter(([key]) => key !== 'updatedAt'),
        );
        return { ...entry, usage: normalizedUsage };
      }),
    };
  }
  return out;
}

export function findApiKeyByPlain(db: Db, plain: string) {
  return db
    .select()
    .from(apiKey)
    .where(eq(apiKey.keyHash, hashCredential(plain)))
    .get();
}

function synthesizeInstalledAccountSlots(
  row: typeof machine.$inferSelect,
  parsedCapabilities: MachineCapabilities | null | undefined,
): MachineCapabilities | null | undefined {
  const devinInstalled = parsedCapabilities?.devin?.installed === true;
  const antigravityInstalled = parsedCapabilities?.antigravity?.installed === true;
  const claudeInstalled = row.claudeCodeReport?.installed === true;
  if (!devinInstalled && !antigravityInstalled && !claudeInstalled) return parsedCapabilities;
  const existing = parsedCapabilities?.accounts ?? {};
  let changed = false;
  const nextAccounts: NonNullable<MachineCapabilities['accounts']> = { ...existing };
  if (devinInstalled && nextAccounts.devin === undefined) {
    nextAccounts.devin = { activeAccountId: null, accounts: [] };
    changed = true;
  }
  if (antigravityInstalled && nextAccounts.antigravity === undefined) {
    nextAccounts.antigravity = { activeAccountId: null, accounts: [] };
    changed = true;
  }
  if (claudeInstalled && nextAccounts.claude === undefined) {
    nextAccounts.claude = { activeAccountId: null, accounts: [] };
    changed = true;
  }
  if (!changed) return parsedCapabilities;
  return {
    mcpServers: [],
    skills: [],
    ...(parsedCapabilities ?? {}),
    accounts: nextAccounts,
  };
}

export function toMachineRecord(
  row: typeof machine.$inferSelect,
  runningSteps?: number,
  desiredHarnessVersions?: DesiredHarnessVersions | null,
) {
  const login = claudeLoginSchema.safeParse(row.claudeCodeReport?.login);
  const parsedCapabilities = synthesizeInstalledAccountSlots(
    row,
    parseStoredCapabilities(row.capabilities),
  );
  const reportedHostname =
    row.claudeCodeReport?.hostname ??
    parsedCapabilities?.hostname ??
    (row.kind === 'local' ? hostname() : undefined);
  const harnessDrift =
    desiredHarnessVersions != null && Object.keys(desiredHarnessVersions).length > 0
      ? computeMachineHarnessDrift(
          { capabilities: parsedCapabilities, claudeCodeReport: row.claudeCodeReport },
          desiredHarnessVersions,
        )
      : undefined;
  return machineRecordSchema.parse({
    id: row.id,
    name: row.name,
    ...(reportedHostname !== undefined ? { hostname: reportedHostname } : {}),
    teamId: row.teamId,
    online: row.online,
    offlineReason: row.online ? null : (row.offlineReason ?? null),
    lastSeenAt: row.lastSeenAt,
    latestCliVersion: row.latestCliVersion,
    kind: row.kind,
    enabledRuntimes: availableRuntimes(row),
    acceptsAutoDispatch: row.acceptsAutoDispatch,
    ...(runningSteps !== undefined ? { runningSteps } : {}),
    capabilities: parsedCapabilities,
    ...(harnessDrift !== undefined ? { harnessDrift } : {}),
    ...(login.success ? { claudeLogin: login.data } : {}),
    syncHealth: row.syncHealth ?? null,
    ...(row.roleNote != null && row.roleNote !== '' ? { roleNote: row.roleNote } : {}),
    ...(Array.isArray(row.tags) && row.tags.length > 0 ? { tags: row.tags } : {}),
  });
}

export function parseCapabilitiesField(raw: unknown): MachineCapabilities | undefined {
  if (raw === undefined) return undefined;
  return parseReportedCapabilities(raw);
}
