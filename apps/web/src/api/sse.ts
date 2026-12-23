import type {
  ChiefThread,
  ConversationActivityEvent,
  ConversationAgentTodoEvent,
  ConversationMessagesResponse,
  ConversationStepEvent,
  NotificationDelivery,
  NotificationRecord,
  TranscriptRow,
} from '@cairn/shared';
import {
  conversationMessageEventSchema,
  isChiefConversationId,
  notificationDeliverySchema,
  SILENT_NOTIFICATION_TYPES,
  streamHelloEventSchema,
} from '@cairn/shared';
import { type InfiniteData, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { readNotifyPref } from '../board/notify-pref.js';
import { DEMO_MODE } from '../demo/demo-gate.js';
import { desktopNotify } from '../desktop-shell.js';
import { readStoredLocale } from '../i18n/locale.js';
import { resolveCurrentClientId, visibleThreadId } from '../pwa/thread-presence.js';
import { safeLocalStorage } from '../safe-storage.js';
import { activityStore } from './activity.js';
import { agentTodoStore } from './agent-todo.js';
import { useAuth } from './auth.js';
import { api } from './client.js';
import { computerQueryKeys } from './computer-query-scope.js';

const STREAM_CLOSE_GRACE_MS = 2_000;

import { connectionStore } from './connection-state.js';
import {
  attachConnection,
  conversationsInFlight,
  deliverConversationEvent,
  detachConnection,
  reconcileConversations,
  subscribeConversation,
} from './conversation-subscriptions.js';
import { invalidateEventQueries, recoverQueries, refreshQueries } from './invalidate.js';
import { liveTextStore, liveThinkingStore } from './live-thinking.js';
import { textOfContent, thinkingOfContent, toolCallOfContent } from './mappers.js';
import { cacheMessage } from './message-cache.js';
import { notificationDisplayFor } from './notification-display.js';
import { connect, type StreamTarget } from './sse-connection.js';
import { hasInFlightWork } from './sse-guards.js';
import { requestStreamTicket, streamTargetOf } from './stream-target.js';
import { applyTeamStreamEvent } from './team-stream-cache.js';

async function streamUrl(path: string): Promise<string | StreamTarget> {
  if (DEMO_MODE) return path;
  return streamTargetOf(path, await requestStreamTicket());
}

function withTicket(path: string, ticket: string | null): string {
  if (ticket === null || ticket === '') return path;
  return `${path}?ticket=${encodeURIComponent(ticket)}`;
}

export function useTeamStream(teamId: string | undefined, enabled: boolean): boolean {
  const qc = useQueryClient();
  const auth = useAuth();
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => {
    setReconnecting(false);
    if (teamId === undefined || !enabled || auth.gateOpen) return;
    return startTeamStream(
      teamId,
      qc,
      auth.generation,
      null,
      () => streamUrl(`/api/teams/${teamId}/stream`),
      setReconnecting,
    );
  }, [teamId, enabled, qc, auth]);
  return enabled && !auth.gateOpen && reconnecting;
}

let notificationNavigator: ((href: string) => void) | null = null;

export function registerNotificationNavigator(navigate: ((href: string) => void) | null): void {
  notificationNavigator = navigate;
}

export function startTeamStream(
  teamId: string,
  qc: QueryClient,
  generation = 0,
  ticket: string | null = null,
  resolvePath: (() => Promise<string | StreamTarget>) | null = null,
  onReconnecting?: (reconnecting: boolean) => void,
): () => void {
  const connection = connectionStore.attach();
  const disconnect = connect(
    resolvePath ?? withTicket(`/api/teams/${teamId}/stream`, ticket),
    (ev, attachment) => {
      if (ev.type === 'hello') {
        const hello = streamHelloEventSchema.safeParse(ev);
        if (!hello.success) return;
        attachment.establish();
        attachConnection(
          hello.data.connectionId,
          hello.data.followRevision === true,
          (isCurrent, followedIds) => {
            const recovering = attachment.acknowledge(isCurrent, (signal) =>
              recoverQueries(qc, signal),
            );
            const streams = conversationStreams.get(qc);
            if (streams === undefined) return;
            for (const id of followedIds) {
              const stream = streams.get(id);
              if (stream === undefined || !stream.pendingInitialRefresh) continue;
              stream.pendingInitialRefresh = false;
              if (!recovering) void refreshQueries(qc, { queryKey: ['messages', id] });
            }
          },
          attachment.replace,
        );
        return;
      }
      if (ev.type === 'conversation') {
        deliverConversationEvent(
          teamId,
          ev.conversationId as string,
          ev.event as Record<string, unknown>,
        );
        return;
      }
      if (ev.type === 'notification') {
        const notification = applyTeamStreamEvent(qc, teamId, ev);
        const parsedDelivery =
          ev.delivery === undefined ? null : notificationDeliverySchema.safeParse(ev.delivery);
        const delivery = parsedDelivery?.success ? parsedDelivery.data : undefined;
        if (notification !== undefined) {
          void handleNotificationEvent(teamId, notification, delivery);
        }
        return;
      }
      const notification = applyTeamStreamEvent(qc, teamId, ev);
      if (notification !== undefined) void handleNotificationEvent(teamId, notification);
    },
    {
      onReconnecting,
      onAttemptFailed: connection.noteFailedAttempt,
      onPlannedRestart: connection.markPlannedRestart,
      onTransportLost: detachConnection,
      inFlight: () => hasInFlightWork(qc) || conversationsInFlight(),
      reconcile: () =>
        reconcileConversations(() => invalidateEventQueries(qc, { type: 'reconcile', teamId })),
    },
    {
      onConnectionChange: connection.setConnected,
      onWakeHint: connectionStore.onWakeHint,
    },
  );
  void resolveCurrentClientId();
  const unsubFailed =
    desktopNotify()?.onFailed?.((deliveryId) => {
      const target = pendingDeliveryMeta.get(deliveryId);
      if (target === undefined) return;
      pendingDeliveryMeta.delete(deliveryId);
      void reportDeliveryFailed(target.teamId, target.entityId, deliveryId);
    }) ?? (() => {});
  const unsubCache =
    typeof qc.getQueryCache === 'function'
      ? qc.getQueryCache().subscribe((event) => {
          if (event.type !== 'updated') return;
          const key = event.query.queryKey;
          if (!Array.isArray(key) || key[0] !== 'notifications' || key[1] !== teamId) return;
          const data = event.query.state.data as { unreadThreadIds?: string[] } | undefined;
          if (data?.unreadThreadIds !== undefined) {
            syncDeliveredBanners(data.unreadThreadIds);
          }
        })
      : () => {};
  return () => {
    unsubFailed();
    unsubCache();
    disconnect();
    connection.detach();
    detachConnection();
    for (const queryKey of Object.values(computerQueryKeys(teamId, generation))) {
      qc.removeQueries({ queryKey });
    }
  };
}

const deliveredTagsByEntity = new Map<string, string>();
const pendingDeliveryMeta = new Map<string, { teamId: string; entityId: string }>();

function reportDeliveryFailed(teamId: string, entityId: string, deliveryId: string): Promise<void> {
  return api
    .post(
      `/api/teams/${encodeURIComponent(teamId)}/notifications/${encodeURIComponent(entityId)}/delivery-failed`,
      { deliveryId },
    )
    .then(() => undefined)
    .catch((error) => {
      console.debug('cairn: recoverable operation failed', error);
    });
}

function syncDeliveredBanners(unreadEntityIds: readonly string[]): void {
  const unread = new Set(unreadEntityIds);
  const desktop = desktopNotify();
  for (const [entityId, tag] of deliveredTagsByEntity) {
    if (!unread.has(entityId)) {
      deliveredTagsByEntity.delete(entityId);
      desktop?.dismiss?.(tag);
    }
  }
}

const NOTIFICATION_ICON_PATH = '/icon-192.png';

async function showViaServiceWorker(
  title: string,
  body: string,
  tag: string,
  href: string,
): Promise<boolean> {
  if (!('serviceWorker' in navigator)) return false;
  try {
    const registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), STREAM_CLOSE_GRACE_MS)),
    ]);
    if (registration === null) return false;
    await registration.showNotification(title, {
      body,
      tag,
      icon: NOTIFICATION_ICON_PATH,
      data: { href },
    });
    return true;
  } catch {
    return false;
  }
}

async function handleNotificationEvent(
  teamId: string,
  record: NotificationRecord,
  delivery?: NotificationDelivery,
): Promise<void> {
  if (record.readAt !== null) {
    deliveredTagsByEntity.delete(record.entityId);
    desktopNotify()?.dismiss?.(record.id);
    return;
  }
  if (SILENT_NOTIFICATION_TYPES.includes(record.type)) return;

  if (delivery !== undefined) {
    if (delivery.targetClientId === null) return;
    const myClientId = await resolveCurrentClientId();
    if (delivery.targetClientId !== myClientId) return;
  }

  if (readNotifyPref(safeLocalStorage()) === 'off') {
    if (delivery?.id !== undefined) {
      void reportDeliveryFailed(teamId, record.entityId, delivery.id);
    }
    return;
  }

  const { title, body, href } = notificationDisplayFor(
    record,
    readStoredLocale(safeLocalStorage()),
  );
  if (visibleThreadId() === record.entityId) return;
  const desktop = desktopNotify();
  if (desktop !== null) {
    if (delivery?.id !== undefined) {
      pendingDeliveryMeta.set(delivery.id, { teamId, entityId: record.entityId });
      if (pendingDeliveryMeta.size > 200) {
        const oldest = pendingDeliveryMeta.keys().next().value;
        if (oldest !== undefined) pendingDeliveryMeta.delete(oldest);
      }
    }
    deliveredTagsByEntity.set(record.entityId, record.id);
    desktop.show({
      title,
      body,
      href,
      tag: record.id,
      ...(delivery?.id !== undefined ? { deliveryId: delivery.id } : {}),
    });
    return;
  }
  if (delivery === undefined && !document.hidden) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    if (delivery?.id !== undefined) {
      void reportDeliveryFailed(teamId, record.entityId, delivery.id);
    }
    return;
  }
  void showViaServiceWorker(title, body, record.id, href).then((shown) => {
    if (shown) return;
    try {
      const fallback = new Notification(title, {
        body,
        tag: record.id,
        icon: NOTIFICATION_ICON_PATH,
      });
      fallback.onclick = () => {
        window.focus();
        if (notificationNavigator !== null) {
          notificationNavigator(href);
          return;
        }
        window.location.assign(href);
      };
      if (delivery?.id !== undefined) {
        const deliveryId = delivery.id;
        fallback.onerror = () => {
          void reportDeliveryFailed(teamId, record.entityId, deliveryId);
        };
      }
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
      if (delivery?.id !== undefined) {
        void reportDeliveryFailed(teamId, record.entityId, delivery.id);
      }
    }
  });
}

export interface ConversationStreamHandlers {
  todoId?: string;
  onMessage?: (row: TranscriptRow, clientMessageId?: string) => void;
  onStep?: (step: ConversationStepEvent['step']) => void;
}

export function endThreadRun(qc: QueryClient, teamId: string, threadId: string): void {
  qc.setQueryData<ChiefThread[]>(['chiefThreads', teamId], (rows) =>
    rows?.map((row) =>
      row.id === threadId && row.activeRun != null ? { ...row, activeRun: null } : row,
    ),
  );
}

export function useConversationStream(
  conversationId: string | undefined,
  enabled: boolean,
  handlers: ConversationStreamHandlers,
): void {
  const qc = useQueryClient();
  const { onMessage, onStep, todoId } = handlers;
  const auth = useAuth();
  useEffect(() => {
    if (conversationId === undefined || !enabled || auth.gateOpen) return;
    return startConversationStream(conversationId, qc, {
      onMessage,
      onStep,
      ...(todoId === undefined ? {} : { todoId }),
    });
  }, [conversationId, enabled, qc, onMessage, onStep, todoId, auth]);
}

type SharedConversationStream = {
  listeners: Set<ConversationStreamHandlers>;
  stop: () => void;
  pendingInitialRefresh: boolean;
};

const conversationStreams = new WeakMap<QueryClient, Map<string, SharedConversationStream>>();

export function startConversationStream(
  conversationId: string,
  qc: QueryClient,
  handlers: ConversationStreamHandlers,
): () => void {
  let streams = conversationStreams.get(qc);
  if (streams === undefined) {
    streams = new Map();
    conversationStreams.set(qc, streams);
  }
  let stream = streams.get(conversationId);
  if (stream === undefined) {
    const listeners = new Set<ConversationStreamHandlers>();
    const pendingInitialRefresh = qc
      .getQueryCache()
      .findAll({ queryKey: ['messages', conversationId] })
      .some((query) => query.state.data !== undefined);
    stream = {
      listeners,
      stop: connectConversation(conversationId, qc, listeners),
      pendingInitialRefresh,
    };
    streams.set(conversationId, stream);
  }
  const listener = { ...handlers };
  stream.listeners.add(listener);
  const current = stream;
  const owned = streams;
  return () => {
    if (!current.listeners.delete(listener) || current.listeners.size !== 0) return;
    queueMicrotask(() => {
      if (current.listeners.size !== 0 || owned.get(conversationId) !== current) return;
      owned.delete(conversationId);
      current.stop();
    });
  };
}

function isStructuredNonTextContent(content: unknown): boolean {
  let parsed: unknown = content;
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (!trimmed.startsWith('{')) return false;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return false;
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const kind = (parsed as { kind?: unknown }).kind;
  return kind === 'question' || kind === 'toolcall' || kind === 'modelCall';
}

function connectConversation(
  conversationId: string,
  qc: QueryClient,
  listeners: ReadonlySet<ConversationStreamHandlers>,
): () => void {
  const messagesKey = ['messages', conversationId, 'pages'];
  let businessRevision = 0;
  let disposed = false;
  const resync = () => {
    businessRevision++;
    liveTextStore.clear(conversationId);
    liveThinkingStore.clear(conversationId);
    activityStore.clear(conversationId);
    agentTodoStore.clear(conversationId);
  };
  const disconnect = subscribeConversation(conversationId, {
    onEvent: (ev, legacy, teamId) => {
      businessRevision++;
      switch (ev.type) {
        case 'text_delta':
          if (!legacy) liveTextStore.append(conversationId, ev.text as string);
          break;
        case 'thinking_delta':
          if (!legacy) liveThinkingStore.append(conversationId, ev.text as string);
          break;
        case 'activity': {
          if (legacy) break;
          const activity = (ev as ConversationActivityEvent).activity;
          if (activity.resetLive === true) {
            liveTextStore.clear(conversationId);
            liveThinkingStore.clear(conversationId);
          }
          activityStore.set(conversationId, activity);
          break;
        }
        case 'agent_todo': {
          if (legacy) break;
          const todo = (ev as ConversationAgentTodoEvent).todo;
          agentTodoStore.set(conversationId, todo);
          break;
        }
        case 'message': {
          const row = ev.message as TranscriptRow;
          const targetConversationId =
            conversationMessageEventSchema.shape.conversationId.safeParse(ev.conversationId).data ??
            conversationId;
          const delivered = conversationMessageEventSchema.shape.deliveredQueue.safeParse(
            ev.deliveredQueue,
          ).data;
          if (!legacy) {
            if (row.role === 'assistant') {
              const isTextBodyRow =
                toolCallOfContent(row.content) === null &&
                !isStructuredNonTextContent(row.content) &&
                !row.id.startsWith('attach-') &&
                !row.id.startsWith('worker-attach-') &&
                textOfContent(row.content).trim() !== '';
              if (isTextBodyRow) {
                liveTextStore.noteSettled(conversationId, row.id);
              }
              if (thinkingOfContent(row.content) !== null) {
                liveThinkingStore.noteSettled(conversationId, row.id);
              }
            }
          }
          void invalidateEventQueries(
            qc,
            {
              type: 'message',
              teamId,
              conversationId,
              targetId: targetConversationId,
              deliveredFromId: delivered?.conversationId,
              todoId: [...listeners].find((listener) => listener.todoId !== undefined)?.todoId,
            },
            legacy
              ? undefined
              : () => {
                  cacheMessage(qc, targetConversationId, row, delivered);
                  if (ev.runSettled === true) endThreadRun(qc, teamId, targetConversationId);
                },
          );
          const clientMessageId = conversationMessageEventSchema.shape.clientMessageId.safeParse(
            ev.clientMessageId,
          ).data;
          for (const { onMessage } of listeners) {
            if (clientMessageId === undefined) onMessage?.(row);
            else onMessage?.(row, clientMessageId);
          }
          break;
        }
        case 'step': {
          const step = (ev as ConversationStepEvent).step;
          if (
            !legacy &&
            (step.status === 'done' || step.status === 'failed' || step.status === 'stopped')
          ) {
            liveTextStore.clear(conversationId);
            liveThinkingStore.clear(conversationId);
            activityStore.clear(conversationId);
            agentTodoStore.clear(conversationId);
          }
          const ended =
            step.status === 'done' || step.status === 'failed' || step.status === 'stopped';
          void invalidateEventQueries(
            qc,
            {
              type: 'step',
              teamId,
              conversationId,
              status: step.status,
              todoId: [...listeners].find((listener) => listener.todoId !== undefined)?.todoId,
            },
            legacy || !ended ? undefined : () => endThreadRun(qc, teamId, conversationId),
          );
          for (const { onStep } of listeners) onStep?.(step);
          break;
        }
        default:
          break;
      }
    },
    onResync: resync,
    inFlight: () =>
      hasInFlightWork(qc) ||
      liveThinkingStore.get(conversationId) !== '' ||
      liveTextStore.get(conversationId) !== '',
    reconcile: async (refetch) => {
      const revision = businessRevision;
      const before = qc.getQueryState(messagesKey)?.dataUpdateCount;
      await refetch();
      const read = qc.getQueryState<InfiniteData<ConversationMessagesResponse>>(messagesKey);
      if (
        disposed ||
        !isChiefConversationId(conversationId) ||
        revision !== businessRevision ||
        read?.dataUpdateCount === before ||
        read?.isInvalidated !== false ||
        read.data?.pages[0]?.activeRun !== null
      )
        return;
      liveTextStore.clear(conversationId);
      liveThinkingStore.clear(conversationId);
      activityStore.clear(conversationId);
      agentTodoStore.clear(conversationId);
    },
  });
  return () => {
    disposed = true;
    disconnect();
  };
}
