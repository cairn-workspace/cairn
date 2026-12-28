import { expect, test } from "nsh/test";
import { enUSProviders } from "../src/i18n/en-US/providers";
import { zhCNProviders } from "../src/i18n/zh-CN/providers";
import {
  batchResultTone,
  maskApiKey,
  summarizeBatchPreview,
} from "../src/lib/api-key-batch-preview";

test("summarizeBatchPreview detects .env and raw keys with masked previews", () => {
  const raw = [
    "# comment line",
    "ANTHROPIC_API_KEY=sk-ant-aaaaaaaaaaaa7890",
    "export OPENAI_API_KEY=\"sk-proj-aaaaaaaaaaaa7890\"",
    "gsk_aaaaaaaaaaaa7890",
    "CUSTOM_KEY=your-api-key-here",
    "MY_UNKNOWN_KEY=aaaaaaaaaaaaaaaa1111",
  ].join("\n");

  const preview = summarizeBatchPreview(raw);
  expect(preview.total).toBe(5);
  expect(preview.ready).toBe(3);
  expect(preview.invalid).toBe(2);
  expect(preview.lines[0]?.vendor).toBe("anthropic");
  expect(preview.lines[0]?.envKey).toBe("ANTHROPIC_API_KEY");
  expect(preview.lines[0]?.maskedKey).toBe("sk-ant-…7890");
  expect(preview.lines[1]?.vendor).toBe("openai");
  expect(preview.lines[2]?.vendor).toBe("groq");
  expect(preview.lines[3]?.invalidReason).toBe("placeholder-key");
  expect(preview.lines[4]?.invalidReason).toBe("unknown-vendor");
});

test("maskApiKey hides secret middle characters", () => {
  expect(maskApiKey("sk-ant-aaaaaaaaaaaa7890")).toBe("sk-ant-…7890");
  expect(maskApiKey("short")).toBe("••••");
  expect(maskApiKey("")).toBe("");
});

test("batchResultTone maps added, duplicate, and invalid statuses to UI tones", () => {
  expect(batchResultTone("added")).toBe("done");
  expect(batchResultTone("duplicate")).toBe("waiting");
  expect(batchResultTone("invalid")).toBe("error");
});

test("EN and ZH-CN provider dictionaries contain batch import keys", () => {
  const required = [
    "providerChoices.apiMode.single",
    "providerChoices.apiMode.batch",
    "providerChoices.batch.placeholder",
    "providerChoices.batch.validateLabel",
    "providerChoices.batch.submit",
    "providerChoices.batch.submitCount",
    "providerChoices.batch.done",
    "providerChoices.batch.pasteMore",
    "providerChoices.batch.previewSummary",
    "providerChoices.batch.resultSummary",
    "providerChoices.batch.status.added",
    "providerChoices.batch.status.duplicate",
    "providerChoices.batch.status.invalid",
    "providerChoices.batch.unknownVendor",
    "providerChoices.batch.reason.emptyKey",
    "providerChoices.batch.reason.placeholderKey",
    "providerChoices.batch.reason.malformedKey",
    "providerChoices.batch.reason.unknownVendor",
    "providerChoices.batch.footerHint",
  ] as const;

  for (const key of required) {
    expect((enUSProviders as Record<string, string>)[key]?.length).toBeGreaterThan(0);
    expect((zhCNProviders as Record<string, string>)[key]?.length).toBeGreaterThan(0);
  }
});
