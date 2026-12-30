import { mkdir, readFile, writeFile } from "fs/promises";
import process from "process";
import { CAPTURE_HANDSHAKE_CONFIG } from "./capture-handshake-config";

export type CapturePhase = "before" | "after" | "single";

export interface CaptureStepRecord {
  stepId: string;
  label: string;
  phase: CapturePhase;
  png: string;
  timestampMs: number;
  byteLength: number;
}

export interface CaptureManifest {
  phase: CapturePhase;
  steps: CaptureStepRecord[];
}

export interface ScreenshotTarget {
  screenshot: (path?: string | null) => Promise<Uint8Array>;
  wait?: (ms: number) => Promise<void> | void;
}

const DEFAULT_POLL_MS = 25;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 45_000;
const DEFAULT_RECORD_STEP_HOLD_MS = 900;
const SAFE_STEP_ID_RE = /^[A-Za-z0-9._-]+$/;
export const HANDSHAKE_REL_DIR = ".cairn-handshake";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

async function waitForMarkerFile(
  path: string,
  pollMs: number,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await fileExists(path)) return;
    await sleep(pollMs);
  }
  throw new Error(`Timed out waiting for capture handshake marker (${label}): ${path}`);
}

export function getCapturePhase(): CapturePhase {
  const raw = (typeof process !== "undefined" ? process.env?.CAIRN_CAPTURE_PHASE ?? "" : "")
    .trim()
    .toLowerCase();
  if (raw === "before" || raw === "after") return raw;
  return "single";
}

export function getHandshakeDir(): string {
  return (typeof process !== "undefined" ? process.env?.CAIRN_CAPTURE_HANDSHAKE_DIR ?? "" : "").trim();
}

export function isRecordMode(): boolean {
  return getHandshakeDir().length > 0;
}

export interface ActiveHandshakeConfig {
  handshakeDir: string;
  phase: CapturePhase;
  shotDir: string;
  stepHoldMs: number;
  nativeRequired: boolean;
}

export async function resolveActiveHandshake(): Promise<ActiveHandshakeConfig | null> {
  const envDir = getHandshakeDir();
  if (envDir) {
    return {
      handshakeDir: envDir,
      phase: getCapturePhase(),
      shotDir: resolveShotDir(),
      stepHoldMs: resolveRecordStepHoldMs(),
      nativeRequired: typeof process !== "undefined" && process.env?.CAIRN_NSH_NATIVE === "1",
    };
  }
  if (CAPTURE_HANDSHAKE_CONFIG) {
    return CAPTURE_HANDSHAKE_CONFIG;
  }
  return null;
}

function resolveShotDir(): string {
  return (
    (typeof process !== "undefined" ? process.env?.CAIRN_SHOT_DIR?.trim() : "") ||
    (typeof process !== "undefined" ? process.env?.NSH_SHOT_DIR?.trim() : "") ||
    "dist/nsh-screenshots"
  );
}

function resolveRecordStepHoldMs(): number {
  const raw = Number(typeof process !== "undefined" ? process.env?.CAIRN_RECORD_STEP_HOLD_MS ?? "" : "");
  if (Number.isFinite(raw) && raw >= 0 && raw <= 10_000) return Math.round(raw);
  return DEFAULT_RECORD_STEP_HOLD_MS;
}

function isHeadlessUnsupportedMessage(msg: string): boolean {
  return (
    msg.includes("real platform") ||
    msg.includes("headless") ||
    msg.includes("draws nothing") ||
    msg.includes("unsupported")
  );
}

function getSafePid(): number {
  if (typeof process === "undefined" || process === null) return 0;
  const pid = Reflect.get(process, "pid");
  return typeof pid === "number" ? pid : 0;
}

export async function waitForRecorderStart(options?: {
  entry?: string;
  pollMs?: number;
  timeoutMs?: number;
  config?: ActiveHandshakeConfig | null;
}): Promise<boolean> {
  const active =
    options?.config !== undefined ? options.config : await resolveActiveHandshake();
  if (!active) return false;
  const hsDir = active.handshakeDir;
  await mkdir(hsDir, { recursive: true });
  await writeFile(
    joinPath(hsDir, "window-ready.json"),
    JSON.stringify({
      entry: options?.entry ?? "",
      pid: getSafePid(),
      phase: active.phase,
      timestampMs: Date.now(),
    }),
  );
  await waitForMarkerFile(
    joinPath(hsDir, "recording-started"),
    options?.pollMs ?? DEFAULT_POLL_MS,
    options?.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    "recording-started",
  );
  return true;
}

export async function signalTestDoneAndWaitRecorderStop(options?: {
  pollMs?: number;
  timeoutMs?: number;
  config?: ActiveHandshakeConfig | null;
}): Promise<boolean> {
  const active =
    options?.config !== undefined ? options.config : await resolveActiveHandshake();
  if (!active) return false;
  const hsDir = active.handshakeDir;
  await mkdir(hsDir, { recursive: true });
  await writeFile(
    joinPath(hsDir, "test-done.json"),
    JSON.stringify({
      pid: getSafePid(),
      phase: active.phase,
      timestampMs: Date.now(),
    }),
  );
  await waitForMarkerFile(
    joinPath(hsDir, "recording-stopped"),
    options?.pollMs ?? DEFAULT_POLL_MS,
    options?.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    "recording-stopped",
  );
  return true;
}

async function appendManifestStep(shotDir: string, step: CaptureStepRecord): Promise<void> {
  const manifestPath = joinPath(shotDir, "capture-manifest.json");
  let manifest: CaptureManifest = { phase: step.phase, steps: [] };
  try {
    const existing = JSON.parse(await readFile(manifestPath, "utf8")) as Partial<CaptureManifest>;
    if (Array.isArray(existing.steps)) {
      manifest = { phase: step.phase, steps: existing.steps };
    }
  } catch {
    // fresh manifest
  }
  const idx = manifest.steps.findIndex((item) => item.stepId === step.stepId);
  if (idx >= 0) {
    manifest.steps[idx] = step;
  } else {
    manifest.steps.push(step);
  }
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
}

export async function captureStep(
  target: ScreenshotTarget,
  stepId: string,
  options?: {
    label?: string;
    settleFrames?: number;
    holdMs?: number;
    config?: ActiveHandshakeConfig | null;
  },
): Promise<CaptureStepRecord | null> {
  const cleanId = stepId.trim();
  if (!cleanId || !SAFE_STEP_ID_RE.test(cleanId)) {
    throw new Error(`Invalid capture stepId "${stepId}". Use only [A-Za-z0-9._-].`);
  }
  const settleFrames = options?.settleFrames ?? 2;
  if (settleFrames > 0) {
    const settleMs = settleFrames * 34;
    if (typeof target.wait === "function") {
      await target.wait(settleMs);
    } else {
      await sleep(settleMs);
    }
  }

  const active =
    options?.config !== undefined ? options.config : await resolveActiveHandshake();
  const shotDir = active?.shotDir ?? resolveShotDir();
  const phase = active?.phase ?? getCapturePhase();
  const pngName = `${cleanId}.png`;
  const pngPath = joinPath(shotDir, pngName);
  const nativeRequired =
    active?.nativeRequired ??
    (typeof process !== "undefined" && process.env?.CAIRN_NSH_NATIVE === "1");

  await mkdir(shotDir, { recursive: true });
  let picture: Uint8Array;
  try {
    picture = await target.screenshot(pngPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!nativeRequired && isHeadlessUnsupportedMessage(msg)) {
      return null;
    }
    throw err;
  }

  const record: CaptureStepRecord = {
    stepId: cleanId,
    label: options?.label ?? cleanId,
    phase,
    png: pngName,
    timestampMs: Date.now(),
    byteLength: picture.byteLength,
  };
  await appendManifestStep(shotDir, record);

  if (active) {
    const holdMs = options?.holdMs ?? active.stepHoldMs;
    if (holdMs > 0) {
      if (typeof target.wait === "function") {
        await target.wait(holdMs);
      } else {
        await sleep(holdMs);
      }
    }
  }
  return record;
}
