import { isDocumentFile } from "../../lib/document-preview";
import { batch, cleanup, computed, effect, signal, untracked } from "nsh";
import { parseAttachmentTokenLines } from "../../../../../packages/shared/src/protocol/attachment-token";
import { type ArtifactOfAttachment, artifactScopeOf } from "../../../../../packages/shared/src/protocol/artifact";
import { type ArtifactNoteAnchor, type ArtifactNoteRecord, artifactNoteToken } from "../../../../../packages/shared/src/protocol/artifact-note";
import { createArtifactNote, deleteArtifactNote, fetchArtifactNotes, fetchArtifactOf, fetchDesignPages, updateArtifactNote, uploadAttachment } from "../../api/cairn-client";
import { todoOfAppNoteScope } from "../../../../../packages/shared/src/protocol/task-app";
import type { CairnArtifact, HostConfig, PendingAttachment } from "../../api/types";
import { t } from "../../i18n";
import { type PersistedArtifactNoteDraft, readPersistedArtifactNoteDrafts, writePersistedArtifactNoteDrafts } from "../../lib/artifact-note-drafts";
import { formatAnnotationCropFileName } from "../../lib/attachment-naming";
import { draftScopeForView } from "../../lib/composer-drafts";
import { hostCacheKey } from "../../lib/offline-cache";
import { notePhrase } from "../../lib/note-phrase";
import { resolveFollowPageAction } from "../../lib/output-preview-controls";
import { showToast } from "../../lib/toast";
import { dataUrlToPngBytes } from "../../lib/usage-share-card";
import { enqueueOptimisticMutation } from "./mutation-outbox";
import { offlineOutbox, setOutboxWithdrawnCallback } from "./outbox";
import { activateRightTab, artifactSubtitle, mediaViewer, openArtifact, openTaskApp, pageHtml, replaceOutputPreview } from "./panels";
import { activeTodos, activeView, bootstrapData, currentConversationId, errorText, hostConfig, pendingAttachments, rightTabs } from "./state";

export interface NoteTarget {
  scopeKey: string;
  fileName: string;
  seq: number;
  latest: number;
}

interface Drafted extends ArtifactNoteRecord {
  crop?: Promise<string>;
  cropDataUrl?: string;
  error?: string;
  home?: string;
}

export const annotating = signal<string | null>(null);
export const noteToOpen = signal<string | null>(null);
export const artifactNotes = signal<readonly Drafted[]>([]);
export const readySurfaces = signal<readonly string[]>([]);
export const latestVersionBump = signal<Record<string, number>>({});
const targets = signal<Record<string, NoteTarget | null>>({});
const left = signal<readonly string[]>([]);
const SAVING = "saving:";
let made = 0;
const inFlightSaves = new Set<string>();

function persistUnsentDrafts(host: HostConfig | null) {
  if (!host) return;
  const drafts: PersistedArtifactNoteDraft[] = artifactNotes()
    .filter((note) => note.id.startsWith(SAVING) && typeof note.cropDataUrl === "string" && note.cropDataUrl.length > 0)
    .map((note) => ({
      id: note.id,
      scopeKey: note.scopeKey,
      fileName: note.fileName,
      versionLabel: note.versionLabel,
      n: note.n,
      anchor: note.anchor,
      body: note.body,
      route: note.route,
      createdAt: note.createdAt,
      ...(note.home ? { home: note.home } : {}),
      ...(note.error ? { error: note.error } : {}),
      cropDataUrl: note.cropDataUrl as string,
    }));
  void writePersistedArtifactNoteDrafts(hostCacheKey(host), drafts);
}

async function hydratePersistedDrafts(host: HostConfig) {
  const saved = await readPersistedArtifactNoteDrafts(hostCacheKey(host));
  if (hostConfig() !== host || saved.length === 0) return;
  for (const draft of saved) {
    const num = Number(draft.id.slice(SAVING.length));
    if (Number.isFinite(num) && num > made) made = num;
  }
  artifactNotes.update((all) => {
    const existing = new Set(all.map((note) => note.id));
    const missing: Drafted[] = saved
      .filter((draft) => !existing.has(draft.id))
      .map((draft) => ({
        id: draft.id,
        scopeKey: draft.scopeKey,
        fileName: draft.fileName,
        versionLabel: draft.versionLabel,
        n: draft.n,
        anchor: draft.anchor,
        body: draft.body,
        token: "",
        route: draft.route,
        createdAt: draft.createdAt,
        sentAt: null,
        status: "draft",
        crop: Promise.resolve(draft.cropDataUrl),
        cropDataUrl: draft.cropDataUrl,
        ...(draft.home ? { home: draft.home } : {}),
        ...(draft.error ? { error: draft.error } : {}),
      }));
    return missing.length > 0 ? [...all, ...missing] : all;
  });
}

export const noteTargetOf = (attachmentId: string): NoteTarget | null => {
  const appTodo = todoOfAppNoteScope(attachmentId);
  if (appTodo === null) return targets()[attachmentId] ?? null;
  const app = activeTodos().find((todo) => todo.id === appTodo)?.app;
  return app ? { scopeKey: attachmentId, fileName: app.name, seq: 0, latest: 0 } : null;
};

const isAbout = (note: Pick<ArtifactNoteRecord, "scopeKey" | "fileName">, target: NoteTarget): boolean =>
  note.scopeKey === target.scopeKey && (todoOfAppNoteScope(note.scopeKey) !== null || note.fileName === target.fileName);

export const markSurface = (attachmentId: string, ready: boolean) =>
  readySurfaces.update((all) => (ready ? [...new Set([...all, attachmentId])] : all.filter((id) => id !== attachmentId)));

export const versionBumpKey = (scopeKey: string, fileName: string): string => `${scopeKey}\n${fileName}`;

export function rememberNoteTarget(attachmentId: string, target: NoteTarget) {
  if (!attachmentId) return;
  const prev = untracked(targets)[attachmentId];
  if (
    !prev ||
    prev.scopeKey !== target.scopeKey ||
    prev.fileName !== target.fileName ||
    prev.seq !== target.seq ||
    prev.latest !== target.latest
  ) {
    targets.update((all) => ({ ...all, [attachmentId]: target }));
  }
  const key = versionBumpKey(target.scopeKey, target.fileName);
  const known = untracked(latestVersionBump)[key] ?? 0;
  if (target.latest > known) {
    latestVersionBump.update((all) => ({ ...all, [key]: target.latest }));
  }
}

const targetFrom = (found: ArtifactOfAttachment): NoteTarget => ({
  scopeKey: artifactScopeOf(found),
  fileName: found.fileName,
  seq: found.versionSeq,
  latest: found.versionCount,
});

export async function findNoteTarget(attachmentId: string): Promise<void> {
  const host = hostConfig();
  if (!host || attachmentId === "" || todoOfAppNoteScope(attachmentId) !== null || attachmentId in targets()) return;
  try {
    const artifact = await fetchArtifactOf(host, attachmentId);
    const found = artifact.kind === "page" || artifact.kind === "image" || isDocumentFile(artifact.fileName) ? targetFrom(artifact) : null;
    if (hostConfig() === host) targets.update((all) => ({ ...all, [attachmentId]: found }));
  } catch {
    if (hostConfig() === host) targets.update((all) => ({ ...all, [attachmentId]: null }));
  }
}

const keyOf = (note: ArtifactNoteRecord) => parseAttachmentTokenLines(note.token)[0]?.key ?? "";

const statusOf = (note: Drafted): ArtifactNoteRecord["status"] => (note.status === "draft" && left().includes(note.id) ? "sent" : note.status);

export const notesOn = (target: NoteTarget): Drafted[] =>
  artifactNotes()
    .filter((note) => isAbout(note, target))
    .map((note) => ({ ...note, status: statusOf(note) }));

const waitsHere = (note: Drafted): boolean => {
  if (statusOf(note) !== "draft") return false;
  const view = activeView();
  if (note.home) return note.home === draftScopeForView(view);
  return (todoOfAppNoteScope(note.scopeKey) ?? note.scopeKey) === (view.kind === "worker" ? view.todoId : `thread:${currentConversationId()}`);
};

export const nextNoteNumber = (target: NoteTarget): number =>
  1 + Math.max(0, ...artifactNotes().filter(waitsHere).map((n) => n.n), ...notesOn(target).filter((n) => n.status !== "handled").map((n) => n.n));

function tileOf(note: Drafted): PendingAttachment {
  const ref = parseAttachmentTokenLines(note.token)[0];
  return {
    id: note.id,
    fileName: note.fileName,
    mimeType: "image/png",
    sizeBytes: 0,
    uploading: note.id.startsWith(SAVING) && !note.error,
    ...(note.error ? { error: note.error } : {}),
    ...(ref ? { token: artifactNoteToken(note, ref.key), key: ref.key, attachmentId: ref.attachmentId } : {}),
    note: { id: note.id, n: note.n, body: note.body, place: notePhrase(note.anchor) },
  };
}

const waitingTiles = computed(() => {
  const queued = offlineOutbox().map((item) => item.content).join("\n");
  return artifactNotes()
    .filter((note) => waitsHere(note) && !(note.token && queued.includes(keyOf(note))))
    .sort((a, b) => a.n - b.n)
    .map(tileOf);
});

async function loadNotes(host: HostConfig, teamId: string) {
  try {
    const found = await fetchArtifactNotes(host, teamId);
    if (hostConfig() !== host || !Array.isArray(found)) return;
    const homes = new Map(artifactNotes().map((note) => [note.id, note.home]));
    batch(() => {
      artifactNotes.set([
        ...found.map((note) => ({ ...note, home: homes.get(note.id) })),
        ...artifactNotes().filter((note) => note.id.startsWith(SAVING)),
      ]);
      left.update((ids) => ids.filter((id) => found.some((note) => note.id === id && note.status === "draft")));
    });
  } catch {
    return;
  }
}

const THREAD = "thread:";

const VERSIONED_KINDS = ["page", "image", "pdf", "docx", "other"];

const filesOf = (host: HostConfig, scopeKey: string): Promise<CairnArtifact[]> =>
  (scopeKey.startsWith(THREAD)
    ? fetchDesignPages(host, "threads", scopeKey.slice(THREAD.length), VERSIONED_KINDS)
    : fetchDesignPages(host, "todos", scopeKey, VERSIONED_KINDS)
  ).catch(() => []);

async function followPages(host: HostConfig) {
  const open = rightTabs().flatMap((tab) => {
    const artifact = tab.outputItem?.artifact;
    const target = artifact ? noteTargetOf(artifact.attachmentId) : null;
    return artifact && target ? [{ tab, artifact, target }] : [];
  });
  for (const scopeKey of new Set(open.map((entry) => entry.target.scopeKey))) {
    const pages = await filesOf(host, scopeKey);
    for (const { tab, artifact, target } of open.filter((entry) => entry.target.scopeKey === scopeKey)) {
      const page = pages.find((candidate) => candidate.fileName === target.fileName);
      if (!page) continue;
      const action = resolveFollowPageAction({
        viewingSeq: target.seq,
        latestKnownSeq: target.latest,
        incomingSeq: page.seq,
      });
      if (action === "auto-advance") {
        await showVersion(host, tab.id, page, scopeKey);
      } else if (action === "notify-latest") {
        rememberNoteTarget(artifact.attachmentId, { ...target, latest: page.seq });
      }
    }
  }
}

async function showVersion(host: HostConfig, tabId: string, page: CairnArtifact, scopeKey: string) {
  const html = await pageHtml(host, page.attachmentId, page.fileName).catch(() => null);
  const tab = rightTabs().find((candidate) => candidate.id === tabId);
  if (html === null || !tab?.outputItem || hostConfig() !== host) return;
  const before = tab.outputItem.artifact.attachmentId;
  batch(() => {
    rememberNoteTarget(page.attachmentId, { scopeKey, fileName: page.fileName, seq: page.seq, latest: page.seq });
    if (annotating() === before) annotating.set(page.attachmentId);
    replaceOutputPreview(tabId, { artifact: page, id: page.id, title: page.fileName, subtitle: artifactSubtitle(page), html });
  });
}

export function followArtifactNotes() {
  setOutboxWithdrawnCallback((item) => {
    if (item.noteIds?.length) restoreNotes(item.noteIds);
  });
  effect(() => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    if (!host || !teamId) return;
    untracked(() => {
      void hydratePersistedDrafts(host);
      void loadNotes(host, teamId);
      if (!annotating()) void followPages(host);
    });
  });
  effect(() => {
    const tiles = waitingTiles();
    untracked(() => {
      const others = pendingAttachments().filter((file) => !file.note);
      if (tiles.length > 0 || others.length !== pendingAttachments().length) pendingAttachments.set([...others, ...tiles]);
    });
  });
  const server = computed(() => hostConfig()?.url);
  effect(() => {
    server();
    cleanup(() => {
      batch(() => {
        artifactNotes.set([]);
        targets.set({});
        latestVersionBump.set({});
        left.set([]);
        annotating.set(null);
      });
    });
  });
}

const patchNote = (id: string, change: Partial<Drafted>) =>
  artifactNotes.update((all) => all.map((note) => (note.id === id ? { ...note, ...change } : note)));

export async function addNote(target: NoteTarget, input: { anchor: ArtifactNoteAnchor; body: string; crop: Promise<string> }): Promise<void> {
  made += 1;
  const note: Drafted = {
    id: `${SAVING}${made}`,
    scopeKey: target.scopeKey,
    fileName: target.fileName,
    versionLabel: target.seq > 0 ? `v${target.seq}` : null,
    n: nextNoteNumber(target),
    anchor: input.anchor,
    body: input.body,
    token: "",
    route: { kind: "composer" },
    createdAt: Date.now(),
    sentAt: null,
    status: "draft",
    crop: input.crop,
    home: draftScopeForView(activeView()),
  };
  artifactNotes.update((all) => [...all, note]);
  void input.crop.then((cropDataUrl) => {
    patchNote(note.id, { cropDataUrl });
    persistUnsentDrafts(hostConfig());
  }).catch(() => {});
  await saveNote(note.id);
}

async function saveNote(id: string): Promise<void> {
  if (inFlightSaves.has(id)) return;
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const note = artifactNotes().find((candidate) => candidate.id === id);
  if (!host || !teamId || !note?.crop) return;
  inFlightSaves.add(id);
  patchNote(id, { error: undefined });
  try {
    const cropDataUrl = note.cropDataUrl ?? (await note.crop);
    patchNote(id, { cropDataUrl });
    const cropFileName = formatAnnotationCropFileName(note.fileName, note.n, note.createdAt);
    const file = new File([dataUrlToPngBytes(cropDataUrl) as BlobPart], cropFileName, { type: "image/png" });
    const { key } = await uploadAttachment(host, file, "message");
    const current = artifactNotes().find((candidate) => candidate.id === id);
    if (!current) return;
    const saved = await createArtifactNote(host, teamId, {
      scopeKey: current.scopeKey,
      fileName: current.fileName,
      versionLabel: current.versionLabel,
      n: current.n,
      anchor: current.anchor,
      body: current.body,
      token: artifactNoteToken(current, key),
      route: current.route,
    });
    const latest = artifactNotes().find((candidate) => candidate.id === id);
    if (!latest) return void deleteArtifactNote(host, teamId, saved.id).catch(() => {});
    artifactNotes.update((all) => all.filter((n) => n.id !== saved.id).map((n) => (n.id === id ? { ...saved, body: latest.body, home: latest.home } : n)));
    persistUnsentDrafts(host);
    if (latest.body !== saved.body) await updateArtifactNote(host, teamId, saved.id, latest.body);
  } catch (err) {
    patchNote(id, { error: errorText(err) });
    persistUnsentDrafts(host);
  } finally {
    inFlightSaves.delete(id);
  }
}

export async function changeNote(id: string, body: string): Promise<void> {
  const before = artifactNotes().find((note) => note.id === id)?.body;
  patchNote(id, { body });
  if (id.startsWith(SAVING)) { persistUnsentDrafts(hostConfig()); return; }
  if (before === undefined) return;
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) { patchNote(id, { body: before }); return; }
  enqueueOptimisticMutation(host, { kind: "update-artifact-note", teamId, noteId: id, body });
}

export async function removeNote(id: string): Promise<void> {
  const note = artifactNotes().find((candidate) => candidate.id === id);
  artifactNotes.update((all) => all.filter((candidate) => candidate.id !== id));
  if (id.startsWith(SAVING)) { persistUnsentDrafts(hostConfig()); return; }
  if (!note) return;
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) { artifactNotes.update((all) => [...all, note]); return; }
  enqueueOptimisticMutation(host, { kind: "delete-artifact-note", teamId, noteId: id });
}

export async function flushPendingArtifactNotes(host: HostConfig): Promise<void> {
  if (hostConfig() !== host) return;
  const pending = artifactNotes().filter((note) => note.id.startsWith(SAVING) && typeof note.cropDataUrl === "string" && note.cropDataUrl.length > 0);
  for (const note of pending) {
    if (hostConfig() !== host) return;
    await saveNote(note.id);
  }
}

export function reloadArtifactNotes(host: HostConfig, teamId: string): Promise<void> {
  return loadNotes(host, teamId);
}

export const retryNote = (id: string): Promise<void> => saveNote(id);

export function notesLeft(ids: readonly string[]) {
  batch(() => {
    left.update((before) => [...new Set([...before, ...ids])]);
    annotating.set(null);
  });
}

function restoreNotes(ids: readonly string[]) {
  if (ids.length === 0) return;
  const set = new Set(ids);
  left.update((before) => before.filter((id) => !set.has(id)));
}

export async function openNote(id: string): Promise<void> {
  const note = artifactNotes().find((candidate) => candidate.id === id);
  const host = hostConfig();
  if (!note || !host) return;
  const appTodo = todoOfAppNoteScope(note.scopeKey);
  if (appTodo !== null) {
    batch(() => {
      openTaskApp(appTodo);
      annotating.set(note.scopeKey);
      noteToOpen.set(id);
    });
    return;
  }
  const shows = (attachmentId: string) => {
    const target = noteTargetOf(attachmentId);
    return target !== null && isAbout(note, target);
  };
  const tab = rightTabs().find((candidate) => candidate.outputItem && shows(candidate.outputItem.artifact.attachmentId));
  if (tab?.outputItem) {
    batch(() => {
      activateRightTab(tab.id);
      annotating.set(tab.outputItem!.artifact.attachmentId);
      noteToOpen.set(id);
    });
    return;
  }
  const known = (await filesOf(host, note.scopeKey)).find((file) => file.fileName === note.fileName)?.attachmentId;
  if (!known) return void showToast(t("storePanels.previewFailed"));
  await findNoteTarget(known);
  const ext = note.fileName.split(".").at(-1)?.toLowerCase() ?? "";
  if (/^html?$/.test(ext)) await openArtifact({ id: known, attachmentId: known, fileName: note.fileName, seq: noteTargetOf(known)?.seq ?? 0 });
  else mediaViewer.set({ items: [{ kind: "image", key: known, attachmentId: known, label: note.fileName, mime: `image/${ext === "jpg" ? "jpeg" : ext}` }], index: 0 });
  batch(() => {
    annotating.set(known);
    noteToOpen.set(id);
  });
}
