import { CAIRN_API_OP_BY_ID } from "../../../../packages/shared/src/protocol/client-api/index";
import type {
  VoiceStatusResponse,
  VoiceSynthesisRequest,
  VoiceTtsStreamEvent,
} from "../../../../packages/shared/src/protocol/voice-wire";
import { nshApiClient } from "./http";
import type { HostConfig } from "./types";

function voiceSpeakPath(teamId: string): string {
  const op = CAIRN_API_OP_BY_ID.get("voice.speak");
  if (!op) throw new Error("Missing voice.speak API operation");
  return op.buildPath({ teamId });
}

export function fetchVoiceStatus(host: HostConfig, teamId: string): Promise<VoiceStatusResponse> {
  return nshApiClient(host).voice.status<VoiceStatusResponse>(teamId);
}

export async function speakReply(
  host: HostConfig,
  teamId: string,
  body: Partial<VoiceSynthesisRequest> & { text: string },
  onEvent: (event: VoiceTtsStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const url = `${host.url.replace(/\/+$/, "")}${voiceSpeakPath(teamId)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${host.token}`,
      Accept: "text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(detail || `HTTP ${res.status}`);
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const raw = await res.text();
    for (const chunk of raw.split(/\r?\n\r?\n/)) {
      const dataLine = chunk
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
        .trim();
      if (!dataLine) continue;
      try {
        onEvent(JSON.parse(dataLine) as VoiceTtsStreamEvent);
      } catch {
      }
    }
    return;
  }
  const decoder = new TextDecoder();
  let buffer = "";
  while (!signal?.aborted) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let splitAt = buffer.indexOf("\n\n");
    while (splitAt !== -1) {
      const block = buffer.slice(0, splitAt);
      buffer = buffer.slice(splitAt + 2);
      const dataLine = block
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
        .trim();
      if (dataLine) {
        try {
          onEvent(JSON.parse(dataLine) as VoiceTtsStreamEvent);
        } catch {
        }
      }
      splitAt = buffer.indexOf("\n\n");
    }
  }
}
