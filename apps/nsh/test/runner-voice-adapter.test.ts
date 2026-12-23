import { expect, test } from "nsh/test";
import { isNoCapableRunnerError, requestError } from "../src/lib/request-error";
import { parseRunnerFrame, runnerTranscribeWsUrl, selectTranscribeRunner, voiceEngineItems } from "../src/lib/voice-input";

test("selectTranscribeRunner picks online capable runners preferring streaming", () => {
  expect(
    selectTranscribeRunner([
      {
        id: "off",
        name: "Offline",
        online: false,
        capabilities: { transcribe: { supported: true, available: true, streaming: true } },
      },
      {
        id: "batch",
        name: "Batch-Runner",
        online: true,
        capabilities: { transcribe: { supported: true, available: true, streaming: false } },
      },
      {
        id: "stream",
        name: "Studio-Mac",
        online: true,
        capabilities: {
          computerName: "Studio-Mac",
          transcribe: { supported: true, available: true, streaming: true, model: "qwen3-asr-0.6b" },
        },
      },
    ]),
  ).toEqual({
    id: "stream",
    displayName: "Studio-Mac",
    model: "qwen3-asr-0.6b",
  });
  expect(
    selectTranscribeRunner([
      {
        id: "plain",
        name: "Linux",
        online: true,
        capabilities: {},
      },
    ]),
  ).toBeNull();
});

test("parseRunnerFrame handles ready, partial, final, error, and invalid frames", () => {
  expect(parseRunnerFrame('{"type":"ready"}')).toEqual({ type: "ready" });
  expect(parseRunnerFrame('{"type":"partial","stable":"帮我把","tentative":" Cairn Control"}')).toEqual({
    type: "partial",
    stable: "帮我把",
    tentative: " Cairn Control",
  });
  expect(parseRunnerFrame('{"type":"final","text":"帮我把 Cairn Control 合入 main"}')).toEqual({
    type: "final",
    text: "帮我把 Cairn Control 合入 main",
  });
  expect(parseRunnerFrame('{"type":"error","code":"busy","message":"busy"}')).toEqual({
    type: "error",
    code: "busy",
    message: "busy",
  });
  expect(parseRunnerFrame("not json")).toBeNull();
});

test("requestError preserves structured code and fallback for HTTP 503 no_capable_runner", () => {
  const err = requestError(
    503,
    JSON.stringify({
      error: "No online runner supports voice transcription",
      code: "no_capable_runner",
      fallback: "system-speech",
    }),
  );
  expect(isNoCapableRunnerError(err)).toBe(true);
  expect(isNoCapableRunnerError(requestError(500, '{"code":"failed"}'))).toBe(false);
  expect(runnerTranscribeWsUrl({ id: "h", name: "Local", url: "http://example.local:8787/", token: "t", source: "local-config" }, "/api/teams/t1/transcriptions/ws/abc")).toBe(
    "ws://example.local:8787/api/teams/t1/transcriptions/ws/abc",
  );
});

test("an engine no computer has installed is listed but cannot be chosen", () => {
  const items = voiceEngineItems([]);
  expect(items.map((item) => item.disabled)).toEqual([false, true, true, false]);
  const withQwen = [{ id: "m1", online: true, capabilities: { transcribe: { supported: true, available: true, model: "Qwen3-ASR-0.6B" } } }] as never;
  expect(voiceEngineItems(withQwen).map((item) => item.disabled)).toEqual([false, false, true, false]);
});
