import { t } from "../../i18n";
import { needsModel } from "../../lib/request-error";
import { showToast } from "../../lib/toast";
import { hostCacheKey, readCachedMessages, writeCachedMessages } from "../../lib/offline-cache";
import { isOfflineRetryableError } from "../../lib/offline-outbox";
import { enqueueOfflineMessage, flushOfflineOutboxForHost, hasPendingOutboxForScope } from "./outbox";
import { batch } from "nsh";
import { ensureProjectChannel, fetchMessages, newClientMessageId, retryFailedTurns, sendConversationMessage, startConversation, sendOarInput, sendTodoMessage, steerChiefMessage, withdrawChiefMessage } from "../../api/cairn-client";
import type { ActiveView, CairnChiefThread, CairnMessage, MessageArrival } from "../../api/types";
import { appendOptimisticMessage, LOCAL_PARTIAL_PREFIX, reconcileFetchedSnapshot, reconcileServerAck } from "../../lib/thread-ledger";
import { hostConfig, bootstrapData, activeView, messages, messagesLoading, messagesError, messagesKept, modelNeededOpen, sendingMessage, activeRun, liveActivity, liveStreamText, liveStreamThinking, streamConnected, MAIN_ATTACHMENT_SCOPE, pendingAttachments, prepareScopedAttachmentsForSend, settingsOpen, activeTodos, conversationIdForView, currentConversationId, sameView, retryingTurn, errorText, coordinatorDraft, settledQuestions, sessionBridge } from "./state";
import { notePresenceActivity } from "./local-host";
import { loadCoordinatorRecords } from "./oar-streams";
import { clearTaskThreadRecords, ensureTaskThreadLoaded, sendToTask } from "./task-threads";
import { loadConversationModel } from "./models";
import { loadArtifactsForActiveView } from "./settings";
import { notesLeft } from "./artifact-notes";
import { MESSAGE_REFRESH_RETRY_SLOW_MS, MESSAGE_REFRESH_RETRY_FAST_MS, activeFetchBuffers, lastLiveWriteByConv, sessionSyncState, noteLiveWrite, tombstonesFor, addTombstone, removeTombstone, rememberConversationMessages } from "./session-sync-state";
import { refreshBootstrapQuiet, scheduleBootstrapRefresh, selectView, syncFollowedConversation } from "./sessions";
import { pruneCollapsedQuestionsForSnapshot } from "./ui-state";

const MESSAGE_PAGE = 40;

export async function loadCurrentMessages() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const v = activeView();
  if (!host) return;
  void loadConversationModel(host, v);

  if (v.kind === "worker") {
    const todo = activeTodos().find((t) => t.id === v.todoId);
    if (todo?.oarSessionId) {
      sessionSyncState.shownConversation = null;
      messages.set([]);
      messagesLoading.set(false);
      void loadArtifactsForActiveView();
      await ensureTaskThreadLoaded(todo.id, { force: true });
      return;
    }
    clearTaskThreadRecords(v.todoId);
  }

  let convId = currentConversationId();
  let token: symbol | null = null;
  if (!convId && v.kind === "project" && teamId) {
    try {
      const ch = await ensureProjectChannel(host, teamId, v.projectId);
      convId = ch.threadId ?? ch.id ?? null;
      if (convId) {
        token = Symbol(convId);
        sessionSyncState.loadingConversation = convId;
        sessionSyncState.loadingToken = token;
      }
      await refreshBootstrapQuiet();
      await syncFollowedConversation(convId);
    } catch {
      if (token && sessionSyncState.loadingToken === token) {
        sessionSyncState.loadingConversation = null;
        sessionSyncState.loadingToken = null;
      }
    }
  }

  if (!convId) {
    if (token && sessionSyncState.loadingToken === token) {
      sessionSyncState.loadingConversation = null;
      sessionSyncState.loadingToken = null;
    }
    sessionSyncState.shownConversation = null;
    messages.set([]);
    activeRun.set(null);
    messagesLoading.set(false);
    return;
  }
  if (!token) {
    token = Symbol(convId);
    sessionSyncState.loadingConversation = convId;
    sessionSyncState.loadingToken = token;
  }
  const fetchBuf = { convId, items: [] as CairnMessage[] };
  activeFetchBuffers.add(fetchBuf);
  const reloading = sessionSyncState.shownConversation === convId;
  if (!reloading) {
    const cached = await readCachedMessages(convId, hostCacheKey(host));
    if (!sameView(activeView(), v)) {
      activeFetchBuffers.delete(fetchBuf);
      if (sessionSyncState.loadingToken === token) {
        sessionSyncState.loadingConversation = null;
        sessionSyncState.loadingToken = null;
      }
      return;
    }
    batch(() => {
      messagesLoading.set(!cached);
      messages.set(cached ?? []);
      if (cached) {
        sessionSyncState.shownConversation = convId;
        rememberConversationMessages(convId, cached);
      }
    });
  }
  messagesError.set(null);
  const fetchStartedAt = Date.now();
  try {
    const res = await fetchMessages(host, convId, MESSAGE_PAGE);
    if (!sameView(activeView(), v)) return;
    const shown = sessionSyncState.shownConversation === convId ? messages() : [];
    const next = reconcileFetchedSnapshot(shown, res.messages, fetchBuf.items, {
      pageSize: MESSAGE_PAGE,
      fetchStartedAt,
      lastLiveWriteAt: lastLiveWriteByConv.get(convId) ?? 0,
      tombstones: tombstonesFor(convId),
    });
    messages.set(next);
    rememberConversationMessages(convId, next);
    pruneCollapsedQuestionsForSnapshot(messages(), settledQuestions(), bootstrapData());
    sessionSyncState.shownConversation = convId;
    activeRun.set(res.activeRun ?? null);
    if (v.kind !== "worker") void loadCoordinatorRecords(host, convId);
    void writeCachedMessages(convId, res.messages, hostCacheKey(host));
  } catch (err) {
    if (!sameView(activeView(), v)) return;
    activeRun.set(null);
    messagesKept.set(sessionSyncState.shownConversation === convId);
    messagesError.set(errorText(err));
  } finally {
    activeFetchBuffers.delete(fetchBuf);
    if (sessionSyncState.loadingToken === token) {
      sessionSyncState.loadingConversation = null;
      sessionSyncState.loadingToken = null;
      messagesLoading.set(false);
    }
  }
}


export async function retryLastTurn() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!host || !teamId || !threadId || retryingTurn()) return;
  retryingTurn.set(true);
  try {
    const { clearedMessageIds = [] } = (await retryFailedTurns(host, teamId, threadId)) ?? {};
    for (const id of clearedMessageIds) addTombstone(threadId, id);
    await loadCurrentMessages();
  } catch (err) {
    showToast(t("storeSessions.retryFailed", { message: errorText(err) }));
  } finally {
    retryingTurn.set(false);
  }
}

function patchChiefThreadPending(threadId: string, updater: (thread: CairnChiefThread) => CairnChiefThread) {
  bootstrapData.update((boot) => {
    if (!boot) return boot;
    return { ...boot, chiefThreads: boot.chiefThreads.map((t) => (t.id === threadId ? updater(t) : t)) };
  });
}

export interface SubmitMessageOptions {
  deferQuestions?: boolean;
  includeComposerAttachments?: boolean;
}

export async function submitMessageToTarget(
  targetView: ActiveView,
  raw: string,
  arrival?: MessageArrival,
  replyUiContext?: string | null,
  opts?: SubmitMessageOptions,
): Promise<boolean> {
  const includeComposerAttachments = opts?.includeComposerAttachments ?? true;
  const notes = includeComposerAttachments
    ? pendingAttachments().flatMap((a) => (a.note ? [a.note.id] : []))
    : [];
  const sent = await deliverMessage(raw, arrival, notes, replyUiContext, targetView, opts);
  if (sent && notes.length > 0) notesLeft(notes);
  return sent;
}

export async function submitMessage(
  raw: string,
  arrival?: MessageArrival,
  replyUiContext?: string | null,
  opts?: SubmitMessageOptions,
): Promise<boolean> {
  return submitMessageToTarget(activeView(), raw, arrival, replyUiContext, opts);
}

async function deliverMessage(
  raw: string,
  arrival?: MessageArrival,
  noteIds: readonly string[] = [],
  replyUiContext?: string | null,
  targetView: ActiveView = activeView(),
  opts?: SubmitMessageOptions,
): Promise<boolean> {
  const cleanReplyUiContext = replyUiContext?.trim() || undefined;
  const deferQuestions = opts?.deferQuestions === true;
  const includeComposerAttachments = opts?.includeComposerAttachments ?? true;
  const host = hostConfig();
  if (!host) return false;
  let content: string;
  let restoreAttachments: () => void;
  if (includeComposerAttachments) {
    const prepared = prepareScopedAttachmentsForSend(MAIN_ATTACHMENT_SCOPE, raw);
    if (!prepared.ok) return false;
    content = prepared.content;
    restoreAttachments = prepared.restore;
  } else {
    content = raw.trim();
    if (!content) return false;
    restoreAttachments = () => {};
  }

  const v = targetView;
  const isActiveView = sameView(v, activeView());
  notePresenceActivity();
  sendingMessage.set(true);
  try {
    if (v.kind === "worker") {
      const todo = activeTodos().find((t) => t.id === v.todoId);
      const outcome = await sendToTask(host, v.todoId, todo, content, arrival, noteIds);
      if (outcome === "sent" && !todo?.oarSessionId && isActiveView)
        setTimeout(() => void loadCurrentMessages(), MESSAGE_REFRESH_RETRY_SLOW_MS);
      return true;
    }

    const convId = conversationIdForView(v);
    const teamId = bootstrapData()?.teamId;
    if (!teamId) {
      restoreAttachments();
      return false;
    }
    const convScope = {
      kind: "conversation" as const,
      conversationId: convId ?? null,
      projectId: v.kind === "project" ? v.projectId : null,
      teamId,
    };
    if (hasPendingOutboxForScope(host, convScope)) {
      enqueueOfflineMessage({
        host,
        clientMessageId: newClientMessageId(),
        scope: convScope,
        content,
        arrival,
        replyUiContext: cleanReplyUiContext,
        ...(deferQuestions ? { deferQuestions: true } : {}),
        noteIds,
      });
      void flushOfflineOutboxForHost(host);
      return true;
    }
    const clientMessageId = newClientMessageId();
    const localId = `local-${clientMessageId}`;
    const sendNow = Date.now();
    const frozenText = isActiveView && arrival === "interrupt" ? liveStreamText() : "";
    const partialId = frozenText.trim().length > 0 ? `${LOCAL_PARTIAL_PREFIX}${clientMessageId}` : null;
    if (isActiveView && convId) noteLiveWrite(convId);
    if (isActiveView) {
      batch(() => {
        messages.update((prev) => {
          const tombstones = convId ? tombstonesFor(convId) : undefined;
          const withPartial =
            partialId !== null
              ? [...prev, { id: partialId, role: "assistant", content: [{ type: "text", text: frozenText }], createdAt: sendNow - 1 }]
              : prev;
          return appendOptimisticMessage(
            withPartial,
            { id: localId, role: "user", content, clientMessageId, createdAt: sendNow },
            tombstones,
          );
        });
        if (partialId !== null) {
          liveStreamText.set("");
          liveStreamThinking.set(false);
          liveActivity.set("");
        }
      });
    }
    let response: unknown;
    try {
      const message = {
        content,
        clientMessageId,
        projectId: v.kind === "project" ? v.projectId : null,
        ...(arrival ? { arrival } : {}),
        ...(cleanReplyUiContext ? { replyUiContext: cleanReplyUiContext } : {}),
        ...(deferQuestions ? { deferQuestions: true } : {}),
      };
      response = convId ? await sendConversationMessage(host, convId, message) : await startConversation(host, teamId, message);
    } catch (err) {
      if (isActiveView) {
        let hadPartial = false;
        messages.update((prev) => {
          hadPartial = partialId !== null && prev.some((m) => m.id === partialId);
          return prev.filter((m) => m.id !== localId && (partialId === null || m.id !== partialId));
        });
        if (hadPartial && liveStreamText().length === 0) liveStreamText.set(frozenText);
      }
      if (isOfflineRetryableError(err)) {
        enqueueOfflineMessage({
          host,
          clientMessageId,
          scope: convScope,
          content,
          arrival,
          replyUiContext: cleanReplyUiContext,
          ...(deferQuestions ? { deferQuestions: true } : {}),
          noteIds,
          error: errorText(err),
        });
        return true;
      }
      throw err;
    }
    const payload = response as { message?: CairnMessage; thread?: CairnChiefThread } | undefined;
    if (isActiveView && payload?.message?.id) {
      const saved = payload.message;
      if (convId) {
        noteLiveWrite(convId);
        for (const buf of activeFetchBuffers) {
          if (buf.convId === convId) buf.items.push(saved);
        }
      }
      messages.update((prev) => reconcileServerAck(prev, localId, saved, convId ? tombstonesFor(convId) : undefined));
    }
    if (convId && payload?.thread) {
      if (isActiveView && payload.thread.activeRun !== undefined) activeRun.set(payload.thread.activeRun);
      if (payload.thread.pending) {
        const nextPending = payload.thread.pending;
        patchChiefThreadPending(convId, (t) => ({ ...t, pending: nextPending }));
      }
    }
    if (!convId) {
      await refreshBootstrapQuiet();
      if (isActiveView) {
        await syncFollowedConversation();
        await loadCurrentMessages();
      }
    } else if (arrival === "queue" || !isActiveView) {
      scheduleBootstrapRefresh();
    } else if (!streamConnected()) {
      setTimeout(() => void loadCurrentMessages(), MESSAGE_REFRESH_RETRY_FAST_MS);
    }
    return true;
  } catch (err) {
    restoreAttachments();
    if (needsModel(err)) {
      modelNeededOpen.set(true);
    } else {
      showToast(t("storeOar.sendFailed", { message: errorText(err) }));
    }
    return false;
  } finally {
    sendingMessage.set(false);
  }
}

export async function sendQueuedChiefMessage(messageId: string): Promise<void> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!host || !teamId || !threadId) return;
  patchChiefThreadPending(threadId, (t) => ({ ...t, pending: (t.pending ?? []).filter((p) => p.messageId !== messageId) }));
  try {
    await steerChiefMessage(host, teamId, threadId, messageId);
    scheduleBootstrapRefresh();
  } catch (err) {
    showToast(t("storeOar.sendFailed", { message: errorText(err) }));
    await refreshBootstrapQuiet();
  }
}

export async function withdrawQueuedChiefMessage(messageId: string): Promise<void> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!host || !teamId || !threadId) return;
  patchChiefThreadPending(threadId, (t) => ({ ...t, pending: (t.pending ?? []).filter((p) => p.messageId !== messageId) }));
  addTombstone(threadId, messageId);
  noteLiveWrite(threadId);
  messages.update((prev) => prev.filter((m) => m.id !== messageId));
  try {
    await withdrawChiefMessage(host, teamId, threadId, messageId);
    scheduleBootstrapRefresh();
  } catch (err) {
    removeTombstone(threadId, messageId);
    showToast(t("storeOar.withdrawFailed", { message: errorText(err) }));
    await refreshBootstrapQuiet();
    await loadCurrentMessages();
  }
}

export function startCoordinatorDraft(text: string) {
  settingsOpen.set(false);
  selectView({ kind: "coordinator" });
  coordinatorDraft.set(text);
}

sessionBridge.loadCurrentMessages = loadCurrentMessages;
