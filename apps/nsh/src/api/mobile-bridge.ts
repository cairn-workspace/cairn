import type { MobileControlHolder, MobileDeviceTarget } from "../lib/mobile-device";
import type { HostConfig } from "./types";

export type MobileDeviceKind = "ios-device" | "ios-simulator" | "android-device" | "android-emulator";

export interface MobileControlLockState {
  holder: MobileControlHolder | null;
  holderId: string | null;
  fence: number;
  acquiredAt: number | null;
}

export interface MobileSessionInfo {
  sessionId: string;
  teamId: string;
  machineId: string;
  deviceId: string;
  deviceKind: MobileDeviceKind;
  backend: string;
  lock: MobileControlLockState;
  lastFrameSeq: number;
}

export interface MobileStreamFrame {
  sessionId: string;
  seq: number;
  codec: "h264" | "jpeg" | "png";
  width: number;
  height: number;
  timestampMs: number;
  keyframe: boolean;
  dataBase64: string;
}

export type MobileInputCommand =
  | { kind: "tap"; x: number; y: number }
  | { kind: "swipe"; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number }
  | { kind: "text"; text: string }
  | { kind: "home" }
  | { kind: "back" }
  | { kind: "screenshot" };

export interface MobileControlResult {
  ok: boolean;
  reason?: string;
  state: MobileControlLockState;
}

export function mobileDeviceKindFor(device: Pick<MobileDeviceTarget, "os" | "isSimulator">): MobileDeviceKind {
  if (device.os === "ios") return device.isSimulator ? "ios-simulator" : "ios-device";
  return device.isSimulator ? "android-emulator" : "android-device";
}

export function frameToDataUri(frame: Pick<MobileStreamFrame, "codec" | "dataBase64">): string | null {
  if (frame.codec === "png") return `data:image/png;base64,${frame.dataBase64}`;
  if (frame.codec === "jpeg") return `data:image/jpeg;base64,${frame.dataBase64}`;
  return null;
}

export async function openMobileSession(
  host: HostConfig,
  input: { machineId: string; deviceId: string; deviceKind: MobileDeviceKind },
): Promise<MobileSessionInfo> {
  const url = `${host.url.replace(/\/+$/, "")}/api/mobile/sessions`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as MobileSessionInfo;
}

export async function closeMobileSession(host: HostConfig, sessionId: string): Promise<void> {
  const url = `${host.url.replace(/\/+$/, "")}/api/mobile/sessions/${encodeURIComponent(sessionId)}`;
  await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${host.token}` },
  }).catch(() => undefined);
}

export async function acquireMobileControl(
  host: HostConfig,
  sessionId: string,
  holder: MobileControlHolder,
  holderId: string,
  forceTakeover?: boolean,
): Promise<MobileControlResult> {
  const url = `${host.url.replace(/\/+$/, "")}/api/mobile/sessions/${encodeURIComponent(sessionId)}/control`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ holder, holderId, ...(forceTakeover ? { forceTakeover: true } : {}) }),
  });
  const body = (await res.json().catch(() => null)) as MobileControlResult | null;
  if (body && typeof body.ok === "boolean") return body;
  return { ok: res.ok, state: { holder: null, holderId: null, fence: 0, acquiredAt: null } };
}

export async function releaseMobileControl(
  host: HostConfig,
  sessionId: string,
  holder: MobileControlHolder,
  holderId: string,
): Promise<void> {
  const url = `${host.url.replace(/\/+$/, "")}/api/mobile/sessions/${encodeURIComponent(sessionId)}/control`;
  await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ holder, holderId }),
  }).catch(() => undefined);
}

export async function sendMobileInput(
  host: HostConfig,
  sessionId: string,
  holder: MobileControlHolder,
  holderId: string,
  command: MobileInputCommand,
): Promise<MobileControlResult> {
  const url = `${host.url.replace(/\/+$/, "")}/api/mobile/sessions/${encodeURIComponent(sessionId)}/input`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ holder, holderId, command }),
  });
  const body = (await res.json().catch(() => null)) as MobileControlResult | null;
  if (body && typeof body.ok === "boolean") return body;
  return { ok: res.ok, state: { holder: null, holderId: null, fence: 0, acquiredAt: null } };
}

function parseSseFrames(raw: string, onFrame: (frame: MobileStreamFrame) => void): void {
  for (const chunk of raw.split(/\r?\n\r?\n/)) {
    const dataLine = chunk
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim();
    if (!dataLine) continue;
    try {
      const parsed = JSON.parse(dataLine) as MobileStreamFrame;
      if (parsed && typeof parsed.dataBase64 === "string" && parsed.dataBase64.length > 0) {
        onFrame(parsed);
      }
    } catch {
    }
  }
}

export async function streamMobileFrames(
  host: HostConfig,
  sessionId: string,
  opts: { holder: MobileControlHolder; holderId: string },
  onFrame: (frame: MobileStreamFrame) => void,
  signal?: AbortSignal,
): Promise<void> {
  const params = new URLSearchParams({ holder: opts.holder, holderId: opts.holderId });
  const url = `${host.url.replace(/\/+$/, "")}/api/mobile/sessions/${encodeURIComponent(sessionId)}/stream?${params.toString()}`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${host.token}`, Accept: "text/event-stream" },
    signal,
  });
  if (!res.ok) return;
  const reader = res.body?.getReader();
  if (!reader) {
    const raw = await res.text();
    parseSseFrames(raw, onFrame);
    return;
  }
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let splitAt = buffer.indexOf("\n\n");
      while (splitAt !== -1) {
        const block = buffer.slice(0, splitAt);
        buffer = buffer.slice(splitAt + 2);
        parseSseFrames(block, onFrame);
        splitAt = buffer.indexOf("\n\n");
      }
    }
    if (buffer.trim()) parseSseFrames(buffer, onFrame);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
