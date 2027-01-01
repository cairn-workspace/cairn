import { computed } from "nsh";
import type { OarStreamRecord } from "../../api/types";
import type { ChildSession } from "../../lib/work-trace";
import { activeView } from "./state";
import { hasEarlierTaskThreadRecords, loadEarlierTaskThreadRecords, type TaskThreadState, taskThreadOf } from "./task-threads";

const NO_RECORDS: OarStreamRecord[] = [];
const NO_HELPERS: ChildSession[] = [];
const NO_AGENTS: string[][] = [];

const mainTaskId = (): string | null => {
  const view = activeView();
  return view.kind === "worker" ? view.todoId : null;
};

const mainThread = (): TaskThreadState | null => {
  const todoId = mainTaskId();
  return todoId ? taskThreadOf(todoId) : null;
};

export const oarRecords = computed(() => mainThread()?.records ?? NO_RECORDS);
export const oarLoading = computed(() => mainThread()?.recordsLoading ?? false);
export const oarError = computed(() => mainThread()?.recordsError ?? null);
export const currentOarSession = computed(() => mainThread()?.session ?? null);
export const helperSessions = computed(() => mainThread()?.helperSessions ?? NO_HELPERS);
export const nativeAgents = computed(() => mainThread()?.nativeAgents ?? NO_AGENTS);
export const helperView = computed(() => mainThread()?.helperView ?? null);
export const earlierLoading = computed(() => mainThread()?.earlierLoading ?? false);
export const earlierError = computed(() => mainThread()?.earlierError ?? null);

export const hasEarlierRecords = (): boolean => {
  const todoId = mainTaskId();
  return todoId !== null && hasEarlierTaskThreadRecords(todoId);
};

export const loadEarlierRecords = (): Promise<boolean> => {
  const todoId = mainTaskId();
  return todoId ? loadEarlierTaskThreadRecords(todoId) : Promise.resolve(false);
};
