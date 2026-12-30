import { z } from 'zod';
import { epochMs } from './common.js';
import {
  GIT_RECEIPT_MAX_FILES,
  gitReceiptOfStreamPayload,
  gitReceiptSchema,
  streamReadResponseSchema,
} from './stream.js';

export const streamSummarySchema = z.object({
  throughSeq: z.number().int().min(0),
  gitReceipt: z.object({ receipt: gitReceiptSchema, at: epochMs }).nullable(),
  subagentPaths: z.array(z.array(z.string().min(1)).min(1)),
  editedFiles: z.array(z.string().min(1)).max(GIT_RECEIPT_MAX_FILES),
});
export type StreamSummary = z.infer<typeof streamSummarySchema>;

export const oarSessionRecordsResponseSchema = streamReadResponseSchema.extend({
  summary: streamSummarySchema,
});
export type OarSessionRecordsResponse = z.infer<typeof oarSessionRecordsResponseSchema>;

export const EMPTY_STREAM_SUMMARY: StreamSummary = {
  throughSeq: 0,
  gitReceipt: null,
  subagentPaths: [],
  editedFiles: [],
};

const FILE_EDIT_TOOL =
  /^(?:write|edit|multiedit|multi_edit|replace_file_content|write_to_file|apply_patch)$/i;
const EDITED_PATH_KEYS = ['file_path', 'filePath', 'path', 'TargetFile'] as const;

function plainObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function trimmedText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function agentPathOf(payload: Record<string, unknown>): string[] | null {
  const raw = payload.agentPath;
  if (!Array.isArray(raw)) return null;
  const path = raw.map(trimmedText).filter((part): part is string => part !== null);
  return path.length === 0 ? null : path;
}

function editedPathOf(payload: Record<string, unknown>): string | null {
  const name = trimmedText(payload.name);
  if (name === null || !FILE_EDIT_TOOL.test(name)) return null;
  const input = plainObject(payload.input);
  if (input === null) return null;
  for (const key of EDITED_PATH_KEYS) {
    const path = trimmedText(input[key]);
    if (path !== null) return path;
  }
  return null;
}

function samePath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

export function foldStreamSummary(
  summary: StreamSummary,
  records: readonly { globalSeq: number; kind: string; payload: unknown; at: number }[],
): StreamSummary {
  let { throughSeq, gitReceipt, subagentPaths, editedFiles } = summary;
  let editedSeen: Set<string> | null = null;
  for (const record of records) {
    if (record.globalSeq <= throughSeq) continue;
    throughSeq = record.globalSeq;
    const payload = plainObject(record.payload);
    if (payload === null) continue;
    const agentPath = agentPathOf(payload);
    if (agentPath !== null && !subagentPaths.some((known) => samePath(known, agentPath))) {
      subagentPaths = [...subagentPaths, agentPath];
    }
    if (record.kind !== 'tool') continue;
    const receipt = gitReceiptOfStreamPayload(payload);
    if (receipt !== null) {
      gitReceipt = { receipt, at: record.at };
      continue;
    }
    const edited = editedPathOf(payload);
    if (edited === null) continue;
    editedSeen ??= new Set(summary.editedFiles);
    if (editedSeen.has(edited) || editedSeen.size >= GIT_RECEIPT_MAX_FILES) continue;
    if (editedFiles === summary.editedFiles) editedFiles = [...editedFiles];
    editedSeen.add(edited);
    editedFiles.push(edited);
  }
  if (throughSeq === summary.throughSeq) return summary;
  return { throughSeq, gitReceipt, subagentPaths, editedFiles };
}
