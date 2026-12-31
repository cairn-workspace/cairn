import {
  COMPOSER_DRAFT_MAX_CHARS,
  COMPOSER_DRAFT_SCOPE_RE,
} from "../../../../packages/shared/src/ui-tokens/composer-draft";
import type { ActiveView } from "../api/types";
import { STORAGE_KEYS } from "./storage-keys";

export { COMPOSER_DRAFT_MAX_CHARS, COMPOSER_DRAFT_SCOPE_RE };
export const COMPOSER_DRAFT_DEBOUNCE_MS = 500;
const STORAGE_PREFIX = STORAGE_KEYS.DRAFT_PREFIX;

export interface ComposerDraftSnapshot {
  content: string;
  updatedAt: number | null;
}

export interface ComposerDraftStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface ComposerDraftTransport {
  load(scope: string): Promise<ComposerDraftSnapshot>;
  save(scope: string, content: string): Promise<ComposerDraftSnapshot>;
}

export interface ComposerDraftManagerOptions {
  storage: ComposerDraftStorage;
  transport: () => ComposerDraftTransport | null;
  onDraft: (scope: string, content: string) => void;
  debounceMs?: number;
}

interface StoredDraftRecord {
  content: string;
  updatedAt: number | null;
  dirty: boolean;
}

interface ScopeState {
  content: string;
  updatedAt: number | null;
  dirty: boolean;
  localLoaded: boolean;
  version: number;
  readSeq: number;
  timer: ReturnType<typeof setTimeout> | null;
  saving: Promise<void> | null;
  drain: boolean;
  lastSaveFailed: boolean;
  sendingToken: symbol | null;
  sentSnapshot: string | null;
}

interface DraftSubscriber {
  getScope: () => string;
  onDraft: (scope: string, content: string) => void;
}

export function draftScopeForView(view: ActiveView): string {
  if (view.kind === "project") return `chief:${view.projectId}`;
  if (view.kind === "worker") return `todo:${view.todoId}`;
  return "chief";
}

export function isValidDraftScope(scope: string): boolean {
  return COMPOSER_DRAFT_SCOPE_RE.test(scope);
}

export function parseComposerDraftSnapshot(value: unknown): ComposerDraftSnapshot {
  if (typeof value !== "object" || value === null) {
    throw new Error("malformed draft response");
  }
  const content = "content" in value ? value.content : undefined;
  const updatedAt = "updatedAt" in value ? value.updatedAt : undefined;
  if (typeof content !== "string" || (updatedAt !== null && typeof updatedAt !== "number")) {
    throw new Error("malformed draft response");
  }
  return { content, updatedAt };
}

function parseStoredRecord(raw: string | null): StoredDraftRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const content = "content" in parsed ? parsed.content : undefined;
    const updatedAt = "updatedAt" in parsed ? parsed.updatedAt : undefined;
    const dirty = "dirty" in parsed ? parsed.dirty : undefined;
    if (typeof content !== "string") return null;
    if (updatedAt !== null && typeof updatedAt !== "number") return null;
    if (typeof dirty !== "boolean") return null;
    return { content, updatedAt, dirty };
  } catch {
    return null;
  }
}

export class ComposerDraftManager {
  private readonly entries = new Map<string, ScopeState>();
  private readonly subscribers = new Map<symbol, DraftSubscriber>();
  private readonly debounceMs: number;
  private activeScope: string | null = null;
  private disposed = false;

  constructor(private readonly options: ComposerDraftManagerOptions) {
    this.debounceMs = options.debounceMs ?? COMPOSER_DRAFT_DEBOUNCE_MS;
  }

  subscribe(
    id: symbol,
    getScope: () => string,
    onDraft: (scope: string, content: string) => void,
  ): () => void {
    this.subscribers.set(id, { getScope, onDraft });
    return () => {
      this.subscribers.delete(id);
    };
  }

  async activate(scope: string): Promise<void> {
    if (this.disposed) return;
    const switched = this.activeScope !== null && this.activeScope !== scope;
    if (switched && this.activeScope !== null) {
      const prev = this.entries.get(this.activeScope);
      if (prev && prev.sendingToken === null) {
        void this.flush(this.activeScope);
      }
    }
    this.activeScope = scope;
    const state = this.ensure(scope);
    if (state.sendingToken !== null) {
      this.notifyScope(scope, "");
      return;
    }

    if (!state.localLoaded) {
      if (switched) {
        this.notifyScope(scope, state.content);
      }
      const loadVersion = state.version;
      const loadSeq = state.readSeq;
      const stored = await this.readStorage(scope);
      state.localLoaded = true;
      if (this.disposed || state.sendingToken !== null || state.readSeq !== loadSeq) return;
      if (state.version === loadVersion && stored !== null) {
        state.content = stored.content;
        state.updatedAt = stored.updatedAt;
        state.dirty = stored.dirty;
        this.notifyScope(scope, state.content);
      } else {
        this.notifyScope(scope, state.content);
      }
    } else {
      this.notifyScope(scope, state.content);
    }

    await this.syncScope(scope);
  }

  edit(scope: string, content: string, senderId?: symbol): void {
    if (this.disposed) return;
    const state = this.ensure(scope);
    state.localLoaded = true;
    const brokeSend = state.sendingToken !== null;
    if (brokeSend) {
      if (content === "") return;
      state.sendingToken = null;
      state.sentSnapshot = null;
      state.readSeq += 1;
    } else if (content === state.content && !state.lastSaveFailed) {
      return;
    }
    state.version += 1;
    state.content = content;
    state.dirty = true;
    state.lastSaveFailed = false;
    void this.writeStorage(scope, state);
    this.notifyScope(scope, content, senderId);
    if (content === "") void this.flush(scope);
    else this.schedule(scope, state);
  }

  beginSend(scope: string, words: string, senderId?: symbol): symbol {
    const state = this.ensure(scope);
    state.localLoaded = true;
    this.cancelTimer(state);
    state.version += 1;
    state.readSeq += 1;
    const token = Symbol("draft-send");
    state.sendingToken = token;
    state.sentSnapshot = words;
    this.notifyScope(scope, "", senderId);
    return token;
  }

  async commitSend(scope: string, token: symbol): Promise<void> {
    const state = this.ensure(scope);
    if (state.sendingToken !== token) return;
    state.sendingToken = null;
    state.sentSnapshot = null;
    await this.clear(scope);
  }

  abortSend(scope: string, token: symbol, fallbackWords: string, senderId?: symbol): void {
    const state = this.ensure(scope);
    if (state.sendingToken !== token) return;
    state.sendingToken = null;
    state.sentSnapshot = null;
    state.localLoaded = true;
    if (fallbackWords === state.content && !state.lastSaveFailed) {
      if (state.dirty) this.schedule(scope, state);
      this.notifyScope(scope, fallbackWords, senderId);
      return;
    }
    this.edit(scope, fallbackWords, senderId);
  }

  async clear(scope: string, senderId?: symbol): Promise<void> {
    const state = this.ensure(scope);
    state.localLoaded = true;
    this.cancelTimer(state);
    state.sendingToken = null;
    state.sentSnapshot = null;
    state.readSeq += 1;
    const hadContent =
      state.content !== "" || state.updatedAt !== null || state.dirty || state.saving !== null;
    state.version += 1;
    state.content = "";
    this.notifyScope(scope, "", senderId);
    if (!hadContent) {
      state.dirty = false;
      state.lastSaveFailed = false;
      await this.writeStorage(scope, state);
      return;
    }
    state.dirty = true;
    state.lastSaveFailed = false;
    if (state.saving !== null) state.drain = true;
    await this.writeStorage(scope, state);
    await this.flush(scope);
  }

  flush(scope: string): Promise<void> {
    const state = this.entries.get(scope);
    if (!state) return Promise.resolve();
    this.cancelTimer(state);
    if (state.sendingToken !== null) return Promise.resolve();
    if (state.saving !== null) {
      state.drain = true;
      return state.saving;
    }
    if (!state.dirty) return Promise.resolve();
    if (!isValidDraftScope(scope)) return Promise.resolve();
    if (this.options.transport() === null) return Promise.resolve();
    state.drain = false;
    const saving = this.saveLoop(scope, state).finally(() => {
      state.saving = null;
    });
    state.saving = saving;
    return saving;
  }

  dispose(): void {
    if (this.disposed) return;
    for (const [scope, state] of this.entries) {
      if (state.dirty && state.sendingToken === null) void this.flush(scope);
      this.cancelTimer(state);
    }
    this.subscribers.clear();
    this.disposed = true;
  }

  private notifyScope(scope: string, content: string, excludeId?: symbol): void {
    if (this.activeScope === scope) {
      this.options.onDraft(scope, content);
    }
    for (const [id, sub] of this.subscribers) {
      if (id === excludeId) continue;
      if (sub.getScope() === scope) sub.onDraft(scope, content);
    }
  }

  private async syncScope(scope: string): Promise<void> {
    if (this.disposed || !isValidDraftScope(scope)) return;
    const transport = this.options.transport();
    if (transport === null) return;
    const state = this.ensure(scope);
    if (state.sendingToken !== null) return;
    if (state.dirty) {
      await this.flush(scope);
      return;
    }
    const startedAt = state.version;
    state.readSeq += 1;
    const seq = state.readSeq;
    let remote: ComposerDraftSnapshot;
    try {
      remote = await transport.load(scope);
    } catch {
      return;
    }
    if (
      this.disposed ||
      state.sendingToken !== null ||
      seq !== state.readSeq ||
      startedAt !== state.version ||
      state.dirty
    ) {
      return;
    }
    if (remote.updatedAt === state.updatedAt && remote.content === state.content) {
      return;
    }
    state.content = remote.content;
    state.updatedAt = remote.updatedAt;
    state.dirty = false;
    state.lastSaveFailed = false;
    await this.writeStorage(scope, state);
    this.notifyScope(scope, state.content);
  }

  private async saveLoop(scope: string, state: ScopeState): Promise<void> {
    while (state.dirty && state.sendingToken === null) {
      const transport = this.options.transport();
      if (transport === null) return;
      const sent = state.content;
      state.version += 1;
      let saved: ComposerDraftSnapshot;
      try {
        saved = await transport.save(scope, sent.slice(0, COMPOSER_DRAFT_MAX_CHARS));
      } catch {
        if (state.drain && sent !== "" && state.content === "" && state.sendingToken === null) {
          continue;
        }
        if (state.sendingToken === null) state.lastSaveFailed = true;
        await this.writeStorage(scope, state);
        return;
      }
      state.version += 1;
      if (state.sendingToken !== null) {
        state.updatedAt = saved.updatedAt;
        state.lastSaveFailed = false;
        await this.writeStorage(scope, state);
        return;
      }
      const changedMeanwhile = state.content !== sent;
      state.updatedAt = saved.updatedAt;
      state.dirty = changedMeanwhile;
      state.lastSaveFailed = false;
      await this.writeStorage(scope, state);
      if (!changedMeanwhile) return;
      if (!state.drain && state.content !== "") {
        if (!this.disposed) this.schedule(scope, state);
        return;
      }
    }
  }

  private ensure(scope: string): ScopeState {
    let state = this.entries.get(scope);
    if (!state) {
      state = {
        content: "",
        updatedAt: null,
        dirty: false,
        localLoaded: false,
        version: 0,
        readSeq: 0,
        timer: null,
        saving: null,
        drain: false,
        lastSaveFailed: false,
        sendingToken: null,
        sentSnapshot: null,
      };
      this.entries.set(scope, state);
    }
    return state;
  }

  private schedule(scope: string, state: ScopeState): void {
    this.cancelTimer(state);
    state.timer = setTimeout(() => {
      void this.flush(scope);
    }, this.debounceMs);
  }

  private cancelTimer(state: ScopeState): void {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  private async readStorage(scope: string): Promise<StoredDraftRecord | null> {
    try {
      const raw = await this.options.storage.getItem(`${STORAGE_PREFIX}${scope}`);
      return parseStoredRecord(raw);
    } catch {
      return null;
    }
  }

  private async writeStorage(scope: string, state: ScopeState): Promise<void> {
    const key = `${STORAGE_PREFIX}${scope}`;
    try {
      if (state.content === "" && !state.dirty) {
        await this.options.storage.removeItem(key);
      } else {
        const record: StoredDraftRecord = {
          content: state.content,
          updatedAt: state.updatedAt,
          dirty: state.dirty,
        };
        await this.options.storage.setItem(key, JSON.stringify(record));
      }
    } catch {
      return;
    }
  }
}
