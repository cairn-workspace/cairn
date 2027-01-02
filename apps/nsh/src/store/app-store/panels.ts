import { Share } from "nsh-extra";
import { isPhone } from "../../lib/phone";
import { t } from "../../i18n";
import { markTodoRead } from "./manual-unread";
import { showToast } from "../../lib/toast";
import { batch, computed, signal } from "nsh";
import { mkdir, readdir, readFile, rmdir, unlink, writeFile } from "fs/promises";
import { homedir } from "os";
import { run, spawn } from "process";
import { type DocumentHost, documentPage, isDocumentFile } from "../../lib/document-preview";
import { defaultAppOpenCommand, documentConvertCommand, quickLookCommand } from "../../lib/platform-guards";
import { stagePortalOwnsTab } from "../../lib/stage-portal";
import { markActiveShortcutTarget } from "../../lib/window-shortcuts";
import { collectOutputs, replyTexts } from "../../lib/outputs";
import { type Attachment, isMarkdownFile, isPageFile, isTextFile, opensInViewer, textPreviewHtml } from "../../lib/message-attachments";
import { type ComputerConnectSource, createComputerControlCoordinator, isLeaseRequiredError } from "../../lib/computer-control";
import { acquireComputerControl, fetchComputers, fetchAttachmentBytes, fetchAttachmentText, openComputerScreen, releaseComputerControl, renewComputerControl } from "../../api/cairn-client";
import type { CairnArtifact, CairnTodo, ComputerScreenResponse, HostConfig, OutputPreviewItem, RightPanelTab, RightTabId } from "../../api/types";
import { hostConfig, bootstrapData, activeView, activeTodos, allTodos, messages, rightOpen, rightExpanded, rightWidth, rightTabs, activeRightTabId, visitedRightTabIds, computerScreenSessions, artifacts, artifactStatus, memories, computers, computersFailed, computersLoading, recentlyClosed, errorText } from "./state";
import { reportedTaskOf } from "../../lib/reported-tasks";
import { startedIn } from "../../lib/started-tasks";
import { draftScopeForView } from "../../lib/composer-drafts";
import { loadMemories, loadArtifactsForActiveView } from "./settings";
import { askBtwForScope, openSideChat } from "./btw-and-recap";
import { oarRecords } from "./main-task";
import { disposeTaskThread, ensureTaskThreadLoaded } from "./task-threads";
import { isReportExpired } from "../../lib/request-error";

export function activeRightTabObj(): RightPanelTab | null {
  const list = rightTabs();
  const id = activeRightTabId();
  return list.find((t) => t.id === id) ?? list[0] ?? null;
}

export function openTaskTabIds(): string[] {
  return rightTabs().flatMap((t) => (t.kind === "task-thread" && t.todoId ? [t.todoId] : []));
}

export function shownTaskIds(): string[] {
  const view = activeView();
  return [...new Set([...(view.kind === "worker" ? [view.todoId] : []), ...openTaskTabIds()])];
}

export function releaseTaskThread(todoId: string): void {
  if (!shownTaskIds().includes(todoId)) disposeTaskThread(todoId);
}

export function activeTaskTodo(): CairnTodo | null {
  if (rightOpen()) {
    const tab = activeRightTabObj();
    if (tab?.kind === "task-thread" && tab.todoId) {
      return allTodos().find((t) => t.id === tab.todoId) ?? null;
    }
  }
  const v = activeView();
  if (v.kind === "worker") return allTodos().find((t) => t.id === v.todoId) ?? null;
  return null;
}

export const RIGHT_TAB_LABELS: Record<RightTabId, string> = {
  get tasks() { return t("storePanels.tab.tasks"); },
  get outputs() { return t("storePanels.tab.outputs"); },
  get browser() { return t("storePanels.tab.browser"); },
  get computers() { return t("storePanels.tab.computers"); },
  get terminal() { return t("storePanels.tab.terminal"); },
  get memory() { return t("storePanels.tab.memory"); },
  get "side-chat"() { return t("storePanels.tab.sideChat"); },
};

export function rightTabTitle(tab: RightPanelTab): string {
  if (tab.machineId) return tab.title;
  if (tab.kind === "new-tab") return t("storePanels.newTab");
  if (tab.kind === "terminal" && tab.number) return t("storePanels.terminalN", { n: tab.number });
  return (RIGHT_TAB_LABELS as Record<string, string | undefined>)[tab.kind] ?? tab.title;
}

let rightTabSeq = 1;

function nextRightTabId(prefix: string): string {
  rightTabSeq += 1;
  return `tab-${prefix}-${rightTabSeq}`;
}

function hydrateRightTabData(tab: RightTabId, opts?: { revisit?: boolean }) {
  if (tab === "memory" && memories().length === 0) {
    void loadMemories();
  }
  if (tab === "outputs" && (!opts?.revisit || artifactStatus() === "failed")) {
    void loadArtifactsForActiveView();
  }
  if ((tab === "computers" || tab === "browser") && (!opts?.revisit || computersFailed() || computers().length === 0)) {
    void loadComputers();
  }
}

export function markRightTabVisited(tabId: string) {
  if (!tabId || visitedRightTabIds().has(tabId)) return;
  visitedRightTabIds.update((prev) => {
    const next = new Set(prev);
    next.add(tabId);
    return next;
  });
}

function forgetRightTabVisited(tabId: string) {
  if (!visitedRightTabIds().has(tabId)) return;
  visitedRightTabIds.update((prev) => {
    const next = new Set(prev);
    next.delete(tabId);
    return next;
  });
}

export function pruneVisitedRightTabs() {
  const tabs = rightTabs();
  const ids = new Set(tabs.map((t) => t.id));
  const current = visitedRightTabIds();
  let changed = false;
  const next = new Set<string>();
  for (const id of current) {
    if (ids.has(id)) next.add(id);
    else changed = true;
  }
  const active = activeRightTabId();
  const activeMissing = active.length > 0 && !ids.has(active);
  const fallbackId = tabs.length === 0 ? "" : activeMissing ? (tabs[0]?.id ?? "") : active;
  batch(() => {
    if (tabs.length === 0) {
      if (current.size > 0) visitedRightTabIds.set(new Set());
      if (active !== "") activeRightTabId.set("");
      if (rightOpen()) rightOpen.set(false);
      if (rightExpanded()) rightExpanded.set(false);
      return;
    }
    if (activeMissing) activeRightTabId.set(fallbackId);
    if (changed) visitedRightTabIds.set(next);
    if (rightOpen() && fallbackId) markRightTabVisited(fallbackId);
  });
}

function syncRightTabShortcutTarget(tab: RightPanelTab | null | undefined) {
  if (!tab || !rightOpen()) {
    markActiveShortcutTarget("conversation");
    return;
  }
  if (tab.kind === "side-chat") {
    const scope = tab.sideChatScope ?? draftScopeForView(activeView());
    markActiveShortcutTarget(`side-chat:${scope}`);
  } else if (tab.kind === "task-thread" && tab.todoId) {
    markActiveShortcutTarget(`task-thread:${tab.todoId}`);
  } else if (rightExpanded() && stagePortalOwnsTab(tab.kind)) {
    markActiveShortcutTarget("stage-portal");
  } else {
    markActiveShortcutTarget("conversation");
  }
}

export function activateRightTab(tabId: string) {
  const hit = rightTabs().find((t) => t.id === tabId);
  if (!hit) return;
  if (rightOpen() && activeRightTabId() === tabId) {
    syncRightTabShortcutTarget(hit);
    return;
  }
  const alreadyVisited = visitedRightTabIds().has(tabId);
  batch(() => {
    rightOpen.set(true);
    activeRightTabId.set(tabId);
    markRightTabVisited(tabId);
  });
  syncRightTabShortcutTarget(hit);
  if (hit.kind === "task-thread") {
    if (hit.todoId) void ensureTaskThreadLoaded(hit.todoId);
    return;
  }
  if (hit.kind !== "output-preview" && hit.kind !== "app" && hit.kind !== "computer-live" && hit.kind !== "new-tab") {
    hydrateRightTabData(hit.kind, { revisit: alreadyVisited });
  }
}

export function openTaskTab(todo: Pick<CairnTodo, "id" | "title" | "projectId">, index?: number) {
  markTodoRead(todo.id);
  const tabs = rightTabs();
  const chooser = tabs.find((t) => t.id === activeRightTabId() && t.kind === "new-tab");
  const existing = tabs.find((t) => t.kind === "task-thread" && t.todoId === todo.id);
  if (existing) {
    const needsSwitch = !rightOpen() || activeRightTabId() !== existing.id || Boolean(chooser) || existing.title !== todo.title;
    if (needsSwitch) {
      batch(() => {
        if (chooser || existing.title !== todo.title) {
          rightTabs.set(
            tabs
              .filter((t) => !chooser || t.id !== chooser.id)
              .map((t) => (t.id === existing.id ? { ...t, title: todo.title, projectId: todo.projectId ?? t.projectId ?? null } : t)),
          );
          if (chooser) forgetRightTabVisited(chooser.id);
        }
        activeRightTabId.set(existing.id);
        markRightTabVisited(existing.id);
        rightOpen.set(true);
      });
    }
    syncRightTabShortcutTarget(existing);
    void ensureTaskThreadLoaded(todo.id);
    return;
  }
  const next: RightPanelTab = {
    id: nextRightTabId("task"),
    kind: "task-thread",
    title: todo.title,
    todoId: todo.id,
    projectId: todo.projectId ?? null,
  };
  batch(() => {
    if (chooser && index === undefined) {
      rightTabs.set(tabs.map((t) => (t.id === chooser.id ? next : t)));
      forgetRightTabVisited(chooser.id);
    } else {
      const at = index === undefined ? tabs.length : Math.max(0, Math.min(index, tabs.length));
      rightTabs.set([...tabs.slice(0, at), next, ...tabs.slice(at)]);
    }
    activeRightTabId.set(next.id);
    markRightTabVisited(next.id);
    rightOpen.set(true);
  });
  syncRightTabShortcutTarget(next);
  void ensureTaskThreadLoaded(todo.id);
}

export function closeTaskTabByTodoId(todoId: string, opts?: { recordClosed?: boolean }) {
  const hit = rightTabs().find((t) => t.kind === "task-thread" && t.todoId === todoId);
  if (hit) closeRightTab(hit.id, opts);
}

export async function openSideChatTab(opts?: { initialPrompt?: string; scope?: string }): Promise<boolean> {
  const scope = opts?.scope ?? draftScopeForView(activeView());
  const tabs = rightTabs();
  const chooser = tabs.find((t) => t.id === activeRightTabId() && t.kind === "new-tab");
  const existing = tabs.find((t) => t.kind === "side-chat");
  if (existing) {
    batch(() => {
      if (chooser || existing.sideChatScope !== scope) {
        rightTabs.set(
          tabs
            .filter((t) => !chooser || t.id !== chooser.id)
            .map((t) => (t.id === existing.id ? { ...t, sideChatScope: scope } : t)),
        );
        if (chooser) forgetRightTabVisited(chooser.id);
      }
      activeRightTabId.set(existing.id);
      markRightTabVisited(existing.id);
      rightOpen.set(true);
    });
    syncRightTabShortcutTarget({ ...existing, sideChatScope: scope });
  } else {
    const next: RightPanelTab = {
      id: nextRightTabId("side-chat"),
      kind: "side-chat",
      title: RIGHT_TAB_LABELS["side-chat"],
      sideChatScope: scope,
    };
    batch(() => {
      rightTabs.set(chooser ? tabs.map((t) => (t.id === chooser.id ? next : t)) : [...tabs, next]);
      if (chooser) forgetRightTabVisited(chooser.id);
      activeRightTabId.set(next.id);
      markRightTabVisited(next.id);
      rightOpen.set(true);
    });
    syncRightTabShortcutTarget(next);
  }
  openSideChat(scope);
  const prompt = opts?.initialPrompt?.trim() ?? "";
  if (prompt) {
    return askBtwForScope(scope, prompt);
  }
  return true;
}

export function addRightTab(tab: RightTabId, machine?: { id: string; name: string }) {
  const tabs = rightTabs();
  const chooser = tabs.find((t) => t.id === activeRightTabId() && t.kind === "new-tab");
  const existing = tabs.find((t) => t.kind === tab && t.machineId === machine?.id);
  if (existing && (tab !== "terminal" || machine)) {
    if (chooser) {
      batch(() => {
        rightTabs.set(tabs.filter((t) => t.id !== chooser.id));
        forgetRightTabVisited(chooser.id);
      });
    }
    activateRightTab(existing.id);
    return;
  }
  const locals = tabs.filter((t) => t.kind === "terminal" && !t.machineId).length;
  const title = machine ? machine.name : tab === "terminal" && locals > 0 ? t("storePanels.terminalN", { n: locals + 1 }) : RIGHT_TAB_LABELS[tab];
  const next: RightPanelTab = { id: nextRightTabId(tab), kind: tab, title, machineId: machine?.id, number: tab === "terminal" && !machine && locals > 0 ? locals + 1 : undefined };
  batch(() => {
    rightTabs.set(chooser ? tabs.map((t) => (t.id === chooser.id ? next : t)) : [...tabs, next]);
    if (chooser) forgetRightTabVisited(chooser.id);
    activeRightTabId.set(next.id);
    markRightTabVisited(next.id);
    rightOpen.set(true);
  });
  syncRightTabShortcutTarget(next);
  hydrateRightTabData(tab);
}

export function openNewTab() {
  insertRightTab({ id: nextRightTabId("new"), kind: "new-tab", title: t("storePanels.newTab") });
}

export function moveRightTab(id: string, beforeId: string | null) {
  const tabs = rightTabs();
  const moving = tabs.find((t) => t.id === id);
  if (!moving || id === beforeId) return;
  const rest = tabs.filter((t) => t.id !== id);
  const at = beforeId ? rest.findIndex((t) => t.id === beforeId) : rest.length;
  if (at < 0) return;
  rightTabs.set([...rest.slice(0, at), moving, ...rest.slice(at)]);
}

export function setRightTab(tab: RightTabId) {
  addRightTab(tab);
}

function insertRightTab(tab: RightPanelTab, index = rightTabs().length) {
  batch(() => {
    rightTabs.update((tabs) => [...tabs.slice(0, index), tab, ...tabs.slice(index)]);
    activeRightTabId.set(tab.id);
    markRightTabVisited(tab.id);
    rightOpen.set(true);
  });
  syncRightTabShortcutTarget(tab);
}

export function switchRightTab(direction: -1 | 1) {
  const tabs = rightTabs();
  const active = tabs.findIndex((t) => t.id === activeRightTabId());
  if (tabs.length) activateRightTab(tabs[(active + direction + tabs.length) % tabs.length].id);
}

export function selectRightTabNumber(number: number) {
  const tabs = rightTabs();
  const tab = tabs[number === 9 ? tabs.length - 1 : number - 1];
  if (tab) activateRightTab(tab.id);
}

export function restoreRightTab() {
  const last = recentlyClosed.pop();
  if (!last) return;
  if (last.kind === "task-thread") {
    if (last.todoId) {
      const todo = allTodos().find((t) => t.id === last.todoId);
      openTaskTab(todo ?? { id: last.todoId, title: last.title, projectId: last.projectId ?? null }, last.index);
    }
    return;
  }
  if (last.kind === "app") {
    if (last.todoId) openTaskApp(last.todoId, last.index);
    return;
  }
  if (last.kind === "output-preview" && last.artifact) {
    void openArtifact(last.artifact, last.index);
    return;
  }
  const kind =
    last.kind === "computer-live"
      ? "computers"
      : last.kind === "output-preview"
        ? "outputs"
        : last.kind;
  const title = kind === last.kind ? last.title : RIGHT_TAB_LABELS[kind as RightTabId];
  insertRightTab({ id: nextRightTabId(kind), kind, title, machineId: last.machineId, number: last.number }, last.index);
  hydrateRightTabData(kind);
}

export function closeRightTab(tabId: string, opts?: { recordClosed?: boolean }) {
  const list = rightTabs();
  const idx = list.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  const closing = list[idx];
  if (opts?.recordClosed !== false && closing.kind !== "new-tab") {
    recentlyClosed.push({
      index: idx,
      number: closing.number,
      kind: closing.kind,
      title: closing.title,
      machineId: closing.machineId,
      artifact: closing.outputItem?.artifact,
      todoId: closing.todoId,
      projectId: closing.projectId,
    });
  }
  if (recentlyClosed.length > 25) recentlyClosed.shift();
  const nextList = list.filter((t) => t.id !== tabId);
  let nextActive: RightPanelTab | null = null;
  batch(() => {
    if (nextList.length === 0) {
      visitedRightTabIds.set(new Set());
      rightTabs.set([]);
      activeRightTabId.set("");
      rightOpen.set(false);
    } else {
      forgetRightTabVisited(tabId);
      rightTabs.set(nextList);
      if (activeRightTabId() === tabId) {
        const neighbor = nextList[Math.min(idx, nextList.length - 1)];
        activeRightTabId.set(neighbor.id);
        markRightTabVisited(neighbor.id);
        nextActive = neighbor;
      } else {
        nextActive = activeRightTabObj();
      }
    }
    if (closing.kind === "task-thread" && closing.todoId) releaseTaskThread(closing.todoId);
  });
  syncRightTabShortcutTarget(nextActive);
}

export function toggleRightPanel() {
  if (!rightOpen() && !rightTabs().length) return addRightTab("tasks");
  batch(() => {
    const next = !rightOpen();
    rightOpen.set(next);
    if (next) {
      markRightTabVisited(activeRightTabObj()?.id ?? "");
    }
  });
  syncRightTabShortcutTarget(rightOpen() ? activeRightTabObj() : null);
}

export function toggleRightExpanded() {
  rightExpanded.update((x) => !x);
  syncRightTabShortcutTarget(rightOpen() ? activeRightTabObj() : null);
}

let beforeEnlarged: { requestId: string; open: boolean } | null = null;

/** Opens a page over the whole stage. */
export async function openPageLarge(file: StoredFile): Promise<boolean> {
  await openReplyFile(file);
  if (isPhone || !pageOpenInPanel(file.attachmentId)) return false;
  if (!rightExpanded()) toggleRightExpanded();
  return true;
}

export async function enlargeQuestionPage(requestId: string, file: StoredFile) {
  const open = rightOpen();
  if (await openPageLarge(file)) beforeEnlarged ??= { requestId, open };
}

/** Once the question is settled, the panels are as they were before its page was enlarged. */
export function leaveQuestionPage(requestId: string) {
  const before = beforeEnlarged;
  if (before?.requestId !== requestId) return;
  beforeEnlarged = null;
  if (!rightExpanded()) return;
  batch(() => {
    rightExpanded.set(false);
    rightOpen.set(before.open);
  });
  syncRightTabShortcutTarget(before.open ? activeRightTabObj() : null);
}

/** Whether this page is already in front of the owner in the right panel. */
export const pageOpenInPanel = (attachmentId: string) =>
  rightOpen() && activeRightTabObj()?.outputItem?.artifact.attachmentId === attachmentId;

/** Whether this task is in front of the owner in the right panel, where its question has its own card. */
export const taskOpenInPanel = (todoId: string) => {
  const tab = rightOpen() ? activeRightTabObj() : null;
  return tab?.kind === "task-thread" && tab.todoId === todoId;
};

const pageTexts = new Map<string, Promise<string>>();

/** The converter keeps an older page it finds in its folder, so nothing may be left there. */
async function clearFolder(path: string): Promise<void> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const inside = `${path}/${entry.name}`;
    if (!entry.isDirectory()) await unlink(inside);
    else await clearFolder(inside).then(() => rmdir(inside));
  }
}

const documentHost: DocumentHost = {
  convertCommand: documentConvertCommand,
  /** Read on use: a browser has no home folder. */
  get cacheDir() {
    return `${homedir()}/Library/Caches/dev.cairn.nsh/documents`;
  },
  emptyDir: async (path) => {
    await mkdir(path, { recursive: true });
    await clearFolder(path);
  },
  list: (path) => readdir(path),
  readBytes: (path) => readFile(path),
  readText: (path) => readFile(path, "utf8"),
  run: (command, args, timeoutMs) => run(command, args, { timeoutMs }),
};

async function documentHtml(host: HostConfig, attachmentId: string, fileName: string): Promise<string> {
  const path = await localCopyOf(host, { attachmentId, label: fileName, ext: fileName.split(".").at(-1) ?? "" });
  const html = await documentPage(path, attachmentId, documentHost);
  if (html === null) throw new Error("no page for this file");
  return html;
}

export function pageHtml(host: HostConfig, attachmentId: string, fileName: string): Promise<string> {
  const key = `${host.url}\n${attachmentId}`;
  const known = pageTexts.get(key);
  if (known) return known;
  const text = isDocumentFile(fileName) ? documentHtml(host, attachmentId, fileName) : fetchAttachmentText(host, attachmentId);
  pageTexts.set(key, text);
  text.catch(() => pageTexts.delete(key));
  return text;
}

const appsHere = (): CairnTodo[] => {
  const view = activeView();
  const withApp = activeTodos().filter((todo) => todo.app);
  if (withApp.length === 0) return [];
  if (view.kind === "worker") return withApp.filter((todo) => todo.id === view.todoId);
  const here = new Set([
    ...openTaskTabIds(),
    ...messages().flatMap((message) => reportedTaskOf(message.content)?.todoId ?? []),
    ...startedIn(messages()),
  ]);
  return withApp.filter((todo) => here.has(todo.id));
};

export const outputs = computed(() => collectOutputs(artifacts(), replyTexts(messages(), oarRecords()), appsHere()));

export async function openArtifact(artifact: CairnArtifact, index?: number) {
  const host = hostConfig();
  const view = activeView();
  if (!host) return;
  try {
    const html = await pageHtml(host, artifact.attachmentId, artifact.fileName);
    if (hostConfig() !== host || activeView() !== view) return;
    openOutputPreview({
      artifact,
      id: artifact.id,
      title: artifact.fileName,
      subtitle: artifactSubtitle(artifact),
      html,
    }, index);
  } catch (err) {
    if (isReportExpired(err)) showToast(t("storePanels.reportExpired"), { tone: "info" });
    else if (isDocumentFile(artifact.fileName)) await openDocumentOutside({ artifact });
    else showToast(t("storePanels.previewFailed"));
  }
}

type StoredFile = { attachmentId: string; label: string; ext: string };

const localFiles = new Map<string, Promise<string>>();

async function downloadAttachment(host: HostConfig, file: StoredFile): Promise<string> {
  const folder = `${homedir()}/Library/Caches/dev.cairn.nsh/files/${file.attachmentId.replace(/[^\w-]/g, "_")}`;
  const stem = file.label.replace(/\.[^.]*$/, "").replace(/[^\p{L}\p{N} ._-]/gu, "_").replace(/^\.+/, "").slice(0, 80) || "file";
  const path = `${folder}/${stem}.${file.ext}`;
  await mkdir(folder, { recursive: true });
  await writeFile(path, await fetchAttachmentBytes(host, file.attachmentId));
  return path;
}

export function localCopyOf(host: HostConfig, file: StoredFile): Promise<string> {
  const known = localFiles.get(file.attachmentId);
  if (known) return known;
  const copy = downloadAttachment(host, file);
  localFiles.set(file.attachmentId, copy);
  copy.catch(() => localFiles.delete(file.attachmentId));
  return copy;
}

function openOutside(path: string) {
  const open = defaultAppOpenCommand(path);
  if (open) spawn(open.command, open.args);
}

/** The document's own file: what its default app opens and what a copy is made from. */
export async function documentFile(item: Pick<OutputPreviewItem, "artifact" | "path">): Promise<string | null> {
  const host = hostConfig();
  const { attachmentId, fileName } = item.artifact;
  return item.path ?? (host ? localCopyOf(host, { attachmentId, label: fileName, ext: fileName.split(".").at(-1) ?? "" }) : null);
}

export async function openDocumentOutside(item: Pick<OutputPreviewItem, "artifact" | "path">) {
  try {
    const path = await documentFile(item);
    if (path !== null) openOutside(path);
  } catch {
    showToast(t("storePanels.openFileFailed"), { tone: "error" });
  }
}

export async function openInDefaultApp(item: Attachment) {
  const host = hostConfig();
  if (!host) return;
  const ext = item.kind === "file" ? item.ext : (item.mime.split("/")[1] ?? "png").replace("jpeg", "jpg").replace("svg+xml", "svg");
  try {
    const path = await localCopyOf(host, { attachmentId: item.attachmentId, label: item.label, ext });
    if (isPhone) await Share.show({ files: [path] });
    else {
      const openCmd = defaultAppOpenCommand(path);
      if (openCmd) spawn(openCmd.command, openCmd.args);
    }
  } catch {
    showToast(t("storePanels.openFileFailed"));
  }
}

export async function openReplyFile(file: { attachmentId: string; label: string; ext: string }) {
  const artifact = { id: file.attachmentId, attachmentId: file.attachmentId, fileName: file.label, seq: 0 };
  if (isPageFile(file.ext) || (isDocumentFile(file.ext) && !isPhone)) {
    await openArtifact(artifact);
    return;
  }
  const host = hostConfig();
  if (!host) return;
  try {
    if (isMarkdownFile(file.ext)) {
      const markdown = await fetchAttachmentText(host, file.attachmentId);
      if (hostConfig() !== host) return;
      openOutputPreview({ artifact, id: artifact.id, title: file.label, subtitle: file.label, html: "", markdown });
      return;
    }
    if (isTextFile(file.ext)) {
      const html = textPreviewHtml(await fetchAttachmentText(host, file.attachmentId));
      if (hostConfig() !== host) return;
      openOutputPreview({ artifact, id: artifact.id, title: file.label, subtitle: file.label, html });
      return;
    }
    const path = await localCopyOf(host, file);
    if (isPhone) await Share.show({ files: [path] });
    else {
      const previewCmd = quickLookCommand(path);
      if (previewCmd) spawn(previewCmd.command, previewCmd.args);
    }
  } catch {
    showToast(t("storePanels.openFileFailed"));
  }
}

export function replaceOutputPreview(tabId: string, item: OutputPreviewItem) {
  rightTabs.update((tabs) => tabs.map((tab) => (tab.id === tabId ? { ...tab, title: item.title, outputItem: item } : tab)));
}

export function artifactSubtitle(artifact: CairnArtifact): string {
  return artifact.seq > 0 ? t("storePanels.artifactVersion", { fileName: artifact.fileName, seq: artifact.seq }) : artifact.fileName;
}

export const mediaViewer = signal<{ items: readonly Attachment[]; index: number } | null>(null);

export async function openAttachment(item: Attachment, among: readonly Attachment[] = [item]) {
  if (item.kind === "file" && !opensInViewer(item)) return openReplyFile(item);
  const items = among.filter(opensInViewer);
  mediaViewer.set({ items, index: Math.max(0, items.findIndex((i) => i.attachmentId === item.attachmentId)) });
}

const OUTPUT_PREVIEW_PANEL_MIN_WIDTH = 480;

function openOutputPreview(item: OutputPreviewItem, index?: number) {
  const needsWidePreview = !isPhone && rightWidth() < OUTPUT_PREVIEW_PANEL_MIN_WIDTH;
  const existing = rightTabs().find((t) => t.kind === "output-preview" && t.outputItem?.id === item.id);
  if (existing) {
    batch(() => {
      if (
        existing.outputItem?.html !== item.html ||
        existing.outputItem?.markdown !== item.markdown ||
        existing.title !== item.title
      ) {
        replaceOutputPreview(existing.id, item);
      }
      if (needsWidePreview) rightWidth.set(OUTPUT_PREVIEW_PANEL_MIN_WIDTH);
      activeRightTabId.set(existing.id);
      markRightTabVisited(existing.id);
      rightOpen.set(true);
    });
    syncRightTabShortcutTarget(existing);
    return;
  }
  batch(() => {
    if (needsWidePreview) rightWidth.set(OUTPUT_PREVIEW_PANEL_MIN_WIDTH);
    insertRightTab({ id: nextRightTabId("out"), kind: "output-preview", title: item.title, outputItem: item }, index);
  });
}

export function openTaskApp(todoId: string, index?: number) {
  const existing = rightTabs().find((tab) => tab.kind === "app" && tab.todoId === todoId);
  if (existing) return activateRightTab(existing.id);
  const app = activeTodos().find((todo) => todo.id === todoId)?.app;
  if (app) insertRightTab({ id: nextRightTabId("app"), kind: "app", title: app.name, todoId }, index);
}

export function openDiagram(source: string, html: string) {
  const id = `diagram:${source}`;
  openOutputPreview({ artifact: { id, attachmentId: "", fileName: t("storePanels.chart"), seq: 0 }, id, title: t("storePanels.chart"), subtitle: t("storePanels.chart"), html });
}

export function openWorkspaceFilePreview(pathKey: string, title: string, subtitle: string, html: string) {
  const id = `file:${pathKey}`;
  openOutputPreview({ artifact: { id, attachmentId: "", fileName: title, seq: 0 }, id, title, subtitle, html });
}

export async function openWorkspaceDocument(path: string) {
  const id = `file:${path}`;
  const title = path.slice(path.lastIndexOf("/") + 1);
  const view = activeView();
  const html = await documentPage(path, id, documentHost).catch(() => null);
  if (activeView() !== view) return;
  if (html === null) openOutside(path);
  else openOutputPreview({ artifact: { id, attachmentId: "", fileName: title, seq: 0 }, id, title, subtitle: path, html, path });
}

export function openWidget(title: string, html: string) {
  const id = `widget:${title}`;
  const name = title || t("storePanels.chart");
  openOutputPreview({ artifact: { id, attachmentId: "", fileName: name, seq: 0 }, id, title: name, subtitle: name, html });
}

export async function loadComputers() {
  const host = hostConfig();
  if (!host) return;
  computersFailed.set(false);
  computersLoading.set(true);
  try {
    computers.set(await fetchComputers(host));
  } catch {
    computersFailed.set(true);
    computers.set([]);
  } finally {
    computersLoading.set(false);
  }
}

const CONTROL_RENEW_MS = 20_000;
const controlRenewals = new Map<string, ReturnType<typeof setInterval>>();
const controlCoordinator = createComputerControlCoordinator();

function clearStoredControlLease(computerId: string) {
  computerScreenSessions.update((prev) => {
    const existing = prev[computerId];
    if (!existing || existing.leaseId === null) return prev;
    return { ...prev, [computerId]: { ...existing, leaseId: null } };
  });
}

function stopRenewing(computerId: string) {
  clearInterval(controlRenewals.get(computerId));
  controlRenewals.delete(computerId);
}

function renewWhileControlling(host: HostConfig, teamId: string, computerId: string, leaseId: string) {
  stopRenewing(computerId);
  controlRenewals.set(
    computerId,
    setInterval(() => {
      void renewComputerControl(host, teamId, computerId, leaseId).catch(() => {
        if (computerScreenSessions()[computerId]?.leaseId !== leaseId) return;
        stopRenewing(computerId);
        clearStoredControlLease(computerId);
        void connectComputer(computerId, false, { source: "reconnect" }).catch((err) => showToast(t("storePanels.controlReclaimed", { message: errorText(err) })));
      });
    }, CONTROL_RENEW_MS),
  );
}

export async function connectComputer(
  computerId: string,
  control: boolean,
  opts?: { source?: ComputerConnectSource },
): Promise<void> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  const source: ComputerConnectSource = opts?.source ?? "user";
  if (controlCoordinator.shouldIgnore(computerId, source)) return;
  const generation = controlCoordinator.begin(computerId, source);
  const held = computerScreenSessions()[computerId]?.leaseId ?? null;
  let activeLeaseId: string | null = control ? held : null;
  const checkSuperseded = (): boolean => {
    if (controlCoordinator.isCurrent(computerId, generation)) return false;
    if (activeLeaseId && activeLeaseId !== held) {
      void releaseComputerControl(host, teamId, computerId, activeLeaseId).catch(() => {});
    }
    if (controlCoordinator.wasDisconnected(computerId, generation)) {
      throw new Error(t("storePanels.screenClosed"));
    }
    return true;
  };
  try {
    const plan = controlCoordinator.plan(held, control);
    if (!control) {
      stopRenewing(computerId);
      clearStoredControlLease(computerId);
    }
    if (plan.releaseBeforeConnect) {
      await releaseComputerControl(host, teamId, computerId, plan.releaseBeforeConnect).catch(() => {});
      if (checkSuperseded()) return;
    }
    if (control && plan.acquireNewLease) {
      activeLeaseId = (await acquireComputerControl(host, teamId, computerId)).leaseId;
      if (checkSuperseded()) return;
    }
    const desktop = computers().find((c) => c.id === computerId)?.kind === "desktop";
    const openBoth = (lease: string | null) =>
      Promise.all([
        openComputerScreen(host, teamId, computerId, control ? "control" : "view", lease ?? undefined),
        desktop && !control ? openComputerScreen(host, teamId, computerId, "acts").catch(() => null) : null,
      ]);
    let opened: Awaited<ReturnType<typeof openBoth>>;
    try {
      opened = await openBoth(activeLeaseId);
    } catch (err) {
      if (control && activeLeaseId !== null && isLeaseRequiredError(err)) {
        clearStoredControlLease(computerId);
        if (checkSuperseded()) return;
        activeLeaseId = (await acquireComputerControl(host, teamId, computerId)).leaseId;
        if (checkSuperseded()) return;
        opened = await openBoth(activeLeaseId);
      } else {
        throw err;
      }
    }
    if (checkSuperseded()) return;
    const [info, acts] = opened;
    const socket = ({ path, wsProtocols }: ComputerScreenResponse) => ({ wsUrl: new URL(path, host.url).href.replace(/^http/i, "ws"), wsProtocols });
    computerScreenSessions.update((prev) => ({ ...prev, [computerId]: { info, wsUrl: socket(info).wsUrl, leaseId: activeLeaseId, acts: acts && socket(acts) } }));
    if (activeLeaseId) renewWhileControlling(host, teamId, computerId, activeLeaseId);
  } catch (err) {
    if (activeLeaseId && activeLeaseId !== held) {
      void releaseComputerControl(host, teamId, computerId, activeLeaseId).catch(() => {});
    }
    if (control && controlCoordinator.isCurrent(computerId, generation)) {
      stopRenewing(computerId);
      clearStoredControlLease(computerId);
    }
    throw err;
  } finally {
    controlCoordinator.end(computerId, source);
  }
}

export function disconnectComputer(computerId: string) {
  controlCoordinator.markDisconnected(computerId);
  stopRenewing(computerId);
  const leaseId = computerScreenSessions()[computerId]?.leaseId;
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (leaseId && host && teamId) void releaseComputerControl(host, teamId, computerId, leaseId).catch(() => {});
  computerScreenSessions.update(({ [computerId]: _closed, ...rest }) => rest);
}

export function launchComputerScreen(computerId: string, title: string, control = false) {
  const open = rightTabs().find((t) => t.kind === "computer-live" && t.computerId === computerId);
  if (open) {
    activateRightTab(open.id);
    if (control) void connectComputer(computerId, true).catch((err) => showToast(t("storePanels.controlSwitchFailed", { message: errorText(err) })));
    return;
  }
  const id = nextRightTabId("comp");
  const next: RightPanelTab = { id, kind: "computer-live", title, computerId, initialControl: control };
  batch(() => {
    rightTabs.update((prev) => [...prev, next]);
    activeRightTabId.set(id);
    markRightTabVisited(id);
    rightOpen.set(true);
  });
  syncRightTabShortcutTarget(next);
}

