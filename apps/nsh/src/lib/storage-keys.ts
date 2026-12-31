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
  LANGUAGE: "cairn.language",
  ACTIVE_VIEW: "cairn.active-view.v1",
  ACTIVE_VIEW_PREFIX: "cairn.active-view.v2.",
  OPEN_TASK: "cairn.open-task.v1",
  SETTINGS_SECTION: "cairn.settings-section.v1",
  CLOSE_BEHAVIOR: "cairn.close-behavior.v1",
  CACHE_BOOTSTRAP: "cairn.cache.bootstrap",
  CACHE_BOOTSTRAP_PREFIX: "cairn.cache.bootstrap.v2.",
  CACHE_MESSAGES: "cairn.cache.messages",
  CACHE_MESSAGES_INDEX_PREFIX: "cairn.cache.messages.index.v2.",
  CACHE_MESSAGE_ITEM_PREFIX: "cairn.cache.message.v2.",
  CACHE_TODO_DETAILS_INDEX_PREFIX: "cairn.cache.todo-details.index.v2.",
  CACHE_TODO_DETAIL_ITEM_PREFIX: "cairn.cache.todo-detail.v2.",
  ARTIFACT_NOTE_DRAFTS_PREFIX: "cairn.artifact-notes.drafts.v1.",
  OFFLINE_OUTBOX: "cairn.offline-outbox.v1",
  ERROR_AUTO_REPORT_STATE: "cairn.error-auto-report-state.v1",
  MUTATION_OUTBOX: "cairn.mutation-outbox.v1",
  WIDGET_HEIGHTS: "cairn.widget-heights",
  VOICE_PREFS: "cairn.voice.prefs.v1",
  VOICE_LEARNED_VOCAB: "cairn.voice.learned-vocab.v1",
  VOICE_MOCK_TRANSCRIPT: "cairn.voice.mockTranscript",
  DRAFT_PREFIX: "cairn.draft.v1.",
  MANUAL_UNREAD_TODOS: "cairn.sidebar.manual-unread.v1",
  COLLAPSED_QUESTIONS: "cairn.questions.collapsed.v1",
  PHONE_MAKE_HERO_DISMISSED: "cairn.phoneMake.heroDismissed",
} as const;

export type StorageKey = (typeof STORAGE_KEYS)[keyof typeof STORAGE_KEYS];

export function draftStorageKey(scope: string): string {
  return STORAGE_KEYS.DRAFT_PREFIX + scope;
}
