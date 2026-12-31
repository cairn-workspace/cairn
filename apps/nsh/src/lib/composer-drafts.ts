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
  sending: boolean;
  version: number;
  readSeq: number;
  timer: ReturnType<typeof setTimeout> | null;
  saving: Promise<void> | null;
  drain: boolean;
  lastSaveFailed: boolean;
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
  private readonly debounceMs: number;
  private activeScope: string | null = null;
  private disposed = false;

  constructor(private readonly options: ComposerDraftManagerOptions) {
    this.debounceMs = options.debounceMs ?? COMPOSER_DRAFT_DEBOUNCE_MS;
  }

  async activate(scope: string): Promise<void> {
    if (this.disposed) return;
    const switched = this.activeScope !== null && this.activeScope !== scope;
    if (switched && this.activeScope !== null) {
      void this.flush(this.activeScope);
    }
    this.activeScope = scope;
    const state = this.ensure(scope);

    if (state.sending) return;

    if (!state.localLoaded) {
      if (switched) {
        this.options.onDraft(scope, state.content);
      }
      const loadVersion = state.version;
      const stored = await this.readStorage(scope);
      state.localLoaded = true;
      if (!this.disposed && !state.sending && state.version === loadVersion && stored !== null) {
        state.content = stored.content;
        state.updatedAt = stored.updatedAt;
        state.dirty = stored.dirty;
        if (this.activeScope === scope) {
          this.options.onDraft(scope, state.content);
        }
      } else if (!this.disposed && !state.sending && this.activeScope === scope) {
        this.options.onDraft(scope, state.content);
      }
    } else if (this.activeScope === scope && !state.sending) {
      this.options.onDraft(scope, state.content);
    }

    if (state.sending) return;
    await this.syncScope(scope);
  }

  beginSend(scope: string): void {
    const state = this.ensure(scope);
    state.localLoaded = true;
    this.cancelTimer(state);
    state.sending = true;
    state.version += 1;
  }

  endSend(scope: string): void {
    const state = this.entries.get(scope);
    if (state) state.sending = false;
  }

  edit(scope: string, content: string): void {
    if (this.disposed) return;
    const state = this.ensure(scope);
    state.localLoaded = true;
    state.sending = false;
    if (content === state.content && !state.lastSaveFailed) return;
    state.version += 1;
    state.content = content;
    state.dirty = true;
    state.lastSaveFailed = false;
    void this.writeStorage(scope, state);
    if (content === "") void this.flush(scope);
    else this.schedule(scope, state);
  }

  async clear(scope: string): Promise<void> {
    const state = this.ensure(scope);
    state.localLoaded = true;
    state.sending = false;
    this.cancelTimer(state);
    const hadContent =
      state.content !== "" || state.updatedAt !== null || state.dirty || state.saving !== null;
    state.version += 1;
    state.content = "";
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
    if (state.sending) return Promise.resolve();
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
      if (state.dirty) void this.flush(scope);
      this.cancelTimer(state);
    }
    this.disposed = true;
  }

  private async syncScope(scope: string): Promise<void> {
    if (this.disposed || !isValidDraftScope(scope)) return;
    const transport = this.options.transport();
    if (transport === null) return;
    const state = this.ensure(scope);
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
      state.sending ||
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
    if (this.activeScope === scope) {
      this.options.onDraft(scope, state.content);
    }
  }

  private async saveLoop(scope: string, state: ScopeState): Promise<void> {
    while (state.dirty) {
      if (state.sending) return;
      const transport = this.options.transport();
      if (transport === null) return;
      const sent = state.content;
      state.version += 1;
      let saved: ComposerDraftSnapshot;
      try {
        saved = await transport.save(scope, sent.slice(0, COMPOSER_DRAFT_MAX_CHARS));
      } catch {
        if (state.drain && sent !== "" && state.content === "" && !state.sending) {
          continue;
        }
        if (!state.sending) state.lastSaveFailed = true;
        await this.writeStorage(scope, state);
        return;
      }
      state.version += 1;
      if (state.sending) return;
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
        sending: false,
        version: 0,
        readSeq: 0,
        timer: null,
        saving: null,
        drain: false,
        lastSaveFailed: false,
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
