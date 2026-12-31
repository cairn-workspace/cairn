import { Clipboard, type KeyEvent, signal, untracked } from "nsh";
import { normalizePastedFileName } from "./attachment-naming";
import { currentPlatformOs } from "./platform/index";
import { handleTypeToFocus } from "./type-to-focus";

export interface WindowQuestionControls {
  busy: boolean;
  typing: boolean;
  canDismiss: boolean;
  canSubmit: boolean;
  optionCount: number;
  answer: () => void;
  dismiss: () => void;
  move: (by: number) => void;
  pick: (index: number) => void;
}

export interface WindowShortcutTarget {
  id: string;
  kind: "conversation" | "task-thread" | "side-chat";
  isOverlayOpen: () => boolean;
  hasTextSelection: () => boolean;
  clearTextSelection?: () => void;
  isComposerFocused: () => boolean;
  focusComposer: () => void;
  appendText: (text: string) => void;
  pasteFiles?: (paste: { files: readonly { name: string; mime: string; data: Uint8Array }[] }) => Promise<void> | void;
  activeQuestion: () => WindowQuestionControls | null;
}

export type WindowKeyOutcome =
  | "ignored"
  | "cleared-selection"
  | "focused-escape"
  | "focused-ime"
  | "focused-typed"
  | "pasted-to-composer"
  | "question-answered"
  | "question-dismissed"
  | "question-moved"
  | "question-picked"
  | "shortcut-handled";

export interface WindowKeyDeps {
  platformOs: string;
  overlayOpen: boolean;
  otherInputFocused?: boolean;
  hasTextSelection: boolean;
  clearTextSelection?: () => void;
  composerFocused: boolean;
  focusComposer: () => void;
  appendText: (text: string) => void;
  pasteToComposer: () => void;
  activeQuestion: WindowQuestionControls | null;
}

export interface ClipboardReader {
  readText?: () => Promise<string | null | undefined>;
  readImage?: () => Promise<{ url?: string; uri?: string; data?: Uint8Array; mime?: string } | string | null | undefined>;
}

const targets = new Map<string, WindowShortcutTarget>();
const lastInteractedId = signal<string | null>(null);
const targetsVersion = signal(0);
let targetsVersionBumpQueued = false;

function scheduleTargetsVersionBump(): void {
  if (targetsVersionBumpQueued) return;
  targetsVersionBumpQueued = true;
  queueMicrotask(() => {
    targetsVersionBumpQueued = false;
    targetsVersion.update((v) => v + 1);
  });
}

export function registerShortcutTarget(target: WindowShortcutTarget): () => void {
  targets.set(target.id, target);
  scheduleTargetsVersionBump();
  return () => {
    if (targets.get(target.id) === target) {
      targets.delete(target.id);
      scheduleTargetsVersionBump();
    }
    queueMicrotask(() => {
      if (!targets.has(target.id) && untracked(lastInteractedId) === target.id) {
        lastInteractedId.set(null);
      }
    });
  };
}

export function markActiveShortcutTarget(id: string): void {
  if (untracked(lastInteractedId) !== id) lastInteractedId.set(id);
}

export function resetShortcutTargets(): void {
  targets.clear();
  lastInteractedId.set(null);
  targetsVersion.update((v) => v + 1);
}

export function resolveActiveShortcutTarget(): WindowShortcutTarget | null {
  void targetsVersion();
  for (const target of targets.values()) {
    if (!target.isOverlayOpen() && target.isComposerFocused()) {
      return target;
    }
  }
  const recentId = lastInteractedId();
  if (recentId) {
    const recent = targets.get(recentId);
    if (recent && !recent.isOverlayOpen()) return recent;
  }
  for (const target of targets.values()) {
    if (target.kind === "task-thread" && !target.isOverlayOpen() && target.activeQuestion()) {
      return target;
    }
  }
  const main = targets.get("conversation");
  if (main && !main.isOverlayOpen()) return main;
  for (const target of targets.values()) {
    if (!target.isOverlayOpen()) return target;
  }
  return main ?? null;
}



const isPrimaryMod = (os: string, mods: KeyEvent["modifiers"]): boolean =>
  os === "macos" ? Boolean(mods.platform && !mods.control) : Boolean(mods.control && !mods.platform);

const PUNCTUATION_KEY_MAP: Record<string, string> = {
  ",": ",",
  "，": ",",
  comma: ",",
  ".": ".",
  "。": ".",
  period: ".",
  "/": "/",
  "？": "/",
  "／": "/",
  slash: "/",
  "\\": "\\",
  "、": "\\",
  "＼": "\\",
  backslash: "\\",
  "[": "[",
  "【": "[",
  "「": "[",
  bracketleft: "[",
  "]": "]",
  "】": "]",
  "」": "]",
  bracketright: "]",
};

const modShortcutFallbackScopes = new Set<Record<string, () => void>>();

export function normalizePrimaryModPunctuationKey(key: string): string | null {
  if (!key) return null;
  return PUNCTUATION_KEY_MAP[key] ?? PUNCTUATION_KEY_MAP[key.toLowerCase()] ?? null;
}

export function registerWindowModShortcutFallbacks(bindings: Record<string, () => void>): () => void {
  modShortcutFallbackScopes.add(bindings);
  return () => {
    modShortcutFallbackScopes.delete(bindings);
  };
}

export function dispatchPrimaryModShortcut(
  event: Pick<KeyEvent, "key" | "modifiers" | "defaultPrevented"> & { preventDefault?: () => void },
  platformOs: string,
  bindings: Record<string, () => void>,
): boolean {
  if (event.defaultPrevented) return false;
  const mods = event.modifiers;
  if (!isPrimaryMod(platformOs, mods) || mods.alt) return false;
  const normalized = normalizePrimaryModPunctuationKey(event.key);
  if (!normalized) return false;
  const combo = `${mods.shift ? "mod+shift+" : "mod+"}${normalized}`;
  const handler = bindings[combo];
  if (!handler) return false;
  event.preventDefault?.();
  handler();
  return true;
}

export function dispatchWindowKey(
  event: Pick<KeyEvent, "key" | "modifiers" | "isComposing" | "defaultPrevented">,
  deps: WindowKeyDeps,
): WindowKeyOutcome {
  if (event.defaultPrevented) return "ignored";
  if (deps.overlayOpen || deps.otherInputFocused) return "ignored";

  const mods = event.modifiers;
  const key = event.key;
  const lower = key.toLowerCase();

  if (event.isComposing || key === "Process") {
    if (deps.activeQuestion) return "ignored";
    return handleTypeToFocus(event, {
      overlayOpen: deps.overlayOpen,
      hasTextSelection: deps.hasTextSelection,
      composerFocused: deps.composerFocused,
      focusComposer: deps.focusComposer,
      appendText: deps.appendText,
    });
  }

  if ((mods.platform || mods.control) && !mods.alt && lower === "c") {
    return "ignored";
  }

  if (isPrimaryMod(deps.platformOs, mods) && !mods.alt && !mods.shift && lower === "v") {
    if (deps.composerFocused) return "ignored";
    deps.pasteToComposer();
    return "pasted-to-composer";
  }

  if (mods.platform || mods.control || mods.alt) return "ignored";

  if (key === "Escape") {
    if (deps.hasTextSelection) {
      deps.clearTextSelection?.();
      return "cleared-selection";
    }
    if (deps.activeQuestion) {
      if (!deps.activeQuestion.busy && deps.activeQuestion.canDismiss) {
        deps.activeQuestion.dismiss();
        return "question-dismissed";
      }
      return "ignored";
    }
    if (!deps.composerFocused) {
      deps.focusComposer();
      return "focused-escape";
    }
    return "ignored";
  }

  if (deps.activeQuestion) {
    if (key === "Enter") {
      if (mods.shift) return "ignored";
      if (deps.activeQuestion.busy || !deps.activeQuestion.canSubmit) return "ignored";
      deps.activeQuestion.answer();
      return "question-answered";
    }
    if (!deps.composerFocused && !deps.activeQuestion.typing) {
      if (key === "ArrowUp" || key === "ArrowDown") {
        deps.activeQuestion.move(key === "ArrowUp" ? -1 : 1);
        return "question-moved";
      }
      if (/^[1-9]$/.test(key)) {
        const idx = Number(key) - 1;
        if (idx < deps.activeQuestion.optionCount && !deps.activeQuestion.busy) {
          deps.activeQuestion.pick(idx);
          return "question-picked";
        }
        return "ignored";
      }
    }
  }

  return handleTypeToFocus(event, {
    overlayOpen: deps.overlayOpen,
    hasTextSelection: deps.hasTextSelection,
    composerFocused: deps.composerFocused,
    focusComposer: deps.focusComposer,
    appendText: deps.appendText,
  });
}

function decodeDataUri(uri: string): { mime: string; data: Uint8Array } | null {
  const match = uri.match(/^data:([^;,]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1]!;
  const bin = atob(match[2]!);
  const data = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) data[i] = bin.charCodeAt(i);
  return { mime, data };
}

export async function pasteClipboardToTarget(
  target: Pick<WindowShortcutTarget, "focusComposer" | "appendText" | "pasteFiles">,
  reader: ClipboardReader = Clipboard,
): Promise<"files" | "text" | "empty"> {
  target.focusComposer();
  if (typeof reader.readText === "function") {
    try {
      const text = await reader.readText();
      if (text) {
        target.appendText(text);
        return "text";
      }
    } catch {}
  }
  if (target.pasteFiles && typeof reader.readImage === "function") {
    try {
      const img = await reader.readImage();
      if (img) {
        let parsed: { mime: string; data: Uint8Array } | null = null;
        if (typeof img === "string") {
          parsed = decodeDataUri(img);
        } else if (img.data) {
          parsed = { mime: img.mime ?? "image/png", data: img.data };
        } else {
          const ref = img.url ?? img.uri;
          if (ref) {
            parsed = decodeDataUri(ref);
            if (!parsed && typeof fetch === "function") {
              const res = await fetch(ref);
              if (res.ok) {
                const buf = new Uint8Array(await res.arrayBuffer());
                const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || img.mime || "image/png";
                parsed = { mime, data: buf };
              }
            }
          }
        }
        if (parsed && parsed.data.byteLength > 0) {
          const ext = parsed.mime.split("/")[1] ?? "png";
          await target.pasteFiles({
            files: [{ name: normalizePastedFileName(`pasted.${ext}`, parsed.mime), mime: parsed.mime, data: parsed.data }],
          });
          return "files";
        }
      }
    } catch {}
  }
  return "empty";
}

let activePastePromise: Promise<"files" | "text" | "empty" | "ignored"> | null = null;
let lastPasteAt = 0;
const PASTE_DEDUPE_MS = 120;

export function resetPasteDedupeForTest(): void {
  activePastePromise = null;
  lastPasteAt = 0;
}

export async function pasteToActiveShortcutTarget(
  reader: ClipboardReader = Clipboard,
): Promise<"files" | "text" | "empty" | "ignored"> {
  const target = resolveActiveShortcutTarget();
  if (!target || target.isOverlayOpen() || target.isComposerFocused()) return "ignored";
  const now = Date.now();
  if (activePastePromise) return activePastePromise;
  if (now - lastPasteAt < PASTE_DEDUPE_MS) return "ignored";
  lastPasteAt = now;
  const run = pasteClipboardToTarget(target, reader).finally(() => {
    if (activePastePromise === run) activePastePromise = null;
  });
  activePastePromise = run;
  return run;
}

export function handleWindowKeyDown(event: KeyEvent): WindowKeyOutcome {
  for (const scope of modShortcutFallbackScopes) {
    if (dispatchPrimaryModShortcut(event, currentPlatformOs(), scope)) return "shortcut-handled";
  }
  const target = resolveActiveShortcutTarget();
  if (!target) return "ignored";
  return dispatchWindowKey(event, {
    platformOs: currentPlatformOs(),
    overlayOpen: target.isOverlayOpen(),
    hasTextSelection: target.hasTextSelection(),
    clearTextSelection: target.clearTextSelection,
    composerFocused: target.isComposerFocused(),
    focusComposer: target.focusComposer,
    appendText: target.appendText,
    pasteToComposer: () => void pasteToActiveShortcutTarget(),
    activeQuestion: target.activeQuestion(),
  });
}

export function isOptionVisuallyHighlighted(opts: {
  multiSelect: boolean;
  typing: boolean;
  composerFocused?: boolean;
  highlightedIndex: number;
  optionIndex: number;
}): boolean {
  if (!opts.multiSelect && (opts.typing || opts.composerFocused)) return false;
  return opts.highlightedIndex === opts.optionIndex;
}
