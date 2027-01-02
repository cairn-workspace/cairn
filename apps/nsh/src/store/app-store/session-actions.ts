import { t } from "../../i18n";
import { choosesMergeOption, questionCardOf, questionTaskOf, type QuestionAnswer, type SettledQuestion } from "../../lib/pending-question";
import { githubPermissionsText } from "../../lib/github-permissions";
import { RequestError } from "../../lib/request-error";
import { showToast } from "../../lib/toast";
import { enqueueOptimisticMutation } from "./mutation-outbox";
import type { CodeRequestAnswer } from "../../../../../packages/shared/src/protocol/code-request";
import type { ProjectCreateAnswer } from "../../../../../packages/shared/src/protocol/project-create-request";
import { answerChiefQuestion, answerCodeRequest, answerConnectorRequest, answerProjectCreateRequest, answerSecretRequest, cancelChiefQuestion, deleteTodo, nshApiClient, retryChiefThread, stopAndDoneTodo, stopChiefThread, stopOarSession } from "../../api/cairn-client";
import type { TaskSelectionAction } from "../../lib/task-selection";
import type { HostConfig } from "../../api/types";
import { hostConfig, bootstrapData, activeView, activeRun, liveActivity, liveStreamText, liveStreamThinking, activeTodos, allTodos, currentTodo, currentConversationId, errorText, type HostActionResult, withHost, withHostResult, messages, settledQuestions } from "./state";
import { closeTaskTabByTodoId, leaveQuestionPage } from "./panels";
import { loadCurrentMessages } from "./session-messages";
import { clearCollapsedQuestion } from "./ui-state";
import { refreshBootstrapQuiet, scheduleBootstrapRefresh, selectView } from "./sessions";

function restoreTodo(todoId: string, title: string) {
  const host = hostConfig();
  if (!host) return;
  enqueueOptimisticMutation(host, { kind: "unarchive-todo", todoId });
  showToast(t("storeSessions.restored", { title }), { tone: "ok" });
}

export async function startUpNextTodo(todoId: string): Promise<HostActionResult> {
  const host = hostConfig();
  if (!host) {
    const error = t("taskMenu.startUpNextFailed", { message: t("storeSessions.notConnected") });
    showToast(error, { tone: "error" });
    return { ok: false, error };
  }
  try {
    await nshApiClient(host).todos.orchestrate(todoId);
    await refreshBootstrapQuiet();
    return { ok: true };
  } catch (err) {
    const error = t("taskMenu.startUpNextFailed", { message: errorText(err) });
    showToast(error, { tone: "error" });
    return { ok: false, error };
  }
}

export async function runTodoAction(
  todoId: string,
  action: "start" | "archive" | "unarchive" | "stop-and-done" | "delete",
) {
  const host = hostConfig();
  if (!host) return;
  try {
    if (action === "archive") {
      const title = allTodos().find((todo) => todo.id === todoId)?.title ?? t("storeSessions.taskFallback");
      enqueueOptimisticMutation(host, { kind: "archive-todo", todoId });
      closeTaskTabByTodoId(todoId, { recordClosed: false });
      const v = activeView();
      if (v.kind === "worker" && v.todoId === todoId) selectView({ kind: "coordinator" });
      showToast(t("storeSessions.archived", { title }), { tone: "ok", action: { label: t("storeProjSet.undo"), testID: "task-archive-undo", onPress: () => restoreTodo(todoId, title) } });
      return;
    } else if (action === "unarchive") {
      const title = allTodos().find((todo) => todo.id === todoId)?.title ?? t("storeSessions.taskFallback");
      restoreTodo(todoId, title);
      return;
    } else if (action === "start") {
      await nshApiClient(host).todos.orchestrate(todoId);
    } else if (action === "stop-and-done") {
      await stopAndDoneTodo(host, todoId);
    } else if (action === "delete") {
      await deleteTodo(host, todoId);
      closeTaskTabByTodoId(todoId, { recordClosed: false });
      const v = activeView();
      if (v.kind === "worker" && v.todoId === todoId) {
        selectView({ kind: "coordinator" });
      }
    }
    await refreshBootstrapQuiet();
  } catch (err) {
    showToast(t("storeSessions.actionFailed", { message: errorText(err) }));
  }
}

export async function runBatchTodoAction(todoIds: string[], action: TaskSelectionAction) {
  const mapped = action === "stop" ? "stop-and-done" : action === "restore" ? "unarchive" : action;
  for (const todoId of todoIds) {
    await runTodoAction(todoId, mapped);
  }
}

export async function stopActiveRun() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  const v = activeView();
  try {
    if (v.kind === "worker") {
      const sid = currentTodo()?.oarSessionId;
      if (sid) {
        await stopOarSession(host, sid);
        await loadCurrentMessages();
        return;
      }
    }
    const tid = currentConversationId();
    if (tid && v.kind !== "worker") {
      await stopChiefThread(host, teamId, tid);
      activeRun.set(null);
      liveStreamText.set("");
      liveStreamThinking.set(false);
      liveActivity.set("");
    }
  } catch (err) {
    showToast(t("storeOar.stopFailed", { message: errorText(err) }));
  }
}

export async function retryActiveChief() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const tid = currentConversationId();
  if (!host || !teamId || !tid || activeView().kind === "worker") return;
  try {
    await retryChiefThread(host, teamId, tid);
  } catch (err) {
    showToast(t("storeSessions.retryFailed", { message: errorText(err) }));
  }
}

function applyOptimisticTodoSettlement(todoId: string, merging: boolean) {
  const current = bootstrapData();
  if (!current?.todos?.length) return null;
  let changed = false;
  const nextTodos = current.todos.map((item) => {
    if (item.id !== todoId) return item;
    if (merging) {
      changed = true;
      return {
        ...item,
        section: "in_progress",
        ship: { ...(item.ship ?? { at: Date.now() }), state: "shipping" as const, at: Date.now() },
      };
    }
    if (item.section === "needs_input" || item.phase === "waiting_input") {
      changed = true;
      return {
        ...item,
        section: "in_progress",
        phase: item.phase === "waiting_input" ? "building" : item.phase,
      };
    }
    return item;
  });
  if (!changed) return null;
  const next = { ...current, todos: nextTodos };
  bootstrapData.set(next);
  return { prev: current, next };
}

async function settleQuestion(
  requestId: string,
  settled: SettledQuestion,
  failure: string,
  send: (host: HostConfig, teamId: string, threadId: string) => Promise<unknown>,
  explicitThreadId?: string,
) {
  const threadId = explicitThreadId ?? currentConversationId();
  if (!threadId) return;
  const card = messages()
    .map((m) => questionCardOf(m.content))
    .find((c) => c?.requestId === requestId) ?? null;
  const linkedTodo = card ? questionTaskOf(card, activeTodos()) : null;
  const merging = card !== null && choosesMergeOption(card, settled);
  settledQuestions.set(new Map(settledQuestions()).set(requestId, settled));
  const optimistic =
    linkedTodo && settled !== "dismissed"
      ? applyOptimisticTodoSettlement(linkedTodo.id, merging)
      : null;
  const sent = await withHost(failure, (host, teamId) => send(host, teamId, threadId));
  if (!sent) {
    const left = new Map(settledQuestions());
    left.delete(requestId);
    settledQuestions.set(left);
    if (optimistic && bootstrapData() === optimistic.next) {
      bootstrapData.set(optimistic.prev);
    }
  } else {
    clearCollapsedQuestion(requestId);
    leaveQuestionPage(requestId);
    if (settled !== "dismissed") {
    if (merging) {
      showToast(t("question.receiptMerging"), { tone: "ok" });
    } else if (linkedTodo) {
      showToast(t("question.receiptResumed"), { tone: "ok" });
    }
    }
  }
  await Promise.all([loadCurrentMessages(), refreshBootstrapQuiet()]);
}

export function answerQuestion(requestId: string, answers: readonly QuestionAnswer[], threadId?: string) {
  return settleQuestion(
    requestId,
    { answers },
    t("storeSessions.submitFailed"),
    (host, teamId, tid) => answerChiefQuestion(host, teamId, tid, requestId, answers),
    threadId,
  );
}

export function dismissQuestion(requestId: string, threadId?: string) {
  return settleQuestion(
    requestId,
    "dismissed",
    t("storeSessions.skipQuestionFailed"),
    (host, teamId, tid) => cancelChiefQuestion(host, teamId, tid, requestId),
    threadId,
  );
}

export async function saveSecret(requestId: string, value: string): Promise<{ rejected: boolean; reason: string } | null> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return { rejected: false, reason: t("storeSessions.notConnected") };
  try {
    const answered = await answerSecretRequest(host, teamId, { decision: "save", requestId, value });
    if (answered.outcome === "rejected") return { rejected: true, reason: answered.error };
  } catch (err) {
    return { rejected: false, reason: errorText(err) };
  }
  await loadCurrentMessages();
  return null;
}

export async function declineSecret(requestId: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSessions.skipFailed"), (host, teamId) =>
    answerSecretRequest(host, teamId, { decision: "cancel", requestId }),
  );
  if (res.ok) await loadCurrentMessages();
  return res;
}

export async function linkCode(requestId: string, repository: Extract<CodeRequestAnswer, { decision: "link" }>["repository"]): Promise<string | null> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return t("storeSessions.notConnected");
  try {
    await answerCodeRequest(host, teamId, { decision: "link", requestId, repository });
  } catch (err) {
    return errorText(err);
  }
  await Promise.all([loadCurrentMessages(), refreshBootstrapQuiet()]);
  return null;
}

export async function declineCode(requestId: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSessions.skipFailed"), (host, teamId) =>
    answerCodeRequest(host, teamId, { decision: "cancel", requestId }),
  );
  if (res.ok) await loadCurrentMessages();
  return res;
}

export async function confirmConnectorRequest(requestId: string, connectorId?: string): Promise<string | null> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return t("storeSessions.notConnected");
  try {
    await answerConnectorRequest(host, teamId, {
      decision: "connect",
      requestId,
      ...(connectorId ? { connectorId } : {}),
    });
  } catch (err) {
    if (err instanceof RequestError && err.missingPermissions.length > 0) {
      return t("connectorCard.permissionsStillMissing", { permissions: githubPermissionsText(err.missingPermissions) });
    }
    if (err instanceof RequestError && err.code === "github_permission_check_failed") {
      return t("connectorCard.permissionsCheckFailed");
    }
    return errorText(err);
  }
  await Promise.all([loadCurrentMessages(), refreshBootstrapQuiet()]);
  return null;
}

export async function declineConnectorRequest(requestId: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSessions.skipFailed"), (host, teamId) =>
    answerConnectorRequest(host, teamId, { decision: "cancel", requestId }),
  );
  if (res.ok) await loadCurrentMessages();
  return res;
}

export async function approveCreateProject(
  requestId: string,
  name: string,
  repository?: Extract<ProjectCreateAnswer, { decision: "create" }>["repository"],
): Promise<string | null> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return t("storeSessions.notConnected");
  try {
    await answerProjectCreateRequest(host, teamId, {
      decision: "create",
      requestId,
      name,
      ...(repository !== undefined ? { repository } : {}),
    });
  } catch (err) {
    return errorText(err);
  }
  await Promise.all([loadCurrentMessages(), refreshBootstrapQuiet()]);
  return null;
}

export async function declineCreateProject(requestId: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSessions.skipFailed"), (host, teamId) =>
    answerProjectCreateRequest(host, teamId, { decision: "cancel", requestId }),
  );
  if (res.ok) await loadCurrentMessages();
  return res;
}

