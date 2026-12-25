import type { CairnMessage } from "../api/types";

export type SendKey = string;

const LOCAL_PREFIX = "local-";

function plainMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part.trim();
        if (part && typeof part === "object") {
          const text = (part as { type?: unknown; text?: unknown }).text;
          const kind = (part as { type?: unknown }).type;
          if ((kind === "text" || kind === undefined) && typeof text === "string") return text;
        }
        return "";
      })
      .filter((s) => s.length > 0)
      .join("\n\n");
  }
  if (content && typeof content === "object") {
    const rec = content as { text?: unknown; markdown?: unknown; content?: unknown };
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.markdown === "string") return rec.markdown;
    if (typeof rec.content === "string") return rec.content;
  }
  return "";
}

export function sendKeyFromClientMessageId(clientMessageId: string): SendKey {
  return clientMessageId.startsWith(LOCAL_PREFIX) ? clientMessageId : `${LOCAL_PREFIX}${clientMessageId}`;
}

function extractSendKey(message: Pick<CairnMessage, "id" | "clientMessageId">): SendKey | null {
  if (typeof message.clientMessageId === "string" && message.clientMessageId.length > 0) {
    return sendKeyFromClientMessageId(message.clientMessageId);
  }
  if (message.id.startsWith(LOCAL_PREFIX) && message.id.length > LOCAL_PREFIX.length) {
    return message.id;
  }
  return null;
}

function isOptimisticMessage(message: Pick<CairnMessage, "id">): boolean {
  return message.id.startsWith(LOCAL_PREFIX);
}

export class ThreadLedger {
  private readonly pendingOptimistic = new Map<SendKey, CairnMessage>();
  private readonly liveMessages = new Map<string, CairnMessage>();
  private readonly tombstones = new Set<string>();
  private readonly confirmedSendKeys = new Map<SendKey, string>();

  reset(): void {
    this.pendingOptimistic.clear();
    this.liveMessages.clear();
    this.tombstones.clear();
    this.confirmedSendKeys.clear();
  }

  recordOptimistic(clientMessageId: string, message: CairnMessage, shown: readonly CairnMessage[]): CairnMessage[] {
    const key = sendKeyFromClientMessageId(clientMessageId);
    this.tombstones.delete(key);
    if (this.confirmedSendKeys.has(key)) {
      return [...shown];
    }
    const normalized: CairnMessage = {
      ...message,
      id: key,
      clientMessageId,
    };
    this.pendingOptimistic.set(key, normalized);
    const existingIdx = shown.findIndex((m) => m.id === key || extractSendKey(m) === key);
    if (existingIdx >= 0) {
      const next = [...shown];
      next[existingIdx] = normalized;
      return next;
    }
    return [...shown, normalized];
  }

  failOptimistic(clientMessageId: string, shown: readonly CairnMessage[]): CairnMessage[] {
    const key = sendKeyFromClientMessageId(clientMessageId);
    this.pendingOptimistic.delete(key);
    if (!this.confirmedSendKeys.has(key)) {
      this.tombstones.add(key);
    }
    return shown.filter((m) => m.id !== key);
  }

  confirmOptimistic(clientMessageId: string, saved: CairnMessage, shown: readonly CairnMessage[]): CairnMessage[] {
    const key = sendKeyFromClientMessageId(clientMessageId);
    this.pendingOptimistic.delete(key);
    this.confirmedSendKeys.set(key, saved.id);
    if (this.tombstones.has(saved.id) || this.tombstones.has(key)) {
      return shown.filter((m) => m.id !== key && m.id !== saved.id);
    }
    const normalized: CairnMessage = saved.clientMessageId ? saved : { ...saved, clientMessageId };
    this.liveMessages.set(normalized.id, normalized);
    const hasSaved = shown.some((m) => m.id === normalized.id);
    if (hasSaved) {
      return shown.filter((m) => m.id !== key).map((m) => (m.id === normalized.id ? normalized : m));
    }
    const localIdx = shown.findIndex((m) => m.id === key);
    if (localIdx >= 0) {
      const next = [...shown];
      next[localIdx] = normalized;
      return next;
    }
    return [...shown, normalized];
  }

  applyLiveMessage(incoming: CairnMessage, shown: readonly CairnMessage[]): CairnMessage[] {
    const incomingKey = extractSendKey(incoming);
    if (this.tombstones.has(incoming.id) || (incomingKey !== null && this.tombstones.has(incomingKey))) {
      return [...shown];
    }
    this.liveMessages.set(incoming.id, incoming);
    if (incomingKey !== null) {
      this.pendingOptimistic.delete(incomingKey);
      this.confirmedSendKeys.set(incomingKey, incoming.id);
    }

    const existingIdIdx = shown.findIndex((m) => m.id === incoming.id);
    if (existingIdIdx >= 0) {
      return shown
        .filter((m, idx) => idx === existingIdIdx || (incomingKey === null || extractSendKey(m) !== incomingKey))
        .map((m) => (m.id === incoming.id ? incoming : m));
    }

    if (incomingKey !== null) {
      const keyIdx = shown.findIndex((m) => extractSendKey(m) === incomingKey);
      if (keyIdx >= 0) {
        const next = [...shown];
        next[keyIdx] = incoming;
        return next;
      }
    }

    if (incoming.role === "user" && !incoming.clientMessageId) {
      const incomingText = plainMessageText(incoming.content);
      const legacyIdx = shown.findIndex(
        (m) => isOptimisticMessage(m) && plainMessageText(m.content) === incomingText,
      );
      if (legacyIdx >= 0) {
        const matched = shown[legacyIdx];
        if (matched) {
          const matchedKey = extractSendKey(matched);
          if (matchedKey) {
            this.pendingOptimistic.delete(matchedKey);
            this.confirmedSendKeys.set(matchedKey, incoming.id);
          }
        }
        const next = [...shown];
        next[legacyIdx] = incoming;
        return next;
      }
    }

    return [...shown, incoming];
  }

  tombstone(id: string, shown: readonly CairnMessage[]): CairnMessage[] {
    this.tombstones.add(id);
    this.liveMessages.delete(id);
    this.pendingOptimistic.delete(id);
    for (const m of shown) {
      if (m.id === id) {
        const key = extractSendKey(m);
        if (key) {
          this.tombstones.add(key);
          this.pendingOptimistic.delete(key);
        }
      }
    }
    return shown.filter((m) => m.id !== id);
  }

  untombstone(id: string): void {
    this.tombstones.delete(id);
  }

  reconcileLoaded(
    shown: readonly CairnMessage[],
    latest: readonly CairnMessage[],
    arrivedDuringFetch: readonly CairnMessage[],
    pageSize: number,
  ): CairnMessage[] {
    const cleanLatest = latest.filter((m) => !this.isTombstoned(m));
    const base = this.mergePagedHistory(shown, cleanLatest, pageSize);

    const presentIds = new Set<string>();
    const presentKeys = new Set<SendKey>();
    const latestUserTexts: string[] = [];

    for (const m of base) {
      presentIds.add(m.id);
      const key = extractSendKey(m);
      if (key) {
        presentKeys.add(key);
        if (!isOptimisticMessage(m)) {
          this.pendingOptimistic.delete(key);
          this.confirmedSendKeys.set(key, m.id);
        }
      }
      if (m.role === "user" && !isOptimisticMessage(m)) {
        latestUserTexts.push(plainMessageText(m.content));
      }
      this.liveMessages.delete(m.id);
    }

    const result = [...base];

    for (const [key, opt] of Array.from(this.pendingOptimistic.entries())) {
      if (this.isTombstoned(opt) || presentIds.has(opt.id) || presentKeys.has(key)) {
        this.pendingOptimistic.delete(key);
        continue;
      }
      const confirmedId = this.confirmedSendKeys.get(key);
      if (confirmedId && presentIds.has(confirmedId)) {
        this.pendingOptimistic.delete(key);
        continue;
      }
      if (!opt.clientMessageId) {
        const optText = plainMessageText(opt.content);
        const textIdx = latestUserTexts.indexOf(optText);
        if (textIdx >= 0) {
          latestUserTexts.splice(textIdx, 1);
          this.pendingOptimistic.delete(key);
          continue;
        }
      }
      presentIds.add(opt.id);
      presentKeys.add(key);
      result.push(opt);
    }

    const rescuePool: CairnMessage[] = [...this.liveMessages.values(), ...arrivedDuringFetch];
    for (const live of rescuePool) {
      if (this.isTombstoned(live) || presentIds.has(live.id)) continue;
      const liveKey = extractSendKey(live);
      if (liveKey && presentKeys.has(liveKey)) {
        const optIdx = result.findIndex((m) => isOptimisticMessage(m) && extractSendKey(m) === liveKey);
        if (optIdx >= 0) {
          result[optIdx] = live;
          presentIds.add(live.id);
          this.pendingOptimistic.delete(liveKey);
          this.confirmedSendKeys.set(liveKey, live.id);
        }
        continue;
      }
      presentIds.add(live.id);
      if (liveKey) presentKeys.add(liveKey);
      result.push(live);
    }

    return result;
  }

  private mergePagedHistory(
    shown: readonly CairnMessage[],
    cleanLatest: readonly CairnMessage[],
    pageSize: number,
  ): CairnMessage[] {
    if (cleanLatest.length < pageSize) return [...cleanLatest];
    const firstId = cleanLatest[0]?.id;
    if (!firstId) return [...cleanLatest];
    const overlap = shown.findIndex((m) => m.id === firstId);
    if (overlap <= 0) return [...cleanLatest];
    const older = shown.slice(0, overlap).filter((m) => !this.isTombstoned(m));
    return [...older, ...cleanLatest];
  }

  private isTombstoned(message: Pick<CairnMessage, "id" | "clientMessageId">): boolean {
    if (this.tombstones.has(message.id)) return true;
    const key = extractSendKey(message);
    return key !== null && this.tombstones.has(key);
  }
}
