import { hostname } from 'node:os';
import type {
  DesiredHarnessVersions,
  MachineAccountsCapabilities,
  MachineCapabilities,
  TranscriptRow,
} from '@cairn/shared';
import {
  claudeLoginSchema,
  computeMachineHarnessDrift,
  machineRecordSchema,
  parseReportedCapabilities,
  parseStoredCapabilities,
  transcriptPromptRowId,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { apiKey, chiefMessage, type machine } from '../../db/schema.js';
import { hashCredential } from '../../lib/hash.js';
import { noteRelayVisibleSpeech } from '../coordinator/coordinator-relay-responsiveness.js';
import { emitTurnRow, emitTurnTextDelta } from '../oar/agent-turn-kernel.js';
import { turnFileSource } from '../projects/file-source.js';
import { availableRuntimes } from '../tasks/dispatch-eligibility.js';
import {
  type MachineDeps,
  ownedStep,
  type ownedStepRow,
  stepMessageCreatedAt,
} from './machine-deps.js';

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

export function fetchStop(
  deps: { db: Db },
  machine: { id: string | null },
  stepId: string,
): { discard: boolean | null } {
  void machine;

  const stopped = deps.db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, `chief-stop-${stepId}`))
    .get();
  return { discard: stopped === undefined ? null : true };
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

function hasVisibleAssistantTranscriptContent(content: unknown): boolean {
  if (typeof content === 'string') return content.trim() !== '';
  if (Array.isArray(content)) return content.some(hasVisibleAssistantTranscriptContent);
  if (content === null || typeof content !== 'object') return false;
  const record = content as { kind?: unknown; type?: unknown; text?: unknown; content?: unknown };
  if (
    record.type === 'thinking' ||
    record.kind === 'toolcall' ||
    record.kind === 'thinking' ||
    record.kind === 'bg_task' ||
    record.kind === 'agent_todo'
  ) {
    return false;
  }
  if (typeof record.text === 'string') return record.text.trim() !== '';
  if (typeof record.content === 'string') return record.content.trim() !== '';
  return false;
}

export function reportTranscriptDelta(
  deps: MachineDeps,
  machineId: string | null,
  stepId: string,
  text: string,
): void {
  const row = ownedStep(deps, machineId, stepId);
  if (text === '') return;
  if (text.trim() !== '') noteRelayVisibleSpeech(deps.db, row, machineId);
  emitTurnTextDelta(deps, row, text);
}

export function storeTranscriptRow(
  deps: MachineDeps,
  owned: ReturnType<typeof ownedStepRow>,
  stepId: string,
  row: TranscriptRow,
  proof?: { workspace?: string | undefined; generation?: number | undefined },
): void {
  if (row.role === 'assistant' && hasVisibleAssistantTranscriptContent(row.content)) {
    noteRelayVisibleSpeech(deps.db, owned, owned.machineId);
  }
  const origin =
    row.role === 'user' && row.id === transcriptPromptRowId(stepId) ? 'task-prompt' : null;
  emitTurnRow(
    deps,
    owned,
    {
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: stepMessageCreatedAt(owned, row.createdAt),
    },
    {
      origin,
      fileSource: turnFileSource(deps.db, owned, row.role, proof),
    },
  );
}
