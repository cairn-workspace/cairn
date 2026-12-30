import { mkdir, writeFile } from "fs/promises";
import { homedir } from "os";
import { spawn } from "process";
import { batch, cleanup, computed, effect, signal, Text, untracked, View, type WebViewRef } from "nsh";
import { Button } from "nsh/base";
import { type MenuItem, pickSavePath } from "nsh/desktop";
import { Share } from "nsh-extra";
import type { DesignVersionRecord } from "../../../../../packages/shared/src/protocol/design";
import { fetchDesignVersions, restoreDesignVersion } from "../../api/cairn-client";
import type { OutputPreviewItem, RightPanelTab } from "../../api/types";
import { t } from "../../i18n";
import { animateLayout, PANEL_SLIDE_MS } from "../../lib/animate-layout";
import {
  buildPrintableHtml,
  computeMobilePreviewFrame,
  isHtmlPreviewTab,
  nextPreviewModeOnCompare,
  pickDefaultCompareVersion,
  type PreviewViewportMode,
  reconcileCompareVersionId,
  resolveExportHtmlFileName,
  resolvePreviewBarDensity,
  sortVersionsDesc,
} from "../../lib/output-preview-controls";
import { isPhone } from "../../lib/phone";
import { defaultAppOpenCommand } from "../../lib/platform-guards";
import type { PopupItems } from "../../lib/popup-menu";
import { stagePortalActive } from "../../lib/stage-portal";
import { showToast } from "../../lib/toast";
import {
  activeRightTabObj,
  annotating,
  artifactSubtitle,
  hostConfig,
  latestVersionBump,
  localCopyOf,
  noteTargetOf,
  pageHtml,
  readySurfaces,
  rememberNoteTarget,
  replaceOutputPreview,
  rightOpen,
  versionBumpKey,
} from "../../store/app-store";
import { type FallibleOutcome, useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import { MacButton, PopUpButton } from "../../ui/primitives";
import { FILL, PREVIEW_PHONE_SHADOW } from "../../ui/surface-tokens";
import { AnnotatedPage } from "./AnnotatedPage";
import { PageView } from "../conversation/LiveBlocks";
import { MarkdownPreviewPane } from "./MarkdownPreviewPane";

const previewPages = signal<Record<string, WebViewRef>>({});
const tabViewports = signal<Record<string, PreviewViewportMode>>({});
const tabVersions = signal<Record<string, readonly DesignVersionRecord[]>>({});
const tabVersionsLoading = signal<Record<string, boolean>>({});
const tabCompareId = signal<Record<string, string | null>>({});
const tabRestoring = signal<Record<string, boolean>>({});

const versionsGen = new Map<string, number>();
const switchGen = new Map<string, number>();

function bumpGen(map: Map<string, number>, key: string): number {
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
}

function safeCacheKey(raw: string): string {
  return raw.replace(/[^\w-]/g, "_").slice(0, 80) || "preview";
}

function recordKey<T>(prev: Record<string, T>, key: string): Record<string, T> {
  if (!(key in prev)) return prev;
  const next = { ...prev };
  delete next[key];
  return next;
}

function disposeTabState(tabId: string) {
  versionsGen.delete(tabId);
  switchGen.delete(tabId);
  batch(() => {
    previewPages.update((prev) => recordKey(prev, tabId));
    tabViewports.update((prev) => recordKey(prev, tabId));
    tabVersions.update((prev) => recordKey(prev, tabId));
    tabVersionsLoading.update((prev) => recordKey(prev, tabId));
    tabCompareId.update((prev) => recordKey(prev, tabId));
    tabRestoring.update((prev) => recordKey(prev, tabId));
  });
}

function registerPreviewPage(tabId: string, ref: WebViewRef) {
  previewPages.update((prev) => (prev[tabId] === ref ? prev : { ...prev, [tabId]: ref }));
}

export function tabViewportOf(tabId: string): PreviewViewportMode {
  return tabViewports()[tabId] ?? "desktop";
}

export function setTabViewport(tabId: string, mode: PreviewViewportMode) {
  if (tabViewportOf(tabId) !== mode) animateLayout("fold", 220);
  batch(() => {
    if (mode === "mobile" && tabCompareId()[tabId]) {
      tabCompareId.update((prev) => ({ ...prev, [tabId]: null }));
    }
    tabViewports.update((prev) => (prev[tabId] === mode ? prev : { ...prev, [tabId]: mode }));
  });
}

export function toggleTabViewport(tabId: string) {
  setTabViewport(tabId, tabViewportOf(tabId) === "mobile" ? "desktop" : "mobile");
}

export function activeHtmlPreviewTab(): (RightPanelTab & { outputItem: OutputPreviewItem }) | null {
  const active = rightOpen() ? activeRightTabObj() : null;
  return isHtmlPreviewTab(active) ? active : null;
}

export function reloadPreview(tabId: string) {
  previewPages()[tabId]?.reload();
}

async function writePreviewCacheFile(prefix: string, item: OutputPreviewItem, html: string): Promise<string> {
  const folder = `${homedir()}/Library/Caches/dev.cairn.nsh/previews`;
  const stem = resolveExportHtmlFileName(item.title).replace(/\.html?$/i, "").slice(0, 64) || "preview";
  const path = `${folder}/${prefix}${safeCacheKey(item.artifact.attachmentId)}-${stem}.html`;
  await mkdir(folder, { recursive: true });
  await writeFile(path, html);
  return path;
}

async function openLocalHtmlFile(path: string) {
  if (isPhone) {
    await Share.show({ files: [path] });
    return;
  }
  const cmd = defaultAppOpenCommand(path);
  if (cmd) spawn(cmd.command, cmd.args);
}

export async function openPreviewInBrowser(item: OutputPreviewItem) {
  try {
    const host = hostConfig();
    if (host && item.artifact.attachmentId && !item.artifact.attachmentId.startsWith("diagram:") && !item.artifact.attachmentId.startsWith("widget:")) {
      try {
        const path = await localCopyOf(host, {
          attachmentId: item.artifact.attachmentId,
          label: resolveExportHtmlFileName(item.title),
          ext: "html",
        });
        await openLocalHtmlFile(path);
        return;
      } catch {
        // Fall through to write the already-loaded HTML locally.
      }
    }
    const path = await writePreviewCacheFile("", item, item.html);
    await openLocalHtmlFile(path);
  } catch {
    showToast(t("storePanels.openFileFailed"), { tone: "error" });
  }
}

export async function exportPreviewHtml(item: OutputPreviewItem) {
  const fileName = resolveExportHtmlFileName(item.title);
  try {
    if (isPhone) {
      const path = await writePreviewCacheFile("export-", item, item.html);
      await Share.show({ files: [path] });
      return;
    }
    const target = await pickSavePath({
      fileName,
      title: t("outputPreview.exportTitle"),
      filters: [{ name: "HTML", extensions: ["html", "htm"] }],
    });
    if (!target) return;
    await writeFile(target, item.html);
    showToast(t("outputPreview.exported", { name: fileName }), { tone: "ok" });
  } catch {
    showToast(t("outputPreview.exportFailed"), { tone: "error" });
  }
}

export async function printPreviewHtml(item: OutputPreviewItem) {
  try {
    const path = await writePreviewCacheFile("print-", item, buildPrintableHtml(item.html));
    await openLocalHtmlFile(path);
  } catch {
    showToast(t("outputPreview.printFailed"), { tone: "error" });
  }
}

function versionLabel(version: DesignVersionRecord, latestSeq: number): string {
  if (version.seq === latestSeq) return t("outputPreview.versionItemLatest", { seq: version.seq });
  if (version.source === "restore" && version.restoredFromSeq !== null) {
    return t("outputPreview.versionItemRestored", { seq: version.seq, from: version.restoredFromSeq });
  }
  if (version.source === "user") return t("outputPreview.versionItemUser", { seq: version.seq });
  return t("outputPreview.versionItemAgent", { seq: version.seq });
}

function activeVersionOf(tab: RightPanelTab, versions: readonly DesignVersionRecord[]): DesignVersionRecord | null {
  const attachmentId = tab.outputItem?.artifact.attachmentId;
  if (!attachmentId) return versions[0] ?? null;
  return versions.find((v) => v.attachmentId === attachmentId) ?? versions[0] ?? null;
}

async function loadTabVersions(tabId: string, scopeKey: string, fileName: string) {
  const host = hostConfig();
  if (!host) return;
  const gen = bumpGen(versionsGen, tabId);
  tabVersionsLoading.update((prev) => ({ ...prev, [tabId]: true }));
  try {
    const list = sortVersionsDesc(await fetchDesignVersions(host, scopeKey, fileName));
    if (versionsGen.get(tabId) !== gen || hostConfig() !== host) return;
    const hadMulti = (tabVersions()[tabId]?.length ?? 0) > 1;
    if (!hadMulti && list.length > 1) animateLayout("fold", PANEL_SLIDE_MS);
    batch(() => {
      tabVersions.update((prev) => ({ ...prev, [tabId]: list }));
      tabVersionsLoading.update((prev) => ({ ...prev, [tabId]: false }));
      const latest = list[0]?.seq ?? 0;
      const current = activeRightTabObj()?.id === tabId ? activeRightTabObj() : null;
      const currentAttachmentId = current?.outputItem?.artifact.attachmentId;
      if (currentAttachmentId && latest > 0) {
        const currentVer = list.find((v) => v.attachmentId === currentAttachmentId);
        rememberNoteTarget(currentAttachmentId, {
          scopeKey,
          fileName,
          seq: currentVer?.seq ?? current?.outputItem?.artifact.seq ?? latest,
          latest,
        });
      }
      const existingCompare = tabCompareId()[tabId] ?? null;
      if (existingCompare !== null) {
        const activeVer = current ? activeVersionOf(current, list) : null;
        tabCompareId.update((prev) => ({
          ...prev,
          [tabId]: reconcileCompareVersionId(list, activeVer?.id ?? null, existingCompare),
        }));
      }
    });
  } catch {
    if (versionsGen.get(tabId) !== gen) return;
    tabVersionsLoading.update((prev) => ({ ...prev, [tabId]: false }));
  }
}

async function switchTabVersion(
  tab: RightPanelTab,
  version: DesignVersionRecord,
  scopeKey: string,
  latestSeq: number,
): Promise<FallibleOutcome> {
  const host = hostConfig();
  if (!host || !tab.outputItem) return { ok: true };
  if (tab.outputItem.artifact.attachmentId === version.attachmentId) return { ok: true };
  const gen = bumpGen(switchGen, tab.id);
  try {
    const html = await pageHtml(host, version.attachmentId);
    if (switchGen.get(tab.id) !== gen || hostConfig() !== host) return { ok: true };
    const before = tab.outputItem.artifact.attachmentId;
    const artifact = {
      id: version.id,
      fileName: version.fileName,
      attachmentId: version.attachmentId,
      seq: version.seq,
      createdAt: version.createdAt,
    };
    animateLayout("fold", PANEL_SLIDE_MS);
    batch(() => {
      rememberNoteTarget(version.attachmentId, {
        scopeKey,
        fileName: version.fileName,
        seq: version.seq,
        latest: Math.max(latestSeq, version.seq),
      });
      if (annotating() === before) annotating.set(version.attachmentId);
      replaceOutputPreview(tab.id, {
        artifact,
        id: version.id,
        title: version.fileName,
        subtitle: artifactSubtitle(artifact),
        html,
      });
      const compareNow = tabCompareId()[tab.id] ?? null;
      if (compareNow !== null) {
        const list = tabVersions()[tab.id] ?? [];
        tabCompareId.update((prev) => ({
          ...prev,
          [tab.id]: reconcileCompareVersionId(list, version.id, compareNow),
        }));
      }
    });
    return { ok: true };
  } catch {
    if (switchGen.get(tab.id) !== gen) return { ok: true };
    showToast(t("outputPreview.switchFailed"), { tone: "error" });
    return { ok: false, error: t("outputPreview.switchFailed") };
  }
}

function toggleTabCompare(tab: RightPanelTab) {
  const versions = tabVersions()[tab.id] ?? [];
  const current = tabCompareId()[tab.id] ?? null;
  if (current !== null) {
    animateLayout("fold", 220);
    tabCompareId.update((prev) => ({ ...prev, [tab.id]: null }));
    return;
  }
  const active = activeVersionOf(tab, versions);
  const picked = pickDefaultCompareVersion(versions, active?.id ?? null);
  if (!picked) return;
  animateLayout("fold", 220);
  batch(() => {
    tabViewports.update((prev) => ({
      ...prev,
      [tab.id]: nextPreviewModeOnCompare(true, prev[tab.id] ?? "desktop"),
    }));
    tabCompareId.update((prev) => ({ ...prev, [tab.id]: picked.id }));
  });
}

async function restoreTabVersion(
  tab: RightPanelTab,
  version: DesignVersionRecord,
  scopeKey: string,
): Promise<FallibleOutcome> {
  const host = hostConfig();
  if (!host || !tab.outputItem || tabRestoring()[tab.id]) return { ok: true };
  tabRestoring.update((prev) => ({ ...prev, [tab.id]: true }));
  try {
    const restored = await restoreDesignVersion(host, scopeKey, version.fileName, version.id);
    if (hostConfig() !== host) return { ok: true };
    const html = await pageHtml(host, restored.attachmentId);
    if (hostConfig() !== host) return { ok: true };
    const existing = tabVersions()[tab.id] ?? [];
    const nextList = sortVersionsDesc([restored, ...existing.filter((v) => v.id !== restored.id)]);
    const before = tab.outputItem.artifact.attachmentId;
    const artifact = {
      id: restored.id,
      fileName: restored.fileName,
      attachmentId: restored.attachmentId,
      seq: restored.seq,
      createdAt: restored.createdAt,
    };
    animateLayout("fold", PANEL_SLIDE_MS);
    batch(() => {
      tabVersions.update((prev) => ({ ...prev, [tab.id]: nextList }));
      rememberNoteTarget(restored.attachmentId, {
        scopeKey,
        fileName: restored.fileName,
        seq: restored.seq,
        latest: restored.seq,
      });
      if (annotating() === before) annotating.set(restored.attachmentId);
      replaceOutputPreview(tab.id, {
        artifact,
        id: restored.id,
        title: restored.fileName,
        subtitle: artifactSubtitle(artifact),
        html,
      });
      const compareNow = tabCompareId()[tab.id] ?? null;
      if (compareNow !== null) {
        tabCompareId.update((prev) => ({
          ...prev,
          [tab.id]: reconcileCompareVersionId(nextList, restored.id, compareNow),
        }));
      }
    });
    showToast(t("outputPreview.restored", { seq: version.seq, nextSeq: restored.seq }), { tone: "ok" });
    return { ok: true };
  } catch {
    showToast(t("outputPreview.restoreFailed"), { tone: "error" });
    return { ok: false, error: t("outputPreview.restoreFailed") };
  } finally {
    tabRestoring.update((prev) => ({ ...prev, [tab.id]: false }));
  }
}

export function outputPreviewMenu(tab: RightPanelTab): PopupItems {
  const item = tab.outputItem;
  if (!item) return [];
  const viewport = tabViewportOf(tab.id);
  const versions = tabVersions()[tab.id] ?? [];
  const latest = versions[0] ?? null;
  const active = activeVersionOf(tab, versions);
  const target = noteTargetOf(item.artifact.attachmentId);
  const isOlder = Boolean(active && latest && active.seq < latest.seq);
  const compareId = tabCompareId()[tab.id] ?? null;
  const canAnnotate = Boolean(target && readySurfaces().includes(item.artifact.attachmentId));
  const versionSubmenu: MenuItem[] = versions.map((version) => ({
    label: versionLabel(version, latest?.seq ?? version.seq),
    checked: version.attachmentId === item.artifact.attachmentId,
    onSelect: () => {
      if (target) void switchTabVersion(tab, version, target.scopeKey, latest?.seq ?? version.seq);
    },
  }));
  return [
    { label: t("outputPreview.reload"), symbol: "arrow.clockwise", onSelect: () => reloadPreview(tab.id) },
    { label: t("outputPreview.openInBrowser"), symbol: "safari", onSelect: () => void openPreviewInBrowser(item) },
    { label: t("outputPreview.exportHtml"), symbol: "square.and.arrow.down", onSelect: () => void exportPreviewHtml(item) },
    { label: t("outputPreview.printPdf"), symbol: "printer", onSelect: () => void printPreviewHtml(item) },
    { type: "separator" },
    {
      label: t("outputPreview.viewportDesktop"),
      symbol: "desktopcomputer",
      checked: viewport === "desktop",
      onSelect: () => setTabViewport(tab.id, "desktop"),
    },
    {
      label: t("outputPreview.viewportMobile"),
      symbol: "iphone",
      checked: viewport === "mobile",
      onSelect: () => setTabViewport(tab.id, "mobile"),
    },
    ...(versions.length > 0 && target
      ? [
          { type: "separator" as const },
          { label: t("outputPreview.versionHistory"), symbol: "clock.arrow.circlepath", submenu: versionSubmenu },
          {
            label: compareId !== null ? t("outputPreview.exitCompare") : t("outputPreview.comparePrevious"),
            symbol: "rectangle.split.2x1",
            checked: compareId !== null,
            disabled: versions.length < 2,
            onSelect: () => toggleTabCompare(tab),
          },
          ...(isOlder && active
            ? [
                {
                  label: t("outputPreview.restoreVersion"),
                  symbol: "arrow.uturn.backward",
                  disabled: Boolean(tabRestoring()[tab.id]),
                  onSelect: () => void restoreTabVersion(tab, active, target.scopeKey),
                },
              ]
            : []),
        ]
      : []),
    ...(target
      ? [
          { type: "separator" as const },
          {
            label: annotating() === item.artifact.attachmentId ? t("annotate.stop") : t("annotate.start"),
            symbol: "bubble.left",
            checked: annotating() === item.artifact.attachmentId,
            disabled: !canAnnotate,
            onSelect: () =>
              annotating.set(annotating() === item.artifact.attachmentId ? null : item.artifact.attachmentId),
          },
        ]
      : []),
  ];
}

export function OutputPreviewTab(props: { tab: RightPanelTab; active?: boolean }) {
  const loaded = signal(false);
  const containerWidth = signal(0);
  const stageSize = signal({ width: 800, height: 680 });
  const compareHtml = signal<string | null>(null);
  const compareLoading = signal(false);
  const versionAction = useFallibleAction({
    resetOn: () => props.tab.outputItem?.artifact.attachmentId ?? props.tab.id,
  });
  let compareReqSeq = 0;

  const density = () => resolvePreviewBarDensity(containerWidth() || stageSize().width);

  const item = () => props.tab.outputItem;
  const attachmentId = () => item()?.artifact.attachmentId ?? "";
  const target = () => (attachmentId() ? noteTargetOf(attachmentId()) : null);
  const versions = () => tabVersions()[props.tab.id] ?? [];
  const latestVersion = () => versions()[0] ?? null;
  const activeVersion = () => activeVersionOf(props.tab, versions());
  const viewingSeq = () => activeVersion()?.seq ?? target()?.seq ?? item()?.artifact.seq ?? 0;
  const latestSeq = () => Math.max(latestVersion()?.seq ?? 0, target()?.latest ?? 0, viewingSeq());
  const isOlder = () => versions().length > 1 && viewingSeq() > 0 && viewingSeq() < latestSeq();
  const viewport = () => tabViewportOf(props.tab.id);
  const isMobile = () => viewport() === "mobile";
  const compareId = () => tabCompareId()[props.tab.id] ?? null;
  const compareVersion = () => versions().find((v) => v.id === compareId()) ?? null;
  const comparing = () => Boolean(compareVersion());
  const hasNewer = () => {
    const found = target();
    if (!found) return false;
    const bumped = latestVersionBump()[versionBumpKey(found.scopeKey, found.fileName)] ?? 0;
    return bumped > (latestVersion()?.seq ?? 0);
  };
  const showBar = () => versions().length > 1 || isMobile() || comparing() || hasNewer();
  const mobileBottomInset = () => (stagePortalActive() ? 124 : 0);
  const phoneFrame = computed(() =>
    computeMobilePreviewFrame(stageSize().width, stageSize().height, { bottomInset: mobileBottomInset() }),
  );

  const versionDocKey = computed(() => {
    const found = target();
    const host = hostConfig();
    return found && host ? `${host.url}\0${found.scopeKey}\0${found.fileName}` : null;
  });
  let lastLoadedDoc: string | null = null;
  let lastLoadedBump = -1;

  effect(() => {
    const doc = versionDocKey();
    if (!doc) return;
    const found = untracked(target);
    if (!found) return;
    const bumped = latestVersionBump()[versionBumpKey(found.scopeKey, found.fileName)] ?? 0;
    const alreadyLoadedLatest = untracked(() => tabVersions()[props.tab.id]?.[0]?.seq ?? 0);
    if (doc === lastLoadedDoc && (bumped <= lastLoadedBump || bumped <= alreadyLoadedLatest)) return;
    lastLoadedDoc = doc;
    lastLoadedBump = Math.max(bumped, alreadyLoadedLatest);
    untracked(() => void loadTabVersions(props.tab.id, found.scopeKey, found.fileName));
  });

  effect(() => {
    const version = compareVersion();
    const host = hostConfig();
    if (!version || !host) {
      compareReqSeq += 1;
      compareHtml.set(null);
      compareLoading.set(false);
      return;
    }
    const mine = ++compareReqSeq;
    compareLoading.set(true);
    pageHtml(host, version.attachmentId)
      .then((html) => {
        if (compareReqSeq !== mine) return;
        compareHtml.set(html);
        compareLoading.set(false);
      })
      .catch(() => {
        if (compareReqSeq !== mine) return;
        compareHtml.set(null);
        compareLoading.set(false);
      });
  });

  cleanup(() => disposeTabState(props.tab.id));

  const versionButtonValue = () => {
    const seq = viewingSeq();
    const latest = latestSeq();
    if (density() === "wide") {
      if (seq === latest) return t("outputPreview.versionLatest", { seq });
      return t("outputPreview.versionOf", { seq, latest });
    }
    return seq === latest ? `v${seq}` : `v${seq}/${latest}`;
  };

  return (
    <If when={item()}>
      {(art) => (
        <If
          when={art().markdown !== undefined}
          else={
            <View
              testID="outputs-webview-container"
              onLayout={(e) => {
                const next = Math.round(e.bounds.size.width);
                if (next > 0 && Math.abs(next - containerWidth()) >= 1) containerWidth.set(next);
              }}
              class="flex-1 bg-background"
            >
              <If when={showBar()}>
                <View
                  testID="output-preview-bar"
                  class="h-10 shrink-0 flex-row items-center justify-between gap-2 border-b-[0.5px] border-border bg-panel px-2.5"
                >
                  <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <If when={versions().length > 1 && target()}>
                      <PopUpButton
                        testID="preview-version-picker"
                        look="plain"
                        accessibilityLabel={t("outputPreview.versionPickerLabel")}
                        value={versionButtonValue()}
                        icon={<Icon name="clock" size={15} tone="muted" />}
                        items={() => {
                          const found = target();
                          const latest = latestSeq();
                          return versions().map((version) => ({
                            label: versionLabel(version, latest),
                            checked: version.attachmentId === art().artifact.attachmentId,
                            onSelect: () => {
                              if (found) void versionAction.run(() => switchTabVersion(props.tab, version, found.scopeKey, latest));
                            },
                          }));
                        }}
                      />
                    </If>
                    <If when={versions().length > 1}>
                      <Button
                        testID="preview-compare-toggle"
                        accessibilityLabel={comparing() ? t("outputPreview.exitCompare") : t("outputPreview.comparePrevious")}
                        onPress={() => toggleTabCompare(props.tab)}
                        style={{ borderCurve: "continuous" }}
                        class={`h-7 shrink-0 flex-row items-center gap-1.5 rounded-[8px] ${density() === "tight" ? "px-2" : "px-2.5"} ${comparing() ? FILL.selected : FILL.idle}`}
                      >
                        <Icon name="layers" size={15} tone={comparing() ? "fg" : "muted"} />
                        <If when={density() !== "tight"}>
                          <Text class={`text-[12px] font-medium ${comparing() ? "text-foreground" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>
                            {density() === "wide"
                              ? comparing()
                                ? t("outputPreview.exitCompare")
                                : t("outputPreview.compareShort")
                              : comparing()
                                ? t("outputPreview.exitCompareCompact")
                                : t("outputPreview.compareCompact")}
                          </Text>
                        </If>
                      </Button>
                    </If>
                    <If when={isOlder() && latestVersion() && target()}>
                      <Button
                        testID="preview-back-latest"
                        onPress={() => void versionAction.run(() => switchTabVersion(props.tab, latestVersion()!, target()!.scopeKey, latestSeq()))}
                        style={{ borderCurve: "continuous" }}
                        class={`h-7 shrink-0 flex-row items-center rounded-[8px] px-2.5 ${FILL.idle}`}
                      >
                        <Text class="text-[12px] font-medium text-muted-foreground" style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}>
                          {density() === "wide"
                            ? t("outputPreview.backToLatest", { seq: latestSeq() })
                            : t("outputPreview.backToLatestShort", { seq: latestSeq() })}
                        </Text>
                      </Button>
                      <MacButton
                        testID="preview-restore-version"
                        variant="primary"
                        busy={Boolean(tabRestoring()[props.tab.id])}
                        label={
                          tabRestoring()[props.tab.id]
                            ? t("outputPreview.restoring")
                            : density() === "wide"
                              ? t("outputPreview.restoreVersion")
                              : t("outputPreview.restoreShort")
                        }
                        labelClass="text-[12px] font-medium"
                        onPress={() => {
                          const current = activeVersion();
                          const found = target();
                          if (current && found) void versionAction.run(() => restoreTabVersion(props.tab, current, found.scopeKey));
                        }}
                      />
                    </If>
                    <If when={!isOlder() && hasNewer() && target()}>
                      <Button
                        testID="preview-jump-newer"
                        onPress={() => void loadTabVersions(props.tab.id, target()!.scopeKey, target()!.fileName)}
                        class="h-6 shrink-0 flex-row items-center rounded-full bg-primary px-2.5 hover:bg-primary/90 active:bg-primary/75"
                      >
                        <Text class="text-[11px] font-semibold text-primary-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                          {t("outputPreview.newerAvailable", { seq: latestSeq() })}
                        </Text>
                      </Button>
                    </If>
                  </View>

                  <If when={density() !== "tight"}>
                    <View class="shrink-0 flex-row items-center gap-0.5 rounded-full bg-foreground/[0.06] p-0.5">
                      <Button
                        testID="preview-viewport-desktop"
                        accessibilityLabel={t("outputPreview.viewportDesktop")}
                        onPress={() => setTabViewport(props.tab.id, "desktop")}
                        class={`h-6 flex-row items-center gap-1 rounded-full ${density() === "wide" ? "px-2" : "px-1.5"} ${!isMobile() ? FILL.selected : FILL.idle}`}
                      >
                        <Icon name="monitor" size={12} tone={!isMobile() ? "fg" : "muted"} />
                        <If when={density() === "wide"}>
                          <Text class={`text-[12px] font-medium ${!isMobile() ? "text-foreground" : "text-muted-foreground"}`}>
                            {t("outputPreview.desktopShort")}
                          </Text>
                        </If>
                      </Button>
                      <Button
                        testID="preview-viewport-mobile"
                        accessibilityLabel={t("outputPreview.viewportMobile")}
                        onPress={() => setTabViewport(props.tab.id, "mobile")}
                        class={`h-6 flex-row items-center gap-1 rounded-full ${density() === "wide" ? "px-2" : "px-1.5"} ${isMobile() ? FILL.selected : FILL.idle}`}
                      >
                        <Icon name="smartphone" size={12} tone={isMobile() ? "fg" : "muted"} />
                        <If when={density() === "wide"}>
                          <Text class={`text-[12px] font-medium ${isMobile() ? "text-foreground" : "text-muted-foreground"}`} style={{ fontVariant: ["tabular-nums"] }}>
                            {isMobile() ? `${t("outputPreview.mobileShort")} · ${phoneFrame().screenW}px` : t("outputPreview.mobileShort")}
                          </Text>
                        </If>
                      </Button>
                    </View>
                  </If>
                </View>
              </If>

              <If when={Boolean(versionAction.error())}>
                <InlineError
                  compact
                  testID="preview-action-error"
                  message={versionAction.error() ?? ""}
                  onDismiss={() => versionAction.clearError()}
                  class="mx-3 mt-1.5 shrink-0"
                />
              </If>

              <View class="min-h-0 flex-1 flex-row">
                <If when={comparing() ? compareVersion() : null}>
                  {(leftVersion) => (
                    <View testID="preview-compare-left" class="min-w-0 flex-1 border-r-[0.5px] border-border bg-background">
                      <View class="h-8 shrink-0 flex-row items-center justify-between border-b-[0.5px] border-border bg-foreground/[0.03] px-2.5">
                        <PopUpButton
                          testID="preview-compare-left-picker"
                          look="plain"
                          accessibilityLabel={t("outputPreview.comparePickerLabel")}
                          value={`v${leftVersion().seq}`}
                          items={() =>
                            versions()
                              .filter((v) => v.attachmentId !== art().artifact.attachmentId)
                              .map((candidate) => ({
                                label: versionLabel(candidate, latestSeq()),
                                checked: candidate.id === leftVersion().id,
                                onSelect: () => tabCompareId.update((prev) => ({ ...prev, [props.tab.id]: candidate.id })),
                              }))
                          }
                        />
                        <Text class="text-[11px] font-medium text-muted-foreground">
                          {t("outputPreview.compareLeftLabel")}
                        </Text>
                      </View>
                      <View class="min-h-0 flex-1">
                        <If when={compareHtml() !== null}>
                          <PageView testID="sandbox-compare-webview" html={compareHtml() ?? ""} zoomable />
                        </If>
                        <If when={compareLoading() || compareHtml() === null}>
                          <View class="absolute inset-0 items-center justify-center bg-panel">
                            <Spinner size={16} />
                          </View>
                        </If>
                      </View>
                    </View>
                  )}
                </If>

                <View testID={comparing() ? "preview-compare-right" : undefined} class="min-w-0 flex-1 bg-background">
                  <If when={comparing()}>
                    <View class="h-8 shrink-0 flex-row items-center justify-between border-b-[0.5px] border-border bg-foreground/[0.03] px-2.5">
                      <View class="h-[30px] flex-row items-center px-2.5">
                        <Text class="text-[12px] font-medium text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                          {`v${viewingSeq()}`}
                        </Text>
                      </View>
                      <Text class="text-[11px] font-medium text-muted-foreground">
                        {t("outputPreview.compareRightLabel")}
                      </Text>
                    </View>
                  </If>

                  <View
                    testID={isMobile() ? "output-preview-mobile-stage" : "output-preview-desktop-stage"}
                    onLayout={(e) => {
                      const width = Math.round(e.bounds.size.width);
                      const height = Math.round(e.bounds.size.height);
                      if (width <= 0 || height <= 0) return;
                      const prev = untracked(stageSize);
                      if (Math.abs(prev.width - width) >= 1 || Math.abs(prev.height - height) >= 1) {
                        stageSize.set({ width, height });
                      }
                    }}
                    class={isMobile() ? "min-h-0 flex-1 items-center bg-foreground/[0.04]" : "min-h-0 flex-1"}
                    style={
                      isMobile()
                        ? { justifyContent: stagePortalActive() ? "flex-start" : "center", paddingTop: 14, paddingBottom: mobileBottomInset() + 14, paddingHorizontal: 14 }
                        : undefined
                    }
                  >
                    <View
                      testID={isMobile() ? "output-preview-mobile-frame" : undefined}
                      class={isMobile() ? "border-[0.5px] border-foreground/[0.14] bg-card" : "flex-1"}
                      style={
                        isMobile()
                          ? {
                              width: phoneFrame().outerW,
                              height: phoneFrame().outerH,
                              borderRadius: 28,
                              borderCurve: "continuous",
                              paddingHorizontal: phoneFrame().bezel,
                              paddingTop: 16,
                              paddingBottom: 12,
                              boxShadow: PREVIEW_PHONE_SHADOW,
                            }
                          : undefined
                      }
                    >
                      <If when={isMobile()}>
                        <View class="mb-2 h-2 items-center justify-center">
                          <View class="h-1 w-14 rounded-full bg-foreground/[0.16]" />
                        </View>
                      </If>
                      <View
                        class="min-h-0 flex-1 bg-background"
                        style={isMobile() ? { borderRadius: 18, borderCurve: "continuous", overflow: "hidden" } : undefined}
                      >
                        <AnnotatedPage
                          testID="sandbox-webview"
                          attachmentId={art().artifact.attachmentId}
                          html={art().html}
                          active={props.active}
                          onPage={(ref) => registerPreviewPage(props.tab.id, ref)}
                          onLoad={() => loaded.set(true)}
                        />
                        <If when={!loaded()}>
                          <View class="items-center justify-center bg-panel" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}>
                            <Spinner size={18} />
                          </View>
                        </If>
                      </View>
                      <If when={isMobile()}>
                        <View class="mt-2 items-center">
                          <View class="h-1 w-24 rounded-full bg-foreground/[0.2]" />
                        </View>
                      </If>
                    </View>
                  </View>
                </View>
              </View>
            </View>
          }
        >
          <MarkdownPreviewPane title={art().title} markdown={art().markdown ?? ""} />
        </If>
      )}
    </If>
  );
}
