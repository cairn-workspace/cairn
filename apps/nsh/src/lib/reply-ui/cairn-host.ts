import { lstat, mkdir, readFile, readlink, stat, writeFile } from "fs/promises";
import { homedir } from "os";
import { Clipboard } from "nsh";
import { Share } from "nsh-extra";
import { FileDialog } from "nsh/desktop";
import { fetchWorkspaceMessageFile } from "../../api/projects-and-conversations";
import { t } from "../../i18n";
import { pendingQuestions } from "../pending-question";
import { isPhone } from "../phone";
import { showToast } from "../toast";
import {
  activeProjects,
  activeTaskTodo,
  activeTodos,
  allTodos,
  activeView,
  artifacts,
  currentConversationId,
  hostConfig,
  loadArtifactsForActiveView,
  messages,
  openArtifact,
  openTaskApp,
  openTaskTab,
  openWorkspaceDocument,
  openWorkspaceFilePreview,
  outputs,
  settledQuestions,
  submitMessage,
} from "../../store/app-store";
import { isQuestionCollapsed } from "../../store/app-store/ui-state";
import {
  hasControlChars,
  MAX_PREVIEW_FILE_BYTES,
  normalizeLineRange,
  normalizeServerWorkspacePath,
  type OpenFileOptions,
  type ReplyHostActions,
  type ReplyToastTone,
  resolveWorkspaceFileWithRealpath,
  sanitizeDownloadInput,
  sanitizeToastInput,
  workspaceFilePreviewHtml,
} from "./host-actions";
import { isDocumentFile } from "../document-preview";
import { LIVE_REPLY } from "./memory";

function currentWorkspaceRoots(): string[] {
  const roots: string[] = [];
  const add = (path?: string | null) => {
    if (path && !roots.includes(path)) roots.push(path);
  };
  const view = activeView();
  const projectId = view.kind === "project" ? view.projectId : activeTaskTodo()?.projectId ?? null;
  const projects = activeProjects();
  const focused = projectId ? projects.find((project) => project.id === projectId) : undefined;
  if (focused) {
    add(focused.localPath);
    for (const repo of focused.repositories ?? []) add(repo.localPath);
  }
  for (const project of projects) {
    add(project.localPath);
    for (const repo of project.repositories ?? []) add(repo.localPath);
  }
  return roots;
}

function showWorkspaceFilePreview(id: string, displayPath: string, content: string, options?: OpenFileOptions) {
  const range = normalizeLineRange(options);
  const title = displayPath.split("/").at(-1) || displayPath;
  const subtitle = range
    ? `${displayPath}:${range.line}${range.endLine && range.endLine !== range.line ? `-${range.endLine}` : ""}`
    : displayPath;
  openWorkspaceFilePreview(id, title, subtitle, workspaceFilePreviewHtml(content, range));
}

async function runOpenWorkspaceFile(rawPath: string, options?: OpenFileOptions, msgId?: string) {
  const host = hostConfig();
  const convId = currentConversationId();
  const view = activeView();
  const serverPath = normalizeServerWorkspacePath(rawPath);
  const ext = rawPath.trim().split(".").at(-1) ?? "";
  const isDocument = isDocumentFile(ext) && !isPhone;

  if (!isDocument && host && convId && msgId && msgId !== LIVE_REPLY && serverPath) {
    const remote = await fetchWorkspaceMessageFile(host, convId, msgId, serverPath);
    if (hostConfig() !== host || activeView() !== view) return;
    if (remote.status === "ok") {
      if (remote.text.includes("\u0000")) {
        showToast(t("replyUi.fileUnavailable"), { tone: "error" });
        return;
      }
      showWorkspaceFilePreview(`workspace-file:${convId}:${msgId}:${serverPath}`, serverPath, remote.text, options);
      return;
    }
    if (remote.status === "offline" && host.source !== "this-computer" && !host.runsTasksHere) {
      showToast(t("replyUi.fileUnavailable"), { tone: "error" });
      return;
    }
  }

  // Only fall back to local filesystem reads when running locally (or no remote host),
  // resolving across every workspace root and verifying canonical realpath containment.
  const allowLocalRead = !host || host.source === "this-computer" || Boolean(host.runsTasksHere);
  if (!allowLocalRead) {
    showToast(t("replyUi.fileUnavailable"), { tone: "error" });
    return;
  }

  const resolved = await resolveWorkspaceFileWithRealpath(rawPath, currentWorkspaceRoots(), { lstat, readlink });
  if (hostConfig() !== host || activeView() !== view) return;
  if (!resolved) {
    showToast(t("replyUi.fileUnavailable"), { tone: "error" });
    return;
  }
  try {
    const info = await stat(resolved.path);
    if (isDocument && info.isFile()) {
      if (hostConfig() === host && activeView() === view) openWorkspaceDocument(resolved.path, ext);
      return;
    }
    if (!info.isFile() || info.size > MAX_PREVIEW_FILE_BYTES) {
      showToast(t("replyUi.fileUnavailable"), { tone: "error" });
      return;
    }
    const content = await readFile(resolved.path, "utf8");
    if (hostConfig() !== host || activeView() !== view) return;
    if (content.includes("\u0000")) {
      showToast(t("replyUi.fileUnavailable"), { tone: "error" });
      return;
    }
    showWorkspaceFilePreview(resolved.path, rawPath.trim(), content, options);
  } catch {
    showToast(t("replyUi.fileUnavailable"), { tone: "error" });
  }
}

async function runDownload(rawFilename: string, rawContent: string) {
  const safe = sanitizeDownloadInput(rawFilename, rawContent);
  if (!safe) {
    showToast(t("replyUi.downloadTooLarge"), { tone: "error" });
    return;
  }
  try {
    if (isPhone) {
      const folder = `${homedir()}/Library/Caches/dev.cairn.nsh/exports`;
      await mkdir(folder, { recursive: true });
      const target = `${folder}/${safe.filename}`;
      await writeFile(target, safe.content);
      await Share.show({ files: [target] });
      return;
    }
    const ext = safe.filename.includes(".") ? safe.filename.split(".").at(-1) : undefined;
    const target = await FileDialog.saveFile({
      fileName: safe.filename,
      title: t("replyUi.exportTitle"),
      filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }] : undefined,
    });
    if (!target) return;
    await writeFile(target, safe.content);
    showToast(t("replyUi.exported", { name: safe.filename }), { tone: "ok" });
  } catch {
    showToast(t("storePanels.openFileFailed"), { tone: "error" });
  }
}

function findPreviewTarget(target: string): { kind: "artifact"; artifact: ReturnType<typeof artifacts>[number] } | { kind: "app"; todoId: string } | null {
  const artifact = artifacts().find((item) => item.id === target || item.attachmentId === target || item.fileName === target);
  if (artifact) return { kind: "artifact", artifact };
  const outputArtifact = outputs()
    .flatMap((entry) => (entry.artifact ? [entry.artifact] : []))
    .find((item) => item.id === target || item.attachmentId === target || item.fileName === target);
  if (outputArtifact) return { kind: "artifact", artifact: outputArtifact };
  const appTodo = activeTodos().find((todo) => todo.app && (todo.id === target || todo.app.name === target));
  if (appTodo) return { kind: "app", todoId: appTodo.id };
  return null;
}

async function runOpenPreview(rawTarget: string) {
  const target = rawTarget.trim();
  if (!target || hasControlChars(target)) {
    showToast(t("replyUi.previewUnavailable"), { tone: "error" });
    return;
  }
  const immediate = findPreviewTarget(target);
  if (immediate) {
    if (immediate.kind === "artifact") void openArtifact(immediate.artifact);
    else openTaskApp(immediate.todoId);
    return;
  }
  const host = hostConfig();
  const view = activeView();
  if (host) {
    await loadArtifactsForActiveView();
    if (hostConfig() !== host || activeView() !== view) return;
    const loaded = findPreviewTarget(target);
    if (loaded) {
      if (loaded.kind === "artifact") void openArtifact(loaded.artifact);
      else openTaskApp(loaded.todoId);
      return;
    }
  }
  showToast(t("replyUi.previewUnavailable"), { tone: "error" });
}

export function createReplyUiActions(draft: (text: string) => void, opts?: { msgId?: string }): ReplyHostActions {
  return {
    draft,
    send: (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const deferQuestions = pendingQuestions(messages(), settledQuestions()).some((card) =>
        isQuestionCollapsed(card.requestId),
      );
      void submitMessage(trimmed, undefined, undefined, {
        includeComposerAttachments: false,
        ...(deferQuestions ? { deferQuestions: true } : {}),
      });
    },
    copy: (text: string) => {
      if (!text) return;
      void Clipboard.writeText(text);
      showToast(t("replyUi.copied"), { tone: "ok" });
    },
    openFile: (path: string, options?: OpenFileOptions) => {
      void runOpenWorkspaceFile(path, options, opts?.msgId);
    },
    openTask: (todoId: string) => {
      const id = todoId.trim();
      if (!id || hasControlChars(id)) {
        showToast(t("replyUi.taskUnavailable"), { tone: "error" });
        return;
      }
      const found = allTodos().find((todo) => todo.id === id);
      if (!found) {
        showToast(t("replyUi.taskUnavailable"), { tone: "error" });
        return;
      }
      openTaskTab(found);
    },
    download: (filename: string, content: string) => {
      void runDownload(filename, content);
    },
    toast: (message: string, tone?: ReplyToastTone) => {
      const safe = sanitizeToastInput(message, tone);
      if (safe) showToast(safe.message, { tone: safe.tone });
    },
    openPreview: (target: string) => {
      void runOpenPreview(target);
    },
  };
}
