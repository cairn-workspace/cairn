import { expect, test } from "nsh/test";
import { isNoCapableRunnerError, requestError } from "../src/lib/request-error";
import { parseRunnerFrame, runnerTranscribeWsUrl, speechModelInUse, voiceEngineItems } from "../src/lib/voice-input";

const model = (id: string, state: "ready" | "absent" | "downloading") => ({
  id,
  label: id,
  sizeBytes: 1,
  languages: 30,
  vocabulary: true,
  state,
});
const machine = (id: string, online: boolean, ...models: ReturnType<typeof model>[]) => ({
  id,
  name: id,
  online,
  capabilities: { transcribe: { supported: true as const, models } },
});

test("the chosen model is used once it is ready, and until then the best one there is", () => {
  const machines = [
    machine("off", false, model("whisper", "ready")),
    machine("mini", true, model("qwen3", "ready"), model("whisper", "downloading")),
    machine("studio", true, model("qwen3", "absent"), model("sense", "ready")),
  ];
  const used = (engine: string) => {
    const found = speechModelInUse(machines, engine);
    return found && `${found.machineId}/${found.model.id}`;
  };
  expect(used("auto")).toBe("mini/qwen3");
  expect(used("sense")).toBe("studio/sense");
  expect(used("whisper")).toBe("mini/qwen3");
  expect(used("system")).toBeNull();
  expect(speechModelInUse([machine("mini", true, model("qwen3", "absent"))], "auto")).toBeNull();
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

test("the microphone menu lists only engines that can be used now", () => {
  const labels = (machines: Parameters<typeof voiceEngineItems>[0]) => voiceEngineItems(machines).map((item) => item.label);
  expect(labels([])).toEqual(["系统自带"]);
  expect(labels([machine("mini", true, model("qwen3", "ready"), model("whisper", "absent"))])).toEqual(["qwen3", "系统自带"]);
});
