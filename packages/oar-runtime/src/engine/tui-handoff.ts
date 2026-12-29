import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import type { OarStreamRecordPump } from '../record-pump.js';
import type { OarStreamRecordPart } from '../stream-mapper.js';

export type GuiTuiHandoffState = 'OAR_ACTIVE' | 'HANDOFF_DRAINING' | 'TUI_ACTIVE';
export type TuiResumeRuntime = 'claude-code' | 'codex' | 'pi';

export interface TuiResumeCommand {
  command: string;
  args: string[];
}

export interface TuiLaunchSpec {
  cairnSessionId: string;
  worktreePath: string;
  env: Record<string, string | null | undefined>;
  command: string;
  args: string[];
  transcriptPath?: string;
  startByteOffset: number;
}

export interface HandoffSessionRecord {
  cairnSessionId: string;
  state: GuiTuiHandoffState;
  launchSpec: TuiLaunchSpec | null;
}

export function buildTuiResumeCommand(params: {
  runtime: TuiResumeRuntime;
  runtimeSessionId: string;
  sessionFile?: string;
}): TuiResumeCommand {
  switch (params.runtime) {
    case 'claude-code':
      return { command: 'claude', args: ['--resume', params.runtimeSessionId] };
    case 'codex':
      return { command: 'codex', args: ['resume', params.runtimeSessionId] };
    case 'pi':
      return { command: 'pi', args: ['--session', params.sessionFile ?? params.runtimeSessionId] };
  }
}

function extractText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part === 'object' && part !== null && 'text' in part) {
          const txt = (part as { text?: unknown }).text;
          return typeof txt === 'string' ? txt : '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function parseJsonlEntryToRecordPart(entry: Record<string, unknown>): OarStreamRecordPart | null {
  const at = typeof entry.timestamp === 'number' ? entry.timestamp : Date.now();
  const type = typeof entry.type === 'string' ? entry.type : '';
  const role = typeof entry.role === 'string' ? entry.role : '';
  const message =
    typeof entry.message === 'object' && entry.message !== null
      ? (entry.message as Record<string, unknown>)
      : null;
  const msgRole = message && typeof message.role === 'string' ? message.role : role;
  const text = extractText(
    message?.content ?? entry.content ?? entry.text ?? entry.delta ?? '',
  ).trim();

  if (type === 'user' || msgRole === 'user') {
    if (!text) return null;
    return { at, kind: 'user', payload: { text } };
  }
  if (type === 'assistant' || msgRole === 'assistant') {
    if (!text) return null;
    return { at, kind: 'assistant', payload: { text } };
  }
  if (type === 'tool_use' || type === 'tool_call') {
    const toolName =
      typeof entry.name === 'string'
        ? entry.name
        : typeof entry.toolName === 'string'
          ? entry.toolName
          : 'tool';
    return {
      at,
      kind: 'tool',
      payload: {
        phase: 'call',
        callId: typeof entry.id === 'string' ? entry.id : `tui-${at}`,
        toolName,
        input: (entry.input as Record<string, unknown> | undefined) ?? {},
      },
    };
  }
  if (type === 'tool_result') {
    return {
      at,
      kind: 'tool',
      payload: {
        phase: 'result',
        callId: typeof entry.tool_use_id === 'string' ? entry.tool_use_id : `tui-${at}`,
        output: text || JSON.stringify(entry.output ?? entry.content ?? ''),
        isError: entry.is_error === true || entry.isError === true,
      },
    };
  }
  if (!text) return null;
  return { at, kind: 'assistant', payload: { text } };
}

/**
 * Incrementally read newly appended complete JSONL lines from a native CLI
 * transcript starting at `fromByteOffset`, returning `OarStreamRecordPart[]`
 * and the new byte offset for the next sync.
 */
export function readIncrementalJsonlRecords(
  transcriptPath: string,
  fromByteOffset: number,
): { records: OarStreamRecordPart[]; nextByteOffset: number } {
  if (!existsSync(transcriptPath)) {
    return { records: [], nextByteOffset: Math.max(0, fromByteOffset) };
  }
  const size = statSync(transcriptPath).size;
  const start = Math.max(0, Math.min(fromByteOffset, size));
  if (size <= start) {
    return { records: [], nextByteOffset: start };
  }

  const fd = openSync(transcriptPath, 'r');
  let buffer: Buffer;
  try {
    buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, size - start, start);
  } finally {
    closeSync(fd);
  }

  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    return { records: [], nextByteOffset: start };
  }

  const completeSlice = buffer.subarray(0, lastNewline + 1).toString('utf8');
  const records: OarStreamRecordPart[] = [];
  for (const line of completeSlice.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const part = parseJsonlEntryToRecordPart(parsed as Record<string, unknown>);
      if (part !== null) records.push(part);
    } catch {
      // Ignore malformed/partial lines safely.
    }
  }

  return {
    records,
    nextByteOffset: start + lastNewline + 1,
  };
}

/**
 * Per-`cairnSessionId` exclusive GUI ⇄ TUI handoff state machine:
 * `OAR_ACTIVE -> HANDOFF_DRAINING -> TUI_ACTIVE -> OAR_ACTIVE`.
 */
interface HandoffSessionEntry {
  record: HandoffSessionRecord;
  drainToken: number | null;
  drainedReady: boolean;
  completing: Promise<{ syncedCount: number; nextByteOffset: number; state: 'OAR_ACTIVE' }> | null;
}

export class GuiTuiHandoffCoordinator {
  private readonly sessions = new Map<string, HandoffSessionEntry>();
  private nextDrainToken = 0;

  getState(cairnSessionId: string): GuiTuiHandoffState {
    return this.sessions.get(cairnSessionId)?.record.state ?? 'OAR_ACTIVE';
  }

  getLaunchSpec(cairnSessionId: string): TuiLaunchSpec | null {
    return this.sessions.get(cairnSessionId)?.record.launchSpec ?? null;
  }

  isComposerLocked(cairnSessionId: string): boolean {
    return this.getState(cairnSessionId) !== 'OAR_ACTIVE';
  }

  async beginHandoffToTui(
    cairnSessionId: string,
    opts: {
      isTurnActive: () => boolean;
      drainTurn?: () => Promise<void>;
      confirmAbort?: () => Promise<boolean> | boolean;
      abortTurn?: () => Promise<void> | void;
    },
  ): Promise<
    | { ok: true; state: 'HANDOFF_DRAINING' }
    | { ok: false; state: GuiTuiHandoffState; reason: string }
  > {
    const current = this.getState(cairnSessionId);
    if (current !== 'OAR_ACTIVE') {
      return { ok: false, state: current, reason: `cannot_begin_from_${current}` };
    }
    const token = ++this.nextDrainToken;
    const entry: HandoffSessionEntry = {
      record: { cairnSessionId, state: 'HANDOFF_DRAINING', launchSpec: null },
      drainToken: token,
      drainedReady: false,
      completing: null,
    };
    this.sessions.set(cairnSessionId, entry);

    const rollbackIfOwned = () => {
      const live = this.sessions.get(cairnSessionId);
      if (live === entry && live.drainToken === token && live.record.state === 'HANDOFF_DRAINING') {
        this.sessions.set(cairnSessionId, {
          record: { cairnSessionId, state: 'OAR_ACTIVE', launchSpec: null },
          drainToken: null,
          drainedReady: false,
          completing: null,
        });
      }
    };

    try {
      if (opts.isTurnActive()) await opts.drainTurn?.();
      if (opts.isTurnActive()) {
        const confirmed = (await opts.confirmAbort?.()) ?? false;
        if (!confirmed) {
          rollbackIfOwned();
          return { ok: false, state: 'OAR_ACTIVE', reason: 'aborted_by_user' };
        }
        await opts.abortTurn?.();
      }
    } catch (err) {
      rollbackIfOwned();
      throw err;
    }

    const live = this.sessions.get(cairnSessionId);
    if (live === entry && live.drainToken === token && live.record.state === 'HANDOFF_DRAINING') {
      live.drainedReady = true;
      live.drainToken = null;
    }
    return { ok: true, state: 'HANDOFF_DRAINING' };
  }

  activateTui(
    cairnSessionId: string,
    params: {
      worktreePath: string;
      env: Record<string, string | null | undefined>;
      runtime: TuiResumeRuntime;
      runtimeSessionId: string;
      sessionFile?: string;
      transcriptPath?: string;
    },
  ): TuiLaunchSpec {
    const entry = this.sessions.get(cairnSessionId);
    const current = entry?.record.state ?? 'OAR_ACTIVE';
    if (current !== 'HANDOFF_DRAINING') {
      throw new Error(`Cannot activate TUI for ${cairnSessionId} from state ${current}`);
    }
    if (!entry?.drainedReady) {
      throw new Error(
        `Cannot activate TUI for ${cairnSessionId} while handoff drain is still in progress`,
      );
    }
    const cmd = buildTuiResumeCommand({
      runtime: params.runtime,
      runtimeSessionId: params.runtimeSessionId,
      ...(params.sessionFile !== undefined ? { sessionFile: params.sessionFile } : {}),
    });
    const startByteOffset =
      params.transcriptPath && existsSync(params.transcriptPath)
        ? statSync(params.transcriptPath).size
        : 0;
    const launchSpec: TuiLaunchSpec = {
      cairnSessionId,
      worktreePath: params.worktreePath,
      env: params.env,
      command: cmd.command,
      args: cmd.args,
      ...(params.transcriptPath !== undefined ? { transcriptPath: params.transcriptPath } : {}),
      startByteOffset,
    };
    this.sessions.set(cairnSessionId, {
      record: { cairnSessionId, state: 'TUI_ACTIVE', launchSpec },
      drainToken: null,
      drainedReady: false,
      completing: null,
    });
    return launchSpec;
  }

  async completeTuiHandoff(
    cairnSessionId: string,
    params: { pump: OarStreamRecordPump },
  ): Promise<{ syncedCount: number; nextByteOffset: number; state: 'OAR_ACTIVE' }> {
    const entry = this.sessions.get(cairnSessionId);
    if (entry?.completing != null) return entry.completing;
    if (entry?.record.state !== 'TUI_ACTIVE') {
      throw new Error(
        `Cannot complete TUI handoff for ${cairnSessionId} from state ${entry?.record.state ?? 'OAR_ACTIVE'}`,
      );
    }
    const launchSpec = entry.record.launchSpec;
    const run = (async () => {
      let syncedCount = 0;
      let nextByteOffset = launchSpec?.startByteOffset ?? 0;
      if (launchSpec?.transcriptPath) {
        const sync = readIncrementalJsonlRecords(
          launchSpec.transcriptPath,
          launchSpec.startByteOffset,
        );
        nextByteOffset = sync.nextByteOffset;
        if (sync.records.length > 0) {
          params.pump.enqueue(sync.records);
          launchSpec.startByteOffset = nextByteOffset;
          await params.pump.waitForIdle();
          syncedCount = sync.records.length;
        }
      }
      this.sessions.set(cairnSessionId, {
        record: { cairnSessionId, state: 'OAR_ACTIVE', launchSpec: null },
        drainToken: null,
        drainedReady: false,
        completing: null,
      });
      return { syncedCount, nextByteOffset, state: 'OAR_ACTIVE' as const };
    })();
    entry.completing = run;
    try {
      return await run;
    } finally {
      if (this.sessions.get(cairnSessionId) === entry) entry.completing = null;
    }
  }
}
