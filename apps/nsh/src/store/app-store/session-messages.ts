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
import { hostConfig, bootstrapData, activeView, messages, messagesLoading, messagesError, messagesKept, modelNeededOpen, sendingMessage, activeRun, holdingUpdates, liveActivity, pendingInputs, oarRecords, oarLoading, liveStreamText, liveStreamThinking, streamConnected, pendingAttachments, settingsOpen, activeTodos, conversationIdForView, currentConversationId, sameView, retryingTurn, errorText, coordinatorDraft, sessionBridge } from "./state";
import { notePresenceActivity } from "./local-host";
import { refreshCurrentOarSession, loadWorkerRecords, loadCoordinatorRecords, patchCurrentOarQueued } from "./oar-streams";
import { loadConversationModel } from "./models";
import { loadArtifactsForActiveView } from "./settings";
import { notesLeft } from "./artifact-notes";
import { MESSAGE_REFRESH_RETRY_SLOW_MS, MESSAGE_REFRESH_RETRY_FAST_MS, activeFetchBuffers, lastLiveWriteByConv, sessionSyncState, noteLiveWrite, tombstonesFor, addTombstone, removeTombstone } from "./session-sync-state";
import { refreshBootstrapQuiet, scheduleBootstrapRefresh, selectView, syncFollowedConversation } from "./sessions";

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
      await loadWorkerRecords(host, todo.oarSessionId);
      return;
    }
    oarRecords.set([]);
    oarLoading.set(false);
  } else {
    oarRecords.set([]);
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
    holdingUpdates.set(null);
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
    messagesLoading.set(!cached);
    messages.set(cached ?? []);
    if (cached) sessionSyncState.shownConversation = convId;
  }
  messagesError.set(null);
  const fetchStartedAt = Date.now();
  try {
    const res = await fetchMessages(host, convId, MESSAGE_PAGE);
    if (!sameView(activeView(), v)) return;
    const shown = sessionSyncState.shownConversation === convId ? messages() : [];
    messages.set(
      reconcileFetchedSnapshot(shown, res.messages, fetchBuf.items, {
        pageSize: MESSAGE_PAGE,
        fetchStartedAt,
        lastLiveWriteAt: lastLiveWriteByConv.get(convId) ?? 0,
        tombstones: tombstonesFor(convId),
      }),
    );
    sessionSyncState.shownConversation = convId;
    activeRun.set(res.activeRun ?? null);
    holdingUpdates.set(res.holdingUpdates ?? null);
    if (v.kind !== "worker") void loadCoordinatorRecords(host, convId);
    void writeCachedMessages(convId, res.messages, hostCacheKey(host));
  } catch (err) {
    activeRun.set(null);
    holdingUpdates.set(null);
    messagesKept.set(sessionSyncState.shownConversation === convId);
    messagesError.set(errorText(err));
  } finally {
    activeFetchBuffers.delete(fetchBuf);
    if (sessionSyncState.loadingToken === token) {
      sessionSyncState.loadingConversation = null;
      sessionSyncState.loadingToken = null;
    }
    messagesLoading.set(false);
  }
}


export async function retryLastTurn() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!host || !teamId || !threadId || retryingTurn()) return;
  retryingTurn.set(true);
  try {
    await retryFailedTurns(host, teamId, threadId);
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
  const composerAtts = includeComposerAttachments ? pendingAttachments() : [];
  const readyAtts = composerAtts.filter((a) => !a.uploading && !a.error && a.token);
  const attTokens = readyAtts.map((a) => a.token!).join("\n");
  const trimmed = raw.trim();
  const content = trimmed && attTokens ? `${trimmed}\n\n${attTokens}` : trimmed || attTokens;
  if (!content) return false;
  if (composerAtts.some((a) => a.error)) {
    showToast(t("storeSessions.uploadFailedBeforeSend"));
    return false;
  }
  if (composerAtts.some((a) => a.uploading)) {
    showToast(t("storeSessions.waitUpload"));
    return false;
  }
  const host = hostConfig();
  if (!host) return false;

  const takenAttachments = composerAtts;
  const restoreAttachments = () => {
    if (takenAttachments.length > 0 && pendingAttachments().length === 0) {
      pendingAttachments.set(takenAttachments);
    }
  };
  if (takenAttachments.length > 0) pendingAttachments.set([]);

  const v = targetView;
  const isActiveView = sameView(v, activeView());
  notePresenceActivity();
  sendingMessage.set(true);
  try {
    if (v.kind === "worker") {
      const todo = activeTodos().find((t) => t.id === v.todoId);
      const workerScope = { kind: "worker" as const, todoId: v.todoId, oarSessionId: todo?.oarSessionId ?? null };
      if (hasPendingOutboxForScope(host, workerScope)) {
        enqueueOfflineMessage({ host, clientMessageId: newClientMessageId(), scope: workerScope, content, arrival, noteIds });
        void flushOfflineOutboxForHost(host);
        return true;
      }
      if (todo?.oarSessionId) {
        const cid = newClientMessageId();
        const sessionId = todo.oarSessionId;
        if (arrival === "queue") {
          patchCurrentOarQueued(sessionId, (prev) =>
            prev.some((q) => q.clientMessageId === cid) ? prev : [...prev, { clientMessageId: cid, text: content, at: Date.now() }],
          );
          try {
            await sendOarInput(host, sessionId, content, cid, arrival);
          } catch (err) {
            patchCurrentOarQueued(sessionId, (prev) => prev.filter((q) => q.clientMessageId !== cid));
            if (isOfflineRetryableError(err)) {
              enqueueOfflineMessage({ host, clientMessageId: cid, scope: { kind: "worker", todoId: v.todoId, oarSessionId: sessionId }, content, arrival, noteIds, error: errorText(err) });
              return true;
            }
            throw err;
          }
          refreshCurrentOarSession(host);
          return true;
        }
        pendingInputs.update((prev) => [...prev, { sessionId, id: cid, text: content }]);
        try {
          await sendOarInput(host, sessionId, content, cid, arrival);
        } catch (err) {
          pendingInputs.update((prev) => prev.filter((p) => p.id !== cid));
          if (isOfflineRetryableError(err)) {
            enqueueOfflineMessage({ host, clientMessageId: cid, scope: { kind: "worker", todoId: v.todoId, oarSessionId: sessionId }, content, arrival, noteIds, error: errorText(err) });
            return true;
          }
          throw err;
        }
        return true;
      }
      const fallbackCid = newClientMessageId();
      try {
        await sendTodoMessage(host, v.todoId, content, fallbackCid);
      } catch (err) {
        if (isOfflineRetryableError(err)) {
          enqueueOfflineMessage({ host, clientMessageId: fallbackCid, scope: { kind: "worker", todoId: v.todoId, oarSessionId: null }, content, arrival, noteIds, error: errorText(err) });
          return true;
        }
        throw err;
      }
      if (isActiveView) setTimeout(() => void loadCurrentMessages(), MESSAGE_REFRESH_RETRY_SLOW_MS);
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
