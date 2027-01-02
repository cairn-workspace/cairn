import type { CairnMessage, OarStreamRecord } from "../../api/types";

export const MESSAGE_REFRESH_RETRY_SLOW_MS = 1_200;
export const MESSAGE_REFRESH_RETRY_FAST_MS = 900;
export const FOLLOW_RETRY_MS = 2_000;

export const activeFetchBuffers = new Set<{ convId: string; items: CairnMessage[] }>();
export const lastLiveWriteByConv = new Map<string, number>();
export const bootstrapEtagByHost = new Map<string, string>();
export const tombstonesByConv = new Map<string, Set<string>>();
const memoryMessagesByConv = new Map<string, CairnMessage[]>();
const memoryStepsByConv = new Map<string, OarStreamRecord[][]>();

export const sessionSyncState = {
  loadingConversation: null as string | null,
  loadingToken: null as symbol | null,
  shownConversation: null as string | null,
  activeViewTouched: false,
};

export function rememberConversationMessages(convId: string, list: CairnMessage[]) {
  memoryMessagesByConv.set(convId, list);
}

export function rememberedConversationMessages(convId: string): CairnMessage[] | undefined {
  return memoryMessagesByConv.get(convId);
}

export function rememberCoordinatorSessions(convId: string, sessions: OarStreamRecord[][]) {
  memoryStepsByConv.set(convId, sessions);
}

export function rememberedCoordinatorSessions(convId: string): OarStreamRecord[][] | undefined {
  return memoryStepsByConv.get(convId);
}

export function clearConversationViewSnapshots() {
  memoryMessagesByConv.clear();
  memoryStepsByConv.clear();
}

export function noteLiveWrite(convId: string) {
  lastLiveWriteByConv.set(convId, Date.now());
}

export function tombstonesFor(convId: string): ReadonlySet<string> | undefined {
  return tombstonesByConv.get(convId);
}

export function addTombstone(convId: string, messageId: string) {
  let set = tombstonesByConv.get(convId);
  if (!set) {
    set = new Set<string>();
    tombstonesByConv.set(convId, set);
  }
  set.add(messageId);
}

export function removeTombstone(convId: string, messageId: string) {
  const set = tombstonesByConv.get(convId);
  if (!set) return;
  set.delete(messageId);
  if (set.size === 0) tombstonesByConv.delete(convId);
}
