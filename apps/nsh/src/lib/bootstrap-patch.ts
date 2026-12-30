import type { CairnBootstrap, CairnTodo } from "../api/types";
import { SSE_EVENT_TYPES } from "../../../../packages/shared/src/protocol/sse";

export type TeamSeqStatus = "ok" | "stale" | "gap";

export interface TeamSeqTracker {
  onHello: (teamSeq?: number) => { shouldResync: boolean };
  observe: (teamSeq?: unknown) => TeamSeqStatus;
  reset: () => void;
}

export function createTeamSeqTracker(): TeamSeqTracker {
  let lastSeq: number | null = null;
  let hasConnected = false;
  return {
    onHello(teamSeq?: number) {
      const shouldResync = hasConnected;
      hasConnected = true;
      if (typeof teamSeq === "number" && Number.isInteger(teamSeq) && teamSeq >= 0) {
        lastSeq = teamSeq;
      }
      return { shouldResync };
    },
    observe(teamSeq?: unknown): TeamSeqStatus {
      if (typeof teamSeq !== "number" || !Number.isInteger(teamSeq) || teamSeq < 0) return "ok";
      if (lastSeq === null) {
        lastSeq = teamSeq;
        return "ok";
      }
      if (teamSeq <= lastSeq) return "stale";
      if (teamSeq === lastSeq + 1) {
        lastSeq = teamSeq;
        return "ok";
      }
      lastSeq = teamSeq;
      return "gap";
    },
    reset() {
      lastSeq = null;
      hasConnected = false;
    },
  };
}

export interface BootstrapPatchResult {
  handled: boolean;
  next: CairnBootstrap | null;
  changed: boolean;
  refreshBootstrap?: boolean;
}

const STRUCTURAL_MACHINE_FACETS = new Set(["accounts", "desktop", "runtimes", "tools", "speech"]);

function mergeTodo(existing: CairnTodo | undefined, incoming: CairnTodo): CairnTodo {
  if (!existing) return incoming;
  return {
    ...existing,
    ...incoming,
    spec: incoming.spec !== undefined ? incoming.spec : existing.spec,
    output: incoming.output !== undefined ? incoming.output : existing.output,
  };
}

function isArchivedDoc(doc: CairnTodo): boolean {
  return doc.archivedAt != null && doc.archivedAt !== "";
}

function patchTodoUpsert(boot: CairnBootstrap, doc: CairnTodo): BootstrapPatchResult {
  const existingActive = boot.todos.find((t) => t.id === doc.id);
  const existingArchived = (boot.archivedTodos ?? []).find((t) => t.id === doc.id);
  const existing = existingActive ?? existingArchived;
  if (existing && typeof existing.v === "number" && typeof doc.v === "number" && doc.v < existing.v) {
    return { handled: true, next: boot, changed: false };
  }
  const merged = mergeTodo(existing, doc);
  const nextActive = boot.todos.filter((t) => t.id !== doc.id);
  const nextArchived = (boot.archivedTodos ?? []).filter((t) => t.id !== doc.id);
  if (isArchivedDoc(merged)) {
    nextArchived.unshift(merged);
  } else {
    nextActive.unshift(merged);
  }
  return {
    handled: true,
    next: { ...boot, todos: nextActive, archivedTodos: nextArchived },
    changed: true,
  };
}

function patchTodoDeleted(boot: CairnBootstrap, todoId: string): BootstrapPatchResult {
  const nextActive = boot.todos.filter((t) => t.id !== todoId);
  const prevArchived = boot.archivedTodos ?? [];
  const nextArchived = prevArchived.filter((t) => t.id !== todoId);
  const changed = nextActive.length !== boot.todos.length || nextArchived.length !== prevArchived.length;
  return {
    handled: true,
    next: changed ? { ...boot, todos: nextActive, archivedTodos: nextArchived } : boot,
    changed,
  };
}

function patchBuildDoc(boot: CairnBootstrap, doc: Record<string, unknown>): BootstrapPatchResult {
  const buildId = typeof doc.id === "string" ? doc.id : "";
  const todoId = typeof doc.todoId === "string" ? doc.todoId : "";
  if (!buildId || !todoId) return { handled: true, next: boot, changed: false };
  const idx = boot.todos.findIndex((t) => t.id === todoId);
  if (idx === -1 || boot.todos[idx]?.latestBuildId === buildId) {
    return { handled: true, next: boot, changed: false };
  }
  const nextTodos = boot.todos.slice();
  nextTodos[idx] = { ...nextTodos[idx]!, latestBuildId: buildId };
  return { handled: true, next: { ...boot, todos: nextTodos }, changed: true };
}

function patchMachinePresence(boot: CairnBootstrap, event: Record<string, unknown>): BootstrapPatchResult {
  const facets = Array.isArray(event.facets) ? event.facets : [];
  if (facets.some((f) => typeof f === "string" && STRUCTURAL_MACHINE_FACETS.has(f))) {
    return { handled: false, next: boot, changed: false };
  }
  const machineId = typeof event.machineId === "string" ? event.machineId : "";
  if (!machineId) return { handled: false, next: boot, changed: false };
  const idx = boot.machines.findIndex((m) => m.id === machineId);
  if (idx === -1) return { handled: false, next: boot, changed: false };
  const current = boot.machines[idx]!;
  const online = typeof event.online === "boolean" ? event.online : current.online;
  const offlineReason =
    event.offlineReason === null || typeof event.offlineReason === "string"
      ? (event.offlineReason as typeof current.offlineReason)
      : current.offlineReason;
  if (current.online === online && current.offlineReason === offlineReason) {
    return { handled: true, next: boot, changed: false };
  }
  const onlineChanged = current.online !== online;
  const needsBootstrapRefresh =
    onlineChanged &&
    (facets.includes("online") ||
      Boolean(boot.modelSources?.sources?.some((source) => source.machineId === machineId)) ||
      (boot.routingSettings?.ruleIssues?.length ?? 0) > 0);
  const nextMachines = boot.machines.slice();
  nextMachines[idx] = { ...current, online, offlineReason };
  return {
    handled: true,
    next: { ...boot, machines: nextMachines },
    changed: true,
    ...(needsBootstrapRefresh ? { refreshBootstrap: true } : {}),
  };
}

function patchNotification(boot: CairnBootstrap, event: Record<string, unknown>): BootstrapPatchResult {
  const notif = event.notification;
  if (!notif || typeof notif !== "object") return { handled: true, next: boot, changed: false };
  const rec = notif as { entityId?: unknown; readAt?: unknown };
  const entityId = typeof rec.entityId === "string" ? rec.entityId : "";
  if (!entityId) return { handled: true, next: boot, changed: false };
  const prevNotifs =
    boot.notifications && typeof boot.notifications === "object"
      ? (boot.notifications as { unreadThreadIds?: unknown })
      : {};
  const prevIds = Array.isArray(prevNotifs.unreadThreadIds)
    ? prevNotifs.unreadThreadIds.filter((id): id is string => typeof id === "string")
    : [];
  const isRead = rec.readAt != null;
  const hasId = prevIds.includes(entityId);
  if ((isRead && !hasId) || (!isRead && hasId)) {
    return { handled: true, next: boot, changed: false };
  }
  const unreadThreadIds = isRead ? prevIds.filter((id) => id !== entityId) : [...prevIds, entityId];
  return {
    handled: true,
    next: { ...boot, notifications: { ...prevNotifs, unreadThreadIds } },
    changed: true,
  };
}

export function applyTeamEventPatch(
  boot: CairnBootstrap | null,
  event: Record<string, unknown>,
): BootstrapPatchResult {
  const type = event.type;
  if (type === SSE_EVENT_TYPES.sessionUpdated) {
    return { handled: true, next: boot, changed: false };
  }
  if (type === "computer.state" || type === "account_login" || type === "machine_enrollments" || type === SSE_EVENT_TYPES.topModelsOrganize) {
    return { handled: true, next: boot, changed: false };
  }
  if (type === "account_switch") {
    return event.state === "completed"
      ? { handled: false, next: boot, changed: false }
      : { handled: true, next: boot, changed: false };
  }
  if (!boot) return { handled: false, next: boot, changed: false };
  if (type === "todo" && event.doc && typeof event.doc === "object") {
    const doc = event.doc as CairnTodo;
    if (typeof doc.id === "string" && doc.id.length > 0) return patchTodoUpsert(boot, doc);
    return { handled: false, next: boot, changed: false };
  }
  if (type === SSE_EVENT_TYPES.todoDeleted && typeof event.todoId === "string") {
    return patchTodoDeleted(boot, event.todoId);
  }
  if (type === "build" && event.doc && typeof event.doc === "object") {
    return patchBuildDoc(boot, event.doc as Record<string, unknown>);
  }
  if (type === SSE_EVENT_TYPES.machinePresence) {
    return patchMachinePresence(boot, event);
  }
  if (type === "notification") {
    return patchNotification(boot, event);
  }
  return { handled: false, next: boot, changed: false };
}
