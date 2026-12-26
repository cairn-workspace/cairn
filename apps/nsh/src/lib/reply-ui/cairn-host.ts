import { mkdir, readFile, stat, writeFile } from "fs/promises";
import { homedir } from "os";
import { Clipboard } from "nsh";
import { Share } from "nsh-extra";
import { pickSavePath } from "nsh/desktop";
import { t } from "../../i18n";
import { isPhone } from "../phone";
import { showToast } from "../toast";
import {
  activeProjects,
  activeTaskTodo,
  activeTodos,
  activeView,
  artifacts,
  openArtifact,
  openTaskApp,
  openTaskTab,
  openWorkspaceFilePreview,
  outputs,
  submitMessage,
} from "../../store/app-store";
import {
  hasControlChars,
  MAX_PREVIEW_FILE_BYTES,
  normalizeLineRange,
  type OpenFileOptions,
  type ReplyHostActions,
  type ReplyToastTone,
  resolveWorkspaceFilePath,
  sanitizeDownloadInput,
  sanitizeToastInput,
  workspaceFilePreviewHtml,
} from "./host-actions";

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

async function runOpenWorkspaceFile(rawPath: string, options?: OpenFileOptions) {
  const resolved = resolveWorkspaceFilePath(rawPath, currentWorkspaceRoots());
  if (!resolved) {
    showToast(t("replyUi.fileUnavailable"), { tone: "error" });
    return;
  }
  try {
    const info = await stat(resolved);
    if (!info.isFile() || info.size > MAX_PREVIEW_FILE_BYTES) {
      showToast(t("replyUi.fileUnavailable"), { tone: "error" });
      return;
    }
    const content = await readFile(resolved, "utf8");
    if (content.includes("\u0000")) {
      showToast(t("replyUi.fileUnavailable"), { tone: "error" });
      return;
    }
    const range = normalizeLineRange(options);
    const title = resolved.split("/").at(-1) || resolved;
    const subtitle = range ? `${rawPath.trim()}:${range.line}${range.endLine && range.endLine !== range.line ? `-${range.endLine}` : ""}` : rawPath.trim();
    openWorkspaceFilePreview(resolved, title, subtitle, workspaceFilePreviewHtml(content, range));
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
      await writeFile(target, safe.content, "utf8");
      await Share.show({ files: [target] });
      return;
    }
    const ext = safe.filename.includes(".") ? safe.filename.split(".").at(-1) : undefined;
    const target = await pickSavePath({
      fileName: safe.filename,
      title: t("replyUi.exportTitle"),
      filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }] : undefined,
    });
    if (!target) return;
    await writeFile(target, safe.content, "utf8");
    showToast(t("replyUi.exported", { name: safe.filename }), { tone: "ok" });
  } catch {
    showToast(t("storePanels.openFileFailed"), { tone: "error" });
  }
}

function runOpenPreview(rawTarget: string) {
  const target = rawTarget.trim();
  if (!target || hasControlChars(target)) {
    showToast(t("replyUi.previewUnavailable"), { tone: "error" });
    return;
  }
  const artifact = artifacts().find((item) => item.id === target || item.attachmentId === target || item.fileName === target);
  if (artifact) {
    void openArtifact(artifact);
    return;
  }
  const outputArtifact = outputs()
    .flatMap((entry) => (entry.kind === "page" ? [entry.artifact] : []))
    .find((item) => item.id === target || item.attachmentId === target || item.fileName === target);
  if (outputArtifact) {
    void openArtifact(outputArtifact);
    return;
  }
  const appTodo = activeTodos().find((todo) => todo.app && (todo.id === target || todo.app.name === target));
  if (appTodo) {
    openTaskApp(appTodo.id);
    return;
  }
  showToast(t("replyUi.previewUnavailable"), { tone: "error" });
}

export function createReplyUiActions(draft: (text: string) => void): ReplyHostActions {
  return {
    draft,
    send: (text: string) => {
      const trimmed = text.trim();
      if (trimmed) void submitMessage(trimmed);
    },
    copy: (text: string) => {
      if (!text) return;
      void Clipboard.writeText(text);
      showToast(t("replyUi.copied"), { tone: "ok" });
    },
    openFile: (path: string, options?: OpenFileOptions) => {
      void runOpenWorkspaceFile(path, options);
    },
    openTask: (todoId: string) => {
      const id = todoId.trim();
      if (!id || hasControlChars(id)) {
        showToast(t("replyUi.taskUnavailable"), { tone: "error" });
        return;
      }
      const found = activeTodos().find((todo) => todo.id === id);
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
      runOpenPreview(target);
    },
  };
}
