import { Storage } from "nsh";
import type { CairnBootstrap, CairnMessage } from "../api/types";

const BOOTSTRAP_KEY = "cairn.cache.bootstrap";
const MESSAGES_KEY = "cairn.cache.messages";
const MAX_CACHED_CONVERSATIONS = 20;

type CachedMessages = { conversationId: string; messages: CairnMessage[] }[];

async function readJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await Storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export async function readCachedBootstrap(hostUrl: string): Promise<CairnBootstrap | null> {
  const cached = await readJson<{ hostUrl: string; data: CairnBootstrap }>(BOOTSTRAP_KEY);
  return cached?.hostUrl === hostUrl ? cached.data : null;
}

export function writeCachedBootstrap(hostUrl: string, data: CairnBootstrap) {
  void Storage.setItem(BOOTSTRAP_KEY, JSON.stringify({ hostUrl, data })).catch(() => {});
}

export async function readCachedMessages(conversationId: string): Promise<CairnMessage[] | null> {
  const all = await readJson<CachedMessages>(MESSAGES_KEY);
  return all?.find((c) => c.conversationId === conversationId)?.messages ?? null;
}

export async function writeCachedMessages(conversationId: string, messages: CairnMessage[]) {
  const all = (await readJson<CachedMessages>(MESSAGES_KEY)) ?? [];
  const next = [{ conversationId, messages }, ...all.filter((c) => c.conversationId !== conversationId)];
  await Storage.setItem(MESSAGES_KEY, JSON.stringify(next.slice(0, MAX_CACHED_CONVERSATIONS))).catch(() => {});
}
