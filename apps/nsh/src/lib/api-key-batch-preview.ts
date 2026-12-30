import {
  type ApiKeyBatchInvalidReason,
  type BatchImportApiKeyStatus,
  type ParsedApiKeyLine,
  parseApiKeyBatchText,
} from "../../../../packages/shared/src/models/api-key-batch";

export interface BatchPreviewLine extends ParsedApiKeyLine {
  maskedKey: string;
}

export interface BatchPreviewSummary {
  total: number;
  ready: number;
  invalid: number;
  lines: BatchPreviewLine[];
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 10) return "••••";
  return `${trimmed.slice(0, 7)}…${trimmed.slice(-4)}`;
}

export function summarizeBatchPreview(rawText: string): BatchPreviewSummary {
  const parsed = parseApiKeyBatchText(rawText);
  const lines: BatchPreviewLine[] = parsed.map((entry) => ({
    ...entry,
    maskedKey: maskApiKey(entry.apiKey),
  }));
  let ready = 0;
  let invalid = 0;
  for (const line of lines) {
    if (line.invalidReason) invalid += 1;
    else ready += 1;
  }
  return { total: lines.length, ready, invalid, lines };
}

export function batchResultTone(status: BatchImportApiKeyStatus): "done" | "waiting" | "error" {
  if (status === "added") return "done";
  if (status === "duplicate") return "waiting";
  return "error";
}

export function batchStatusLabelKey(
  status: BatchImportApiKeyStatus,
): "providerChoices.batch.status.added" | "providerChoices.batch.status.duplicate" | "providerChoices.batch.status.invalid" {
  if (status === "added") return "providerChoices.batch.status.added";
  if (status === "duplicate") return "providerChoices.batch.status.duplicate";
  return "providerChoices.batch.status.invalid";
}

export function batchInvalidReasonKey(
  reason: ApiKeyBatchInvalidReason,
):
  | "providerChoices.batch.reason.emptyKey"
  | "providerChoices.batch.reason.placeholderKey"
  | "providerChoices.batch.reason.malformedKey"
  | "providerChoices.batch.reason.unknownVendor" {
  switch (reason) {
    case "empty-key":
      return "providerChoices.batch.reason.emptyKey";
    case "placeholder-key":
      return "providerChoices.batch.reason.placeholderKey";
    case "malformed-key":
      return "providerChoices.batch.reason.malformedKey";
    case "unknown-vendor":
      return "providerChoices.batch.reason.unknownVendor";
  }
}
