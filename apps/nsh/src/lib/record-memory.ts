import type { OarStreamRecord } from "../api/types";
import { capLiveRecords } from "./record-stream";

/** What the newest tasks showed when they were left, so that opening one again shows it at once. */
export const REMEMBERED_TASKS = 8;

export interface RememberedRecords {
  records: OarStreamRecord[];
  nextBeforeSeq: number | null;
  exhausted: boolean;
}

const remembered = new Map<string, RememberedRecords>();

const keyOf = (hostUrl: string, sessionId: string) => `${hostUrl}\0${sessionId}`;

export function rememberRecords(hostUrl: string, sessionId: string, left: RememberedRecords): void {
  if (left.records.length === 0) return;
  const key = keyOf(hostUrl, sessionId);
  remembered.delete(key);
  remembered.set(key, withinCap(left));
  const oldest = remembered.keys().next().value;
  if (remembered.size > REMEMBERED_TASKS && oldest !== undefined) remembered.delete(oldest);
}

export const recallRecords = (hostUrl: string, sessionId: string): RememberedRecords | undefined =>
  remembered.get(keyOf(hostUrl, sessionId));

export const forgetAllRecords = (): void => remembered.clear();

/** Drops the oldest records above the cap. What was dropped can be loaded again, so the cursor follows. */
export function withinCap(state: RememberedRecords): RememberedRecords {
  const records = capLiveRecords(state.records);
  return records === state.records ? state : { records, nextBeforeSeq: records[0]!.globalSeq, exhausted: false };
}
