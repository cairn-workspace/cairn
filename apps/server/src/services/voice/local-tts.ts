import { VOICE_TTS_DEFAULT_IDLE_UNLOAD_MS, type VoiceLocalTtsModelId } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine as machineTable } from '../../db/schema.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import type { SynthesizedAudioChunk } from './cloud-tts.js';

export interface LocalTtsRunnerCandidate {
  readonly machineId: string;
  readonly machineName: string;
  readonly readyModels: readonly VoiceLocalTtsModelId[];
  readonly idleUnloadMs: number;
  readonly kind: string;
  readonly loadAvg1: number;
}

export interface LocalTtsSynthesizeInput {
  readonly machineId: string;
  readonly modelId: VoiceLocalTtsModelId;
  readonly text: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly signal?: AbortSignal;
}

export type LocalTtsSynthesizer = (
  input: LocalTtsSynthesizeInput,
) => Promise<SynthesizedAudioChunk>;

function isLocalTtsModelId(id: string): id is VoiceLocalTtsModelId {
  return id === 'cosyvoice-2' || id === 'fish-speech';
}

export function listLocalTtsRunners(
  db: Db,
  machineHub: MachineWakeHub,
  teamId: string,
): LocalTtsRunnerCandidate[] {
  const rows = db
    .select()
    .from(machineTable)
    .where(and(eq(machineTable.teamId, teamId), isNull(machineTable.retiredAt)))
    .all();

  const candidates: LocalTtsRunnerCandidate[] = [];
  for (const row of rows) {
    if (!row.online || !machineHub.isConnected(row.id)) continue;
    const cap = row.capabilities?.tts;
    if (cap?.supported !== true || cap.available === false) continue;
    const readyModels: VoiceLocalTtsModelId[] = [];
    for (const model of cap.models ?? []) {
      if (model.state === 'ready' && isLocalTtsModelId(model.id)) {
        readyModels.push(model.id);
      }
    }
    const computerName = row.capabilities?.computerName?.trim();
    const machineName =
      computerName || row.name.trim() || row.capabilities?.hostname?.trim() || 'Runner';
    candidates.push({
      machineId: row.id,
      machineName,
      readyModels,
      idleUnloadMs: cap.idleUnloadMs ?? VOICE_TTS_DEFAULT_IDLE_UNLOAD_MS,
      kind: row.kind,
      loadAvg1: row.capabilities?.hardware?.loadAvg1 ?? 0,
    });
  }

  candidates.sort((a, b) => {
    if (a.readyModels.length > 0 !== b.readyModels.length > 0) {
      return a.readyModels.length > 0 ? -1 : 1;
    }
    if ((a.kind === 'local') !== (b.kind === 'local')) return a.kind === 'local' ? -1 : 1;
    return a.loadAvg1 - b.loadAvg1;
  });
  return candidates;
}

export function selectLocalTtsRunner(
  db: Db,
  machineHub: MachineWakeHub,
  teamId: string,
  preferredMachineId?: string,
  preferredModelId?: VoiceLocalTtsModelId,
): { runner: LocalTtsRunnerCandidate; modelId: VoiceLocalTtsModelId } | null {
  const runners = listLocalTtsRunners(db, machineHub, teamId).filter((r) => {
    if (r.readyModels.length === 0) return false;
    if (preferredModelId !== undefined) return r.readyModels.includes(preferredModelId);
    return true;
  });
  if (runners.length === 0) return null;
  const chosen =
    (preferredMachineId !== undefined
      ? runners.find((r) => r.machineId === preferredMachineId)
      : undefined) ?? runners[0];
  if (!chosen) return null;
  const modelId = preferredModelId ?? chosen.readyModels[0];
  if (!modelId) return null;
  return { runner: chosen, modelId };
}
