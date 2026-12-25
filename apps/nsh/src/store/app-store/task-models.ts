import { showToast } from "../../lib/toast";
import { setOarModel, fetchOarModel } from "../../api/cairn-client";
import { signal } from "nsh";
import type { CairnTodo } from "../../api/types";
import { hostConfig, bootstrapData, type ModelChoiceView, errorText } from "./state";
import { rememberRecentModel } from "./recent-models";
import { catalogLabel, modelChoiceOf } from "./models";

const taskModels = signal<Record<string, ModelChoiceView | null>>({});

export function taskModelOf(todo: CairnTodo): ModelChoiceView | null {
  const known = todo.oarSessionId ? taskModels()[todo.oarSessionId] : null;
  if (known) return known;
  const { provider, modelId } = todo.execution ?? {};
  if (!modelId) return null;
  return { provider: provider ?? "", modelId, label: catalogLabel(provider ?? "", modelId) };
}

export async function loadTaskModel(sessionId: string) {
  const host = hostConfig();
  const data = bootstrapData();
  if (!host || !data) return;
  const before = taskModels()[sessionId];
  try {
    const status = await fetchOarModel(host, sessionId);
    if (taskModels()[sessionId] !== before) return;
    if (status.choice ?? status.next) taskModels.update((all) => ({ ...all, [sessionId]: modelChoiceOf(data, status) }));
  } catch {
  }
}

export async function chooseTaskModel(sessionId: string, choice: ModelChoiceView) {
  const host = hostConfig();
  if (!host) return;
  const before = taskModels()[sessionId] ?? null;
  const { provider, modelId, label, thinkingLevel } = choice;
  if (before?.provider !== provider || before.modelId !== modelId) rememberRecentModel({ provider, modelId, label });
  taskModels.update((all) => ({ ...all, [sessionId]: choice }));
  try {
    await setOarModel(host, sessionId, { provider, modelId, thinkingLevel: thinkingLevel ?? null });
  } catch (err) {
    if (taskModels()[sessionId] === choice) taskModels.update((all) => ({ ...all, [sessionId]: before }));
    showToast(`模型切换失败：${errorText(err)}`);
  }
}
