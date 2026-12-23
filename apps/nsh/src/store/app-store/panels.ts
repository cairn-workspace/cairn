import { animateLayout } from "../../lib/animate-layout";
import { showToast } from "../../lib/toast";
import { batch, computed, signal } from "nsh";
import { mkdir, writeFile } from "fs/promises";
import { homedir } from "os";
import { spawn } from "process";
import { collectOutputs, type OutputType, replyTexts } from "../../lib/outputs";
import { type Attachment, isPageFile, isTextFile, opensInViewer, textPreviewHtml } from "../../lib/message-attachments";
import { acquireComputerControl, fetchComputers, fetchAttachmentBytes, fetchAttachmentText, openComputerScreen, releaseComputerControl } from "../../api/cairn-client";
import type { CairnArtifact, CairnTodo, HostConfig, OutputPreviewItem, RightPanelTab, RightTabId } from "../../api/types";
import { hostConfig, bootstrapData, activeView, activeTodos, messages, oarRecords, rightOpen, rightExpanded, rightTabs, activeRightTabId, computerScreenSessions, artifacts, memories, computers, computersFailed, computersLoading, activeComputerScreenUrl, recentlyClosed, openingScreenId, errorText } from "./state";
import { loadMemories, loadArtifactsForActiveView } from "./settings";
import { disposeTaskThread, ensureTaskThreadLoaded } from "./task-threads";

export function activeRightTabObj(): RightPanelTab | null {
  const list = rightTabs();
  const id = activeRightTabId();
  return list.find((t) => t.id === id) ?? list[0] ?? null;
}

export function openTaskTabIds(): string[] {
  return rightTabs().flatMap((t) => (t.kind === "task-thread" && t.todoId ? [t.todoId] : []));
}

export function activeTaskTodo(): CairnTodo | null {
  if (rightOpen()) {
    const tab = activeRightTabObj();
    if (tab?.kind === "task-thread" && tab.todoId) {
      return activeTodos().find((t) => t.id === tab.todoId) ?? null;
    }
  }
  const v = activeView();
  if (v.kind === "worker") return activeTodos().find((t) => t.id === v.todoId) ?? null;
  return null;
}

export const RIGHT_TAB_LABELS: Record<RightTabId, string> = {
  tasks: "任务",
  outputs: "成果",
  computers: "电脑",
  terminal: "终端",
  memory: "记忆",
};

let rightTabSeq = 1;

function nextRightTabId(prefix: string): string {
  rightTabSeq += 1;
  return `tab-${prefix}-${rightTabSeq}`;
}

function hydrateRightTabData(tab: RightTabId) {
  if (tab === "memory" && memories().length === 0) {
    void loadMemories();
  }
  if (tab === "outputs") {
    void loadArtifactsForActiveView();
  }
  if (tab === "computers") {
    void loadComputers();
  }
}

export function activateRightTab(tabId: string) {
  const hit = rightTabs().find((t) => t.id === tabId);
  if (!hit) return;
  if (rightOpen()) animateLayout();
  batch(() => {
    rightOpen.set(true);
    activeRightTabId.set(tabId);
  });
  if (hit.kind === "task-thread") {
    if (hit.todoId) void ensureTaskThreadLoaded(hit.todoId);
    return;
  }
  if (hit.kind !== "output-preview" && hit.kind !== "computer-live" && hit.kind !== "new-tab") {
    hydrateRightTabData(hit.kind);
  }
}

export function openTaskTab(todo: Pick<CairnTodo, "id" | "title" | "projectId">, index?: number) {
  const tabs = rightTabs();
  const chooser = tabs.find((t) => t.id === activeRightTabId() && t.kind === "new-tab");
  const existing = tabs.find((t) => t.kind === "task-thread" && t.todoId === todo.id);
  if (existing) {
    const needsSwitch = !rightOpen() || activeRightTabId() !== existing.id || Boolean(chooser) || existing.title !== todo.title;
    if (needsSwitch) {
      if (rightOpen()) animateLayout();
      batch(() => {
        if (chooser || existing.title !== todo.title) {
          rightTabs.set(
            tabs
              .filter((t) => !chooser || t.id !== chooser.id)
              .map((t) => (t.id === existing.id ? { ...t, title: todo.title, projectId: todo.projectId ?? t.projectId ?? null } : t)),
          );
        }
        activeRightTabId.set(existing.id);
        rightOpen.set(true);
      });
    }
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
  if (rightOpen()) animateLayout();
  batch(() => {
    if (chooser && index === undefined) {
      rightTabs.set(tabs.map((t) => (t.id === chooser.id ? next : t)));
    } else {
      const at = index === undefined ? tabs.length : Math.max(0, Math.min(index, tabs.length));
      rightTabs.set([...tabs.slice(0, at), next, ...tabs.slice(at)]);
    }
    activeRightTabId.set(next.id);
    rightOpen.set(true);
  });
  void ensureTaskThreadLoaded(todo.id);
}

export function closeTaskTabByTodoId(todoId: string, opts?: { recordClosed?: boolean }) {
  const hit = rightTabs().find((t) => t.kind === "task-thread" && t.todoId === todoId);
  if (hit) closeRightTab(hit.id, opts);
}

export function addRightTab(tab: RightTabId, machine?: { id: string; name: string }) {
  if (rightOpen()) animateLayout();
  const tabs = rightTabs();
  const chooser = tabs.find((t) => t.id === activeRightTabId() && t.kind === "new-tab");
  const existing = tabs.find((t) => t.kind === tab && t.machineId === machine?.id);
  if (existing && (tab !== "terminal" || machine)) {
    if (chooser) rightTabs.set(tabs.filter((t) => t.id !== chooser.id));
    activateRightTab(existing.id);
    return;
  }
  const locals = tabs.filter((t) => t.kind === "terminal" && !t.machineId).length;
  const title = machine ? machine.name : tab === "terminal" && locals > 0 ? `终端 ${locals + 1}` : RIGHT_TAB_LABELS[tab];
  const next: RightPanelTab = { id: nextRightTabId(tab), kind: tab, title, machineId: machine?.id };
  batch(() => {
    rightTabs.set(chooser ? tabs.map((t) => (t.id === chooser.id ? next : t)) : [...tabs, next]);
    activeRightTabId.set(next.id);
    rightOpen.set(true);
  });
  hydrateRightTabData(tab);
}

export function openNewTab() {
  const existing = rightTabs().find((t) => t.kind === "new-tab");
  if (existing) activateRightTab(existing.id);
  else insertRightTab({ id: nextRightTabId("new"), kind: "new-tab", title: "新建" });
}

export function moveRightTab(id: string, beforeId: string | null) {
  const tabs = rightTabs();
  const moving = tabs.find((t) => t.id === id);
  if (!moving || id === beforeId) return;
  const rest = tabs.filter((t) => t.id !== id);
  const at = beforeId ? rest.findIndex((t) => t.id === beforeId) : rest.length;
  if (at < 0) return;
  animateLayout();
  rightTabs.set([...rest.slice(0, at), moving, ...rest.slice(at)]);
}

export function setRightTab(tab: RightTabId) {
  addRightTab(tab);
}

function insertRightTab(tab: RightPanelTab, index = rightTabs().length) {
  if (rightOpen()) animateLayout();
  batch(() => {
    rightTabs.update((tabs) => [...tabs.slice(0, index), tab, ...tabs.slice(index)]);
    activeRightTabId.set(tab.id);
    rightOpen.set(true);
  });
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
      const todo = activeTodos().find((t) => t.id === last.todoId);
      openTaskTab(todo ?? { id: last.todoId, title: last.title, projectId: last.projectId ?? null }, last.index);
    }
    return;
  }
  if (last.kind === "output-preview" && last.artifact) {
    void openArtifact(last.artifact, last.index);
    return;
  }
  const kind = last.kind === "computer-live" ? "computers" : last.kind === "output-preview" ? "outputs" : last.kind;
  const title = kind === last.kind ? last.title : RIGHT_TAB_LABELS[kind as RightTabId];
  insertRightTab({ id: nextRightTabId(kind), kind, title, machineId: last.machineId }, last.index);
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
  if (closing.kind === "task-thread" && closing.todoId) {
    disposeTaskThread(closing.todoId);
  }
  if (nextList.length > 0) animateLayout();
  batch(() => {
    if (closing.kind === "computer-live" && closing.computerId) {
      const cid = closing.computerId;
      const cur = computerScreenSessions()[cid];
      if (cur?.leaseId) {
        const host = hostConfig();
        const teamId = bootstrapData()?.teamId;
        if (host && teamId) void releaseComputerControl(host, teamId, cid, cur.leaseId).catch(() => {});
      }
      computerScreenSessions.update((prev) => {
        const copy = { ...prev };
        delete copy[cid];
        return copy;
      });
    }
    if (nextList.length === 0) {
      rightTabs.set([]);
      activeRightTabId.set("");
      rightOpen.set(false);
      rightExpanded.set(false);
    } else {
      rightTabs.set(nextList);
      if (activeRightTabId() === tabId) {
        const neighbor = nextList[Math.min(idx, nextList.length - 1)];
        activeRightTabId.set(neighbor.id);
      }
    }
  });
}

export function toggleRightPanel() {
  if (!rightOpen() && !rightTabs().length) return addRightTab("tasks");
  batch(() => {
    const next = !rightOpen();
    rightOpen.set(next);
    if (!next) {
      activeComputerScreenUrl.set(null);
      rightExpanded.set(false);
    }
  });
}

export function toggleRightExpanded() {
  animateLayout();
  rightExpanded.update((x) => !x);
}

const pageTexts = new Map<string, Promise<string>>();

export function pageHtml(host: HostConfig, attachmentId: string): Promise<string> {
  const key = `${host.url}\n${attachmentId}`;
  const known = pageTexts.get(key);
  if (known) return known;
  const text = fetchAttachmentText(host, attachmentId);
  pageTexts.set(key, text);
  text.catch(() => pageTexts.delete(key));
  return text;
}

export const outputType = signal<OutputType | "all">("all");

export const outputs = computed(() => collectOutputs(artifacts(), replyTexts(messages(), oarRecords())));

export async function openArtifact(artifact: CairnArtifact, index?: number) {
  const host = hostConfig();
  const view = activeView();
  if (!host) return;
  try {
    const html = await pageHtml(host, artifact.attachmentId);
    if (hostConfig() !== host || activeView() !== view) return;
    openOutputPreview({
      artifact,
      id: artifact.id,
      title: artifact.fileName,
      subtitle: artifact.seq > 0 ? `${artifact.fileName} · 版本 ${artifact.seq}` : artifact.fileName,
      html,
    }, index);
  } catch {
    showToast("无法加载预览，请重试");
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

export async function openInDefaultApp(item: Attachment) {
  const host = hostConfig();
  if (!host) return;
  const ext = item.kind === "file" ? item.ext : (item.mime.split("/")[1] ?? "png").replace("jpeg", "jpg").replace("svg+xml", "svg");
  try {
    spawn("/bin/zsh", ["-c", 'exec /usr/bin/open -- "$1"', "open", await localCopyOf(host, { attachmentId: item.attachmentId, label: item.label, ext })]);
  } catch {
    showToast("无法打开文件，请重试");
  }
}

export async function openReplyFile(file: { attachmentId: string; label: string; ext: string }) {
  const artifact = { id: file.attachmentId, attachmentId: file.attachmentId, fileName: file.label, seq: 0 };
  if (isPageFile(file.ext)) {
    await openArtifact(artifact);
    return;
  }
  const host = hostConfig();
  if (!host) return;
  try {
    if (isTextFile(file.ext)) {
      const html = textPreviewHtml(await fetchAttachmentText(host, file.attachmentId));
      openOutputPreview({ artifact, id: artifact.id, title: file.label, subtitle: file.label, html });
      return;
    }
    spawn("/usr/bin/qlmanage", ["-p", await localCopyOf(host, file)]);
  } catch {
    showToast("无法打开文件，请重试");
  }
}

export const mediaViewer = signal<{ items: readonly Attachment[]; index: number } | null>(null);

export async function openAttachment(item: Attachment, among: readonly Attachment[] = [item]) {
  if (item.kind === "file" && !opensInViewer(item)) return openReplyFile(item);
  const items = among.filter(opensInViewer);
  mediaViewer.set({ items, index: Math.max(0, items.findIndex((i) => i.attachmentId === item.attachmentId)) });
}

function openOutputPreview(item: OutputPreviewItem, index?: number) {
  const existing = rightTabs().find((t) => t.kind === "output-preview" && t.outputItem?.id === item.id);
  if (existing) {
    batch(() => {
      activeRightTabId.set(existing.id);
      rightOpen.set(true);
    });
    return;
  }
  insertRightTab({ id: nextRightTabId("out"), kind: "output-preview", title: item.title, outputItem: item }, index);
}

export function openDiagram(source: string, html: string) {
  const id = `diagram:${source}`;
  openOutputPreview({ artifact: { id, attachmentId: "", fileName: "图表", seq: 0 }, id, title: "图表", subtitle: "图表", html });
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

export async function launchComputerScreen(computerId: string, title?: string) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId || openingScreenId()) return;
  const open = rightTabs().find((t) => t.kind === "computer-live" && t.computerId === computerId);
  if (open && computerScreenSessions()[computerId]) return activateRightTab(open.id);
  openingScreenId.set(computerId);
  try {
    const info = await openComputerScreen(host, teamId, computerId, "view");
    const clean = host.url.replace(/\/+$/, "");
    const wsBase = clean.replace(/^http/i, "ws");
    const wsUrl = info.path.startsWith("ws")
      ? info.path
      : `${wsBase}${info.path.startsWith("/") ? "" : "/"}${info.path}`;
    const label = title || computers().find((c) => c.id === computerId)?.machine?.name || "远程画面";
    const existing = rightTabs().find((t) => t.kind === "computer-live" && t.computerId === computerId);
    const tabId = existing?.id ?? nextRightTabId("comp");
    batch(() => {
      computerScreenSessions.update((prev) => ({
        ...prev,
        [computerId]: { info, wsUrl, title: label, leaseId: null, interactive: false },
      }));
      if (!existing) {
        rightTabs.update((prev) => [
          ...prev,
          { id: tabId, kind: "computer-live", title: label, computerId },
        ]);
      }
      activeRightTabId.set(tabId);
      rightOpen.set(true);
    });
  } catch (err) {
    showToast(`打不开画面：${errorText(err)}`);
  } finally {
    openingScreenId.set(null);
  }
}

export async function toggleComputerControl(computerId: string) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const cur = computerScreenSessions()[computerId];
  if (!host || !teamId || !cur) return;
  try {
    if (cur.interactive && cur.leaseId) {
      await releaseComputerControl(host, teamId, computerId, cur.leaseId);
      const info = await openComputerScreen(host, teamId, computerId, "view");
      const wsBase = host.url.replace(/\/+$/, "").replace(/^http/i, "ws");
      const wsUrl = info.path.startsWith("ws") ? info.path : `${wsBase}${info.path}`;
      computerScreenSessions.update((prev) => ({
        ...prev,
        [computerId]: { ...cur, info, wsUrl, leaseId: null, interactive: false },
      }));
    } else {
      const lease = await acquireComputerControl(host, teamId, computerId);
      const info = await openComputerScreen(host, teamId, computerId, "control", lease.leaseId);
      const wsBase = host.url.replace(/\/+$/, "").replace(/^http/i, "ws");
      const wsUrl = info.path.startsWith("ws") ? info.path : `${wsBase}${info.path}`;
      computerScreenSessions.update((prev) => ({
        ...prev,
        [computerId]: { ...cur, info, wsUrl, leaseId: lease.leaseId, interactive: true },
      }));
    }
  } catch (err) {
    showToast(`控制切换失败：${errorText(err)}`);
  }
}
