import { z } from 'zod';
import {
  DESKTOP_RELEASE_MANIFEST,
  DESKTOP_RELEASES_BASE,
  RUNNER_ARTIFACTS_TAG,
  RUNNER_RELEASE_MANIFEST,
} from './desktop-release-constants.js';

export * from './desktop-release-constants.js';
export * from './desktop-shell-release.js';

export const DESKTOP_SHELL_USER_AGENT = 'CairnDesktop/mac';
export const WINDOWS_DESKTOP_SHELL_USER_AGENT = 'CairnDesktop/windows';
export const DESKTOP_BRIDGE_VERSION = 1;
export const MIN_SUPPORTED_BRIDGE_VERSION = 1;

export interface DesktopShellCapabilities {
  updateInstall: boolean;
  remoteServerUpdate: boolean;
  antigravitySignIn: boolean;
  hostSwitch: boolean;
  localProviders: boolean;
  devinSignIn: boolean;
  localRunner: boolean;
  ownComputer: boolean;
}

export interface DesktopShellDescriptor {
  shellVersion: string;
  bridgeVersion: number;
  capabilities: DesktopShellCapabilities;
}

export function createDesktopShellDescriptor({
  shellVersion,
  localMode,
  isMac,
}: {
  shellVersion: string;
  localMode: boolean;
  isMac: boolean;
}): DesktopShellDescriptor {
  return {
    shellVersion,
    bridgeVersion: DESKTOP_BRIDGE_VERSION,
    capabilities: {
      updateInstall: localMode,
      remoteServerUpdate: false,
      antigravitySignIn: true,
      hostSwitch: true,
      localProviders: true,
      devinSignIn: localMode,
      localRunner: true,
      ownComputer: isMac,
    },
  };
}

export function resolveUpdateFeedBase(
  env: NodeJS.ProcessEnv = typeof process !== 'undefined' ? process.env : {},
): {
  releasesBase: string;
  desktopManifestUrl: string;
  runnerManifestUrl: string;
  desktopRunnerManifestUrl: string;
} {
  const raw = env.CAIRN_UPDATE_FEED_URL?.trim();
  const base =
    raw !== undefined && raw !== '' && /^https?:\/\//i.test(raw)
      ? raw.replace(/\/+$/, '')
      : DESKTOP_RELEASES_BASE;
  return {
    releasesBase: base,
    desktopManifestUrl: `${base}/latest/download/${DESKTOP_RELEASE_MANIFEST}`,
    runnerManifestUrl: `${base}/download/${RUNNER_ARTIFACTS_TAG}/${RUNNER_RELEASE_MANIFEST}`,
    desktopRunnerManifestUrl: `${base}/latest/download/${RUNNER_RELEASE_MANIFEST}`,
  };
}

// Commands a desktop app's menu bar or tray sends to the page (apps/web/src/keymap/bindings.ts runs each one).
const DESKTOP_MENU_COMMANDS = [
  'settings',
  'new-task',
  'search',
  'back',
  'forward',
  'change-host',
] as const;

export type DesktopMenuCommand = (typeof DESKTOP_MENU_COMMANDS)[number];

export type DesktopRunnerState = 'starting' | 'on' | 'served' | 'off' | 'failed';

export const KEEP_AWAKE_MODES = ['screen-on', 'system', 'lid-closed'] as const;
export type KeepAwakeMode = (typeof KEEP_AWAKE_MODES)[number];

export function isKeepAwakeMode(value: unknown): value is KeepAwakeMode {
  return typeof value === 'string' && (KEEP_AWAKE_MODES as readonly string[]).includes(value);
}

export function keepAwakeModeFromPersisted(raw: string): KeepAwakeMode {
  const value = raw.trim();
  if (value === 'on') return 'screen-on';
  return isKeepAwakeMode(value) ? value : 'system';
}

export const KEEP_AWAKE_ITEM_IDS = {
  'screen-on': 'keep-awake-screen-on',
  system: 'keep-awake-system',
  'lid-closed': 'keep-awake-lid-closed',
} as const satisfies Record<KeepAwakeMode, string>;

export function keepAwakeModeForItemId(id: string): KeepAwakeMode | null {
  for (const mode of KEEP_AWAKE_MODES) if (KEEP_AWAKE_ITEM_IDS[mode] === id) return mode;
  return null;
}

export interface DesktopTrayState {
  runner: DesktopRunnerState;
  keepAwake: KeepAwakeMode;
  lidClosedAvailable: boolean;
  accent: string | null;
}

export type DesktopTrayOpen =
  | { kind: 'path'; path: string }
  | { kind: 'command'; command: DesktopMenuCommand };

export function isAppPath(path: unknown): path is string {
  return typeof path === 'string' && /^\/app(?:[/?]|$)/.test(path);
}

const desktopTrayOpenSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('path'),
    path: z.string().refine(isAppPath, 'not an app path'),
  }),
  z.strictObject({ kind: z.literal('command'), command: z.enum(DESKTOP_MENU_COMMANDS) }),
]);

export const NATIVE_TRAY_MAX_TEXT = 500;
export const NATIVE_TRAY_MAX_ID = 200;
export const NATIVE_TRAY_MAX_ITEMS = 200;

const trayText = z.string().max(NATIVE_TRAY_MAX_TEXT);
const trayId = z.string().min(1).max(NATIVE_TRAY_MAX_ID);

export const NATIVE_TRAY_GLYPHS = [
  'todo',
  'queued',
  'ring',
  'working',
  'progress',
  'attention',
  'quarter',
  'half',
  'three-quarter',
  'done',
  'failed',
  'closed',
] as const;

export type NativeTrayGlyph = (typeof NATIVE_TRAY_GLYPHS)[number];

const trayChoiceSchema = z.strictObject({
  kind: z.literal('choice'),
  id: z.enum(['keep-awake-screen-on', 'keep-awake-system', 'keep-awake-lid-closed']),
  title: trayText,
  on: z.boolean(),
  enabled: z.boolean(),
  tip: trayText.optional(),
});

export const keepAwakeDisclosureSchema = z.strictObject({
  kind: z.literal('disclosure'),
  id: z.literal('keep-awake'),
  title: trayText,
  detail: trayText,
  enabled: z.boolean(),
  help: trayText.optional(),
  children: z.tuple([
    trayChoiceSchema.extend({ id: z.literal('keep-awake-screen-on') }),
    trayChoiceSchema.extend({ id: z.literal('keep-awake-system') }),
    trayChoiceSchema.extend({ id: z.literal('keep-awake-lid-closed') }),
  ]),
});

export function createKeepAwakeDisclosure(input: {
  title: string;
  help: string;
  titles: Record<KeepAwakeMode, string>;
  unavailable: string;
  mode: KeepAwakeMode;
  enabled: boolean;
  lidClosedAvailable: boolean;
}): z.infer<typeof keepAwakeDisclosureSchema> {
  const mode = input.mode === 'lid-closed' && !input.lidClosedAvailable ? 'system' : input.mode;
  const choice = <M extends KeepAwakeMode>(key: M) => ({
    kind: 'choice' as const,
    id: KEEP_AWAKE_ITEM_IDS[key],
    title: input.titles[key],
    on: input.enabled && mode === key,
    enabled: input.enabled && (key !== 'lid-closed' || input.lidClosedAvailable),
    ...(key === 'lid-closed' && !input.lidClosedAvailable ? { tip: input.unavailable } : {}),
  });
  return {
    kind: 'disclosure',
    id: 'keep-awake',
    title: input.title,
    detail: input.titles[mode],
    enabled: input.enabled,
    help: input.help,
    children: [choice('screen-on'), choice('system'), choice('lid-closed')],
  };
}

export const nativeTrayItemSchema = z.discriminatedUnion('kind', [
  keepAwakeDisclosureSchema,
  z.strictObject({
    kind: z.literal('row'),
    id: trayId,
    title: trayText,
    status: trayText.optional(),
    tip: trayText.optional(),
    glyph: z.enum(NATIVE_TRAY_GLYPHS).optional(),
    image: z.enum(['brand', 'usage', 'user']).optional(),
    warn: z.boolean().optional(),
    open: desktopTrayOpenSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('header'),
    id: trayId,
    title: trayText,
    reading: z
      .strictObject({
        parts: z
          .array(z.strictObject({ text: trayText, strained: z.boolean() }))
          .min(1)
          .max(6),
        faint: z.boolean(),
        spoken: trayText,
        tip: trayText,
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('switch'),
    id: z.enum(['runner']),
    title: trayText,
    detail: trayText.optional(),
    warn: z.boolean().optional(),
    on: z.boolean(),
    enabled: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('choice'),
    id: z.enum(['keep-awake-screen-on', 'keep-awake-system', 'keep-awake-lid-closed']),
    title: trayText,
    on: z.boolean(),
    enabled: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('command'),
    id: z.enum(['settings', 'quit']),
    title: trayText,
    key: z.string().max(1),
  }),
  z.strictObject({ kind: z.literal('separator'), id: trayId }),
]);

export const nativeTrayMenuSchema = z.strictObject({
  label: trayText,
  items: z.array(nativeTrayItemSchema).max(NATIVE_TRAY_MAX_ITEMS),
});

export type NativeTrayItem = z.infer<typeof nativeTrayItemSchema>;
export type NativeTrayMenu = z.infer<typeof nativeTrayMenuSchema>;

export type NativeTrayMenuParseResult =
  | { ok: true; menu: NativeTrayMenu; dropped: string[] }
  | { ok: false; issues: string[] };

const nativeTrayMenuEnvelopeSchema = z.strictObject({
  label: trayText,
  items: z.array(z.unknown()),
});

function describeRawTrayItem(raw: unknown, index: number): string {
  if (typeof raw !== 'object' || raw === null) return `items[${index}]`;
  const record = raw as { kind?: unknown; id?: unknown };
  const kind = typeof record.kind === 'string' ? record.kind : '?';
  const id = typeof record.id === 'string' ? record.id : '?';
  return `items[${index}] (${kind}/${id})`;
}

function summarizeTrayIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): string {
  return issues
    .slice(0, 3)
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ` : '';
      return `${path}${issue.message}`;
    })
    .join(', ');
}

export function parseNativeTrayMenu(input: unknown): NativeTrayMenuParseResult {
  const exact = nativeTrayMenuSchema.safeParse(input);
  if (exact.success) return { ok: true, menu: exact.data, dropped: [] };
  const envelope = nativeTrayMenuEnvelopeSchema.safeParse(input);
  if (!envelope.success) {
    return {
      ok: false,
      issues: [summarizeTrayIssues(envelope.error.issues) || 'invalid menu envelope'],
    };
  }
  const valid: NativeTrayItem[] = [];
  const dropped: string[] = [];
  const rawItems = envelope.data.items;
  const limit = Math.min(rawItems.length, NATIVE_TRAY_MAX_ITEMS);
  for (let index = 0; index < limit; index += 1) {
    const parsed = nativeTrayItemSchema.safeParse(rawItems[index]);
    if (parsed.success) {
      valid.push(parsed.data);
    } else {
      dropped.push(
        `${describeRawTrayItem(rawItems[index], index)}: ${summarizeTrayIssues(parsed.error.issues)}`,
      );
    }
  }
  if (rawItems.length > NATIVE_TRAY_MAX_ITEMS) {
    dropped.push(
      `items: truncated ${rawItems.length - NATIVE_TRAY_MAX_ITEMS} items over limit ${NATIVE_TRAY_MAX_ITEMS}`,
    );
  }
  if (rawItems.length > 0 && valid.length === 0) {
    return { ok: false, issues: dropped };
  }
  return { ok: true, menu: { label: envelope.data.label, items: valid }, dropped };
}

export interface DesktopNotifyDialog {
  title: string;
  detail: string;
}

export interface DesktopNotifyPayload {
  title: string;
  body: string;
  href: string;
  tag: string;
  deliveryId?: string;
  dialog?: DesktopNotifyDialog;
}

export interface DesktopPresenceState {
  clientId?: string;
  mainWindowOpen: boolean;
  windowFocused: boolean;
  screenLocked: boolean;
  systemIdleSec: number;
  canNotify?: boolean;
}

export function isDesktopDismissTag(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 100;
}

function isDesktopNotifyDialog(value: unknown): value is DesktopNotifyDialog {
  if (typeof value !== 'object' || value === null) return false;
  const dialog = value as Partial<Record<keyof DesktopNotifyDialog, unknown>>;
  return (
    typeof dialog.title === 'string' &&
    dialog.title !== '' &&
    dialog.title.length <= 200 &&
    typeof dialog.detail === 'string' &&
    dialog.detail !== '' &&
    dialog.detail.length <= 500
  );
}

export function isDesktopNotifyPayload(value: unknown): value is DesktopNotifyPayload {
  if (typeof value !== 'object' || value === null) return false;
  const payload = value as Partial<Record<keyof DesktopNotifyPayload, unknown>>;
  return (
    typeof payload.title === 'string' &&
    payload.title !== '' &&
    payload.title.length <= 200 &&
    typeof payload.body === 'string' &&
    payload.body.length <= 500 &&
    isAppPath(payload.href) &&
    typeof payload.tag === 'string' &&
    payload.tag.length <= 100 &&
    (payload.deliveryId === undefined ||
      (typeof payload.deliveryId === 'string' &&
        payload.deliveryId.length > 0 &&
        payload.deliveryId.length <= 128)) &&
    (payload.dialog === undefined || isDesktopNotifyDialog(payload.dialog))
  );
}

export interface DesktopActivity {
  turnInFlight: boolean;
  dialogOpen: boolean;
  activeAgentTurns?: number;
  liveLocalPtys?: number;
  unsentDraftCount?: number;
}

function isOptionalNonNegativeInt(value: unknown): boolean {
  return (
    value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0)
  );
}

export function isDesktopActivity(value: unknown): value is DesktopActivity {
  if (typeof value !== 'object' || value === null) return false;
  const activity = value as Partial<Record<keyof DesktopActivity, unknown>>;
  return (
    typeof activity.turnInFlight === 'boolean' &&
    typeof activity.dialogOpen === 'boolean' &&
    isOptionalNonNegativeInt(activity.activeAgentTurns) &&
    isOptionalNonNegativeInt(activity.liveLocalPtys) &&
    isOptionalNonNegativeInt(activity.unsentDraftCount)
  );
}

export interface DesktopRollbackNotice {
  failedVersion: string;
  restoredVersion: string;
  logPath: string;
}

export interface DesktopNotificationOptions {
  title: string;
  body: string;
  silent: boolean;
}

export function desktopNotificationOptions(
  payload: DesktopNotifyPayload,
): DesktopNotificationOptions {
  return { title: payload.title, body: payload.body, silent: false };
}

export type DesktopUpdateBlocker = 'development' | 'not-in-applications' | 'read-only';

export type DesktopUpdateInstallResult = { ok: true } | { ok: false; reason: string };

export type DesktopUpdateState =
  | { status: 'unsupported'; blocker: DesktopUpdateBlocker }
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'current'; version: string }
  | { status: 'available'; version: string }
  | { status: 'downloading'; version: string; percent: number }
  | { status: 'ready'; version: string }
  | { status: 'installing'; version: string }
  | { status: 'restarting'; version: string }
  | { status: 'offline' }
  | { status: 'error'; message: string };
