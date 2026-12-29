import { Storage } from "nsh";
import { isOfflineRetryableError, isPermanentClientError } from "./offline-outbox";
import { STORAGE_KEYS } from "./storage-keys";

export type MutationOp =
  | { kind: "rename-todo"; todoId: string; title: string }
  | { kind: "archive-todo"; todoId: string }
  | { kind: "unarchive-todo"; todoId: string }
  | { kind: "answer-approval"; sessionId: string; requestId: string; optionId: string }
  | { kind: "reorder-providers"; teamId: string; order: string[] }
  | { kind: "rename-project"; projectId: string; name: string }
  | { kind: "move-project-group"; projectId: string; group: string | null }
  | { kind: "update-artifact-note"; teamId: string; noteId: string; body: string }
  | { kind: "delete-artifact-note"; teamId: string; noteId: string };

export type MutationOutboxStatus = "pending" | "sending" | "failed";

export interface MutationOutboxItem {
  id: string;
  hostKey: string;
  scopeKey: string;
  op: MutationOp;
  createdAt: number;
  status: MutationOutboxStatus;
  error?: string | null;
}

export interface MutationStorageAdapter {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
}

const MAX_MUTATION_OUTBOX_ITEMS = 100;

export function mutationScopeKey(op: MutationOp): string {
  if (op.kind === "answer-approval") return `approval:${op.sessionId}:${op.requestId}`;
  if (op.kind === "reorder-providers") return `providers:order:${op.teamId}`;
  if (op.kind === "rename-project" || op.kind === "move-project-group") {
    return `project:${op.projectId}`;
  }
  if (op.kind === "update-artifact-note" || op.kind === "delete-artifact-note") {
    return `artifact-note:${op.noteId}`;
  }
  return `todo:${op.todoId}`;
}

export function reconcileMutationOutboxAfterRestart(items: readonly MutationOutboxItem[]): MutationOutboxItem[] {
  return items.map((item) => (item.status === "sending" ? { ...item, status: "pending" } : item));
}

export function enqueueMutationItem(
  items: readonly MutationOutboxItem[],
  input: { id: string; hostKey: string; op: MutationOp; createdAt?: number },
): MutationOutboxItem[] {
  const scopeKey = mutationScopeKey(input.op);
  const createdAt = input.createdAt ?? Date.now();

  if (
    input.op.kind === "rename-todo" ||
    input.op.kind === "reorder-providers" ||
    input.op.kind === "answer-approval" ||
    input.op.kind === "rename-project" ||
    input.op.kind === "move-project-group" ||
    input.op.kind === "update-artifact-note"
  ) {
    let lastIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const candidate = items[i];
      if (
        candidate &&
        candidate.hostKey === input.hostKey &&
        candidate.scopeKey === scopeKey &&
        candidate.status === "pending" &&
        candidate.op.kind === input.op.kind
      ) {
        lastIdx = i;
        break;
      }
    }
    if (lastIdx >= 0) {
      return items.flatMap((item, i) => {
        if (i === lastIdx) return [{ ...item, op: input.op, createdAt, error: null }];
        if (
          item.hostKey === input.hostKey &&
          item.scopeKey === scopeKey &&
          item.status === "pending" &&
          item.op.kind === input.op.kind
        ) {
          return [];
        }
        return [item];
      });
    }
  }

  if (input.op.kind === "archive-todo" || input.op.kind === "unarchive-todo") {
    const opposite = input.op.kind === "archive-todo" ? "unarchive-todo" : "archive-todo";
    let oppositeIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const candidate = items[i];
      if (candidate && candidate.hostKey === input.hostKey && candidate.scopeKey === scopeKey && candidate.status === "pending" && candidate.op.kind === opposite) {
        oppositeIdx = i;
        break;
      }
    }
    if (oppositeIdx >= 0) {
      return items.filter((_, i) => i !== oppositeIdx);
    }
    const sameIdx = items.findIndex(
      (i) => i.hostKey === input.hostKey && i.scopeKey === scopeKey && i.status === "pending" && i.op.kind === input.op.kind,
    );
    if (sameIdx >= 0) return [...items];
  }

  if (input.op.kind === "delete-artifact-note") {
    const filtered = items.filter((i) => !(i.hostKey === input.hostKey && i.scopeKey === scopeKey && i.status === "pending" && i.op.kind === "update-artifact-note"));
    if (filtered.some((i) => i.hostKey === input.hostKey && i.scopeKey === scopeKey && i.status === "pending" && i.op.kind === "delete-artifact-note")) return filtered;
    const delItem: MutationOutboxItem = { id: input.id, hostKey: input.hostKey, scopeKey, op: input.op, createdAt, status: "pending", error: null };
    return [...filtered.filter((i) => i.id !== delItem.id), delItem];
  }

  const next: MutationOutboxItem = {
    id: input.id,
    hostKey: input.hostKey,
    scopeKey,
    op: input.op,
    createdAt,
    status: "pending",
    error: null,
  };
  return [...items.filter((i) => i.id !== next.id), next];
}

export async function readMutationOutbox(storage: MutationStorageAdapter = Storage): Promise<MutationOutboxItem[]> {
  try {
    const raw = await storage.getItem(STORAGE_KEYS.MUTATION_OUTBOX);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is MutationOutboxItem =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as MutationOutboxItem).id === "string" &&
        typeof (entry as MutationOutboxItem).hostKey === "string" &&
        typeof (entry as MutationOutboxItem).scopeKey === "string" &&
        Boolean((entry as MutationOutboxItem).op) &&
        typeof (entry as MutationOutboxItem).op.kind === "string",
    );
  } catch {
    return [];
  }
}

export async function writeMutationOutbox(
  items: readonly MutationOutboxItem[],
  storage: MutationStorageAdapter = Storage,
): Promise<void> {
  const bounded = items.slice(-MAX_MUTATION_OUTBOX_ITEMS);
  await storage.setItem(STORAGE_KEYS.MUTATION_OUTBOX, JSON.stringify(bounded)).catch(() => {});
}

export interface DrainMutationOutboxOptions {
  hostKey: string;
  getItems: () => readonly MutationOutboxItem[];
  setItems: (next: MutationOutboxItem[]) => void;
  sendItem: (item: MutationOutboxItem) => Promise<void>;
  onPermanentFailure?: (item: MutationOutboxItem, err: unknown) => void;
}

export async function drainMutationOutboxQueue(opts: DrainMutationOutboxOptions): Promise<void> {
  while (true) {
    const current = opts
      .getItems()
      .filter((item) => item.hostKey === opts.hostKey && item.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!current) break;

    opts.setItems(opts.getItems().map((i) => (i.id === current.id ? { ...i, status: "sending", error: null } : i)));

    try {
      await opts.sendItem(current);
      opts.setItems(opts.getItems().filter((i) => i.id !== current.id));
    } catch (err) {
      if (isPermanentClientError(err) || !isOfflineRetryableError(err)) {
        opts.setItems(opts.getItems().filter((i) => i.id !== current.id));
        opts.onPermanentFailure?.(current, err);
        continue;
      }
      opts.setItems(opts.getItems().map((i) => (i.id === current.id ? { ...i, status: "pending" } : i)));
      break;
    }
  }
}
