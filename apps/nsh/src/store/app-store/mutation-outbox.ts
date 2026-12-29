import { signal } from "nsh";
import { answerApproval, archiveTodo, deleteArtifactNote, newClientMessageId, patchProject, renameTodo, saveProviderOrder, unarchiveTodo, updateArtifactNote } from "../../api/cairn-client";
import type { HostConfig } from "../../api/types";
import { hostCacheKey } from "../../lib/offline-cache";
import {
  drainMutationOutboxQueue,
  enqueueMutationItem,
  type MutationOp,
  type MutationOutboxItem,
  readMutationOutbox,
  reconcileMutationOutboxAfterRestart,
  writeMutationOutbox,
} from "../../lib/mutation-outbox";
import { bootstrapData, providerOrderOverride } from "./state";

const mutationOutbox = signal<MutationOutboxItem[]>([]);

let hydrated = false;
const activeFlushes = new Map<string, Promise<void>>();
let onMutationFlushed: ((item: MutationOutboxItem) => void) | null = null;
let onMutationFailed: ((item: MutationOutboxItem, err: unknown) => void) | null = null;

export function setMutationOutboxCallbacks(callbacks: {
  onFlushed?: (item: MutationOutboxItem) => void;
  onFailed?: (item: MutationOutboxItem, err: unknown) => void;
}) {
  onMutationFlushed = callbacks.onFlushed ?? null;
  onMutationFailed = callbacks.onFailed ?? null;
}

function updateMutationOutbox(next: MutationOutboxItem[]) {
  mutationOutbox.set(next);
  void writeMutationOutbox(next);
}

export async function hydrateMutationOutbox(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  const loaded = reconcileMutationOutboxAfterRestart(await readMutationOutbox());
  if (loaded.length > 0) {
    const existingIds = new Set(mutationOutbox().map((i) => i.id));
    mutationOutbox.set([...loaded.filter((i) => !existingIds.has(i.id)), ...mutationOutbox()]);
  }
}

export function applyOptimisticTodoPatch(op: MutationOp): void {
  if (op.kind === "answer-approval" || op.kind === "update-artifact-note" || op.kind === "delete-artifact-note") return;
  if (op.kind === "reorder-providers") {
    providerOrderOverride.set([...op.order]);
    bootstrapData.update((boot) =>
      boot
        ? {
            ...boot,
            providerOrder: [...op.order],
            providers: boot.providers
              ? { ...boot.providers, providerOrder: [...op.order], order: [...op.order] }
              : boot.providers,
          }
        : boot,
    );
    return;
  }
  bootstrapData.update((boot) => {
    if (!boot) return boot;
    if (op.kind === "rename-project" || op.kind === "move-project-group") {
      const projects = boot.projects.map((project) => {
        if (project.id !== op.projectId) return project;
        if (op.kind === "rename-project") return { ...project, name: op.name };
        return { ...project, group: op.group };
      });
      return { ...boot, projects };
    }
    const archived = boot.archivedTodos ?? [];
    if (op.kind === "rename-todo") {
      const todos = boot.todos.map((todo) => (todo.id === op.todoId ? { ...todo, title: op.title } : todo));
      const archivedTodos = archived.map((todo) => (todo.id === op.todoId ? { ...todo, title: op.title } : todo));
      return { ...boot, todos, archivedTodos };
    }
    if (op.kind === "archive-todo") {
      const target = boot.todos.find((todo) => todo.id === op.todoId) ?? archived.find((todo) => todo.id === op.todoId);
      if (!target) return boot;
      const updated = { ...target, archivedAt: Date.now() };
      const todos = boot.todos.filter((todo) => todo.id !== op.todoId);
      const archivedTodos = [updated, ...archived.filter((todo) => todo.id !== op.todoId)];
      return { ...boot, todos, archivedTodos };
    }
    const target = archived.find((todo) => todo.id === op.todoId) ?? boot.todos.find((todo) => todo.id === op.todoId);
    if (!target) return boot;
    const restored = { ...target, archivedAt: null };
    const archivedTodos = archived.filter((todo) => todo.id !== op.todoId);
    const todos = [restored, ...boot.todos.filter((todo) => todo.id !== op.todoId)];
    return { ...boot, todos, archivedTodos };
  });
}

export function enqueueOptimisticMutation(host: HostConfig, op: MutationOp): void {
  applyOptimisticTodoPatch(op);
  const hostKey = hostCacheKey(host);
  const next = enqueueMutationItem(mutationOutbox(), {
    id: newClientMessageId(),
    hostKey,
    op,
  });
  updateMutationOutbox(next);
  void flushMutationOutboxForHost(host);
}

async function deliverMutationItem(host: HostConfig, item: MutationOutboxItem): Promise<void> {
  if (item.op.kind === "rename-todo") {
    await renameTodo(host, item.op.todoId, item.op.title);
  } else if (item.op.kind === "archive-todo") {
    await archiveTodo(host, item.op.todoId);
  } else if (item.op.kind === "unarchive-todo") {
    await unarchiveTodo(host, item.op.todoId);
  } else if (item.op.kind === "answer-approval") {
    await answerApproval(host, item.op.sessionId, item.op.requestId, { kind: "option", optionId: item.op.optionId });
  } else if (item.op.kind === "reorder-providers") {
    await saveProviderOrder(host, item.op.teamId, item.op.order);
  } else if (item.op.kind === "rename-project") {
    await patchProject(host, item.op.projectId, { name: item.op.name });
  } else if (item.op.kind === "move-project-group") {
    await patchProject(host, item.op.projectId, { group: item.op.group });
  } else if (item.op.kind === "update-artifact-note") {
    await updateArtifactNote(host, item.op.teamId, item.op.noteId, item.op.body);
  } else {
    await deleteArtifactNote(host, item.op.teamId, item.op.noteId);
  }
  onMutationFlushed?.(item);
}

export function flushMutationOutboxForHost(host: HostConfig): Promise<void> {
  const hostKey = hostCacheKey(host);
  const existing = activeFlushes.get(hostKey);
  if (existing) return existing;
  const run = Promise.resolve().then(async () => {
    await hydrateMutationOutbox();
    await drainMutationOutboxQueue({
      hostKey,
      getItems: () => mutationOutbox(),
      setItems: updateMutationOutbox,
      sendItem: (item) => deliverMutationItem(host, item),
      onPermanentFailure: (item, err) => onMutationFailed?.(item, err),
    });
  });
  const tracked = run.finally(() => {
    if (activeFlushes.get(hostKey) === tracked) activeFlushes.delete(hostKey);
  });
  activeFlushes.set(hostKey, tracked);
  return tracked;
}
