import {
  type AccountSwitchRecord,
  accountSwitchRecordSchema,
  type WorkerCompactionRecord,
  workerCompactionRecordSchema,
} from '@cairn/shared';
import { nowMs } from '../../lib/ids.js';
import type { OarStreamStore } from './oar-stream-store.js';

export async function appendAccountSwitchStreamRecord(
  store: OarStreamStore,
  sessionId: string,
  settledEpoch: number,
  record: AccountSwitchRecord,
): Promise<void> {
  const clean = accountSwitchRecordSchema.parse(record);
  const epochRecords = store.readAll(sessionId).filter((r) => r.runEpoch === settledEpoch);
  const lastSeq = epochRecords.reduce((max, r) => Math.max(r.oarSeq, max), -1);
  await store.appendServerOwned({
    sessionId,
    runEpoch: settledEpoch,
    records: [
      {
        oarSeq: lastSeq + 1,
        at: nowMs(),
        kind: 'lifecycle',
        payload: clean,
      },
    ],
  });
}

export async function appendWorkerCompactionStreamRecord(
  store: OarStreamStore,
  sessionId: string,
  settledEpoch: number,
  record: WorkerCompactionRecord,
): Promise<void> {
  const clean = workerCompactionRecordSchema.parse(record);
  const epochRecords = store.readAll(sessionId).filter((r) => r.runEpoch === settledEpoch);
  const lastSeq = epochRecords.reduce((max, r) => Math.max(r.oarSeq, max), -1);
  await store.appendServerOwned({
    sessionId,
    runEpoch: settledEpoch,
    records: [
      {
        oarSeq: lastSeq + 1,
        at: nowMs(),
        kind: 'lifecycle',
        payload: clean,
      },
    ],
  });
}
