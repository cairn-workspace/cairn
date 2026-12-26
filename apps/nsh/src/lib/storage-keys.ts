export const STORAGE_KEYS = {
  HOST: "cairn.host.v1",
  HOSTS: "cairn.hosts.v1",
  ONBOARDING_DONE: "cairn.nsh.onboarding.done",
  LEGACY_ONBOARDED: "cairn.onboarded.v1",
  APPEARANCE: "cairn.appearance",
  APP_VERSION: "cairn.app-version",
  COLOR_SCHEME: "cairn.color-scheme",
  NOTIFICATIONS: "cairn.notifications.v1",
  UPDATED_META: "cairn.updated-meta.v1",
  ZOOM: "cairn.zoom",
  ACTIVE_VIEW: "cairn.active-view.v1",
  OPEN_TASK: "cairn.open-task.v1",
  SETTINGS_SECTION: "cairn.settings-section.v1",
  CACHE_BOOTSTRAP: "cairn.cache.bootstrap",
  CACHE_MESSAGES: "cairn.cache.messages",
  OFFLINE_OUTBOX: "cairn.offline-outbox.v1",
  MUTATION_OUTBOX: "cairn.mutation-outbox.v1",
  WIDGET_HEIGHTS: "cairn.widget-heights",
  VOICE_PREFS: "cairn.voice.prefs.v1",
  VOICE_LEARNED_VOCAB: "cairn.voice.learned-vocab.v1",
  DRAFT_PREFIX: "cairn.draft.v1.",
  SIDEBAR_LIST_OPTIONS: "cairn.sidebar.list-options.v1",
  MANUAL_UNREAD_TODOS: "cairn.sidebar.manual-unread.v1",
} as const;

export type StorageKey = (typeof STORAGE_KEYS)[keyof typeof STORAGE_KEYS];

export function draftStorageKey(scope: string): string {
  return `${STORAGE_KEYS.DRAFT_PREFIX}${scope}`;
}
