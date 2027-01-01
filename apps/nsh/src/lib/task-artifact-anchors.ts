import type { CairnArtifact } from "../api/types";
import { type MessageFile, pagesNotIn } from "./message-attachments";
import type { TraceItem } from "./work-trace";

export interface AnchoredTaskArtifacts {
  readonly byItemKey: ReadonlyMap<string, readonly MessageFile[]>;
  readonly unanchored: readonly MessageFile[];
}

export interface AnchorTaskArtifactsOptions {
  readonly hasEarlier?: boolean;
  readonly recordsLoading?: boolean;
}

interface TurnBucket {
  anchorKey: string;
  hasAssistant: boolean;
  hasWork: boolean;
  startAt: number | null;
  minSeq: number | null;
}

const TRAILING_SEQ_RE = /-(\d+)$/;

function seqOfItemKey(key: string): number | null {
  const match = TRAILING_SEQ_RE.exec(key);
  if (!match) return null;
  const parsed = Number.parseInt(match[1] ?? "", 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function partitionTurns(items: readonly TraceItem[]): TurnBucket[] {
  const turns: TurnBucket[] = [];
  for (const item of items) {
    const prev = turns.at(-1);
    const startsNew =
      prev === undefined ||
      item.kind === "user" ||
      (item.kind === "work" && prev.hasAssistant);
    const seq = seqOfItemKey(item.key);
    const at = typeof item.at === "number" && Number.isFinite(item.at) ? item.at : null;
    if (startsNew) {
      turns.push({
        anchorKey: item.key,
        hasAssistant: item.kind === "assistant",
        hasWork: item.kind === "work",
        startAt: at,
        minSeq: seq,
      });
      continue;
    }
    if (at !== null && (prev.startAt === null || at < prev.startAt)) prev.startAt = at;
    if (seq !== null && (prev.minSeq === null || seq < prev.minSeq)) prev.minSeq = seq;
    if (item.kind === "assistant") {
      prev.anchorKey = item.key;
      prev.hasAssistant = true;
    } else if (item.kind === "work" && !prev.hasAssistant) {
      prev.anchorKey = item.key;
      prev.hasWork = true;
    } else if (!prev.hasAssistant && !prev.hasWork) {
      prev.anchorKey = item.key;
    }
  }
  return turns;
}

function pickTurnIndex(
  turns: readonly TurnBucket[],
  artifact: CairnArtifact,
  hasTurnAt: boolean,
  hasTurnSeq: boolean,
): number {
  if (typeof artifact.createdAt === "number" && Number.isFinite(artifact.createdAt) && hasTurnAt) {
    let chosen = 0;
    for (let i = 0; i < turns.length; i += 1) {
      const startAt = turns[i]!.startAt;
      if (startAt !== null && startAt <= artifact.createdAt) chosen = i;
    }
    return chosen;
  }
  if (hasTurnSeq) {
    let chosen = 0;
    for (let i = 0; i < turns.length; i += 1) {
      const minSeq = turns[i]!.minSeq;
      if (minSeq !== null && minSeq <= artifact.seq) chosen = i;
    }
    return chosen;
  }
  return Math.min(Math.max(0, artifact.seq - 1), turns.length - 1);
}

function isBeforeLoadedWindow(
  turns: readonly TurnBucket[],
  artifact: CairnArtifact,
  hasTurnAt: boolean,
  hasTurnSeq: boolean,
): boolean {
  if (typeof artifact.createdAt === "number" && Number.isFinite(artifact.createdAt) && hasTurnAt) {
    let earliestAt: number | null = null;
    for (const turn of turns) {
      if (turn.startAt !== null && (earliestAt === null || turn.startAt < earliestAt)) earliestAt = turn.startAt;
    }
    return earliestAt !== null && artifact.createdAt < earliestAt;
  }
  if (hasTurnSeq) {
    let earliestSeq: number | null = null;
    for (const turn of turns) {
      if (turn.minSeq !== null && (earliestSeq === null || turn.minSeq < earliestSeq)) earliestSeq = turn.minSeq;
    }
    return earliestSeq !== null && artifact.seq < earliestSeq;
  }
  return false;
}

export function anchorTaskArtifacts(
  items: readonly TraceItem[],
  artifacts: readonly CairnArtifact[],
  replies: readonly string[],
  options?: AnchorTaskArtifactsOptions,
): AnchoredTaskArtifacts {
  const unembedded = pagesNotIn(artifacts, replies);
  if (unembedded.length === 0) return { byItemKey: new Map(), unanchored: [] };

  const byAttachmentId = new Map(artifacts.map((artifact) => [artifact.attachmentId, artifact]));
  const paired = unembedded
    .map((file) => ({ file, artifact: byAttachmentId.get(file.attachmentId)! }))
    .filter((entry) => entry.artifact !== undefined)
    .sort(
      (a, b) =>
        a.artifact.seq - b.artifact.seq ||
        (a.artifact.createdAt ?? 0) - (b.artifact.createdAt ?? 0) ||
        a.file.attachmentId.localeCompare(b.file.attachmentId),
    );

  const hasEarlier = Boolean(options?.hasEarlier);
  if (items.length === 0) {
    if (options?.recordsLoading || hasEarlier) return { byItemKey: new Map(), unanchored: [] };
    return { byItemKey: new Map(), unanchored: paired.map((entry) => entry.file) };
  }

  const turns = partitionTurns(items);
  const hasTurnAt = turns.some((turn) => turn.startAt !== null);
  const hasTurnSeq = turns.some((turn) => turn.minSeq !== null);
  const byItemKey = new Map<string, MessageFile[]>();

  for (const { file, artifact } of paired) {
    if (hasEarlier && isBeforeLoadedWindow(turns, artifact, hasTurnAt, hasTurnSeq)) continue;
    const turnIdx = pickTurnIndex(turns, artifact, hasTurnAt, hasTurnSeq);
    const key = turns[turnIdx]!.anchorKey;
    const list = byItemKey.get(key);
    if (list) list.push(file);
    else byItemKey.set(key, [file]);
  }

  return { byItemKey, unanchored: [] };
}
