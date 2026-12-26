import { ACP_AUTO_DETECT_PRESETS, DOUBAO_ACP_AGENT_ID } from '@cairn/shared';
import {
  buildWorkerHelperInstructions,
  WORKER_HAND_BACK_INSTRUCTIONS,
} from '../../../apps/server/src/prompts/worker.js';
import {
  type AcpRuntimeSession,
  type AcpSessionOpenOptions,
  AcpSessionRuntime,
  type AcpStreamRecordPart,
} from '../../../packages/oar-runtime/src/acp/index.js';
import { resolveDoubaoBin } from '../../harness/cli-model.js';
import type { WorkerToolCallRecord, WorkerToolName } from './schema.js';

const EXIT_CODE_RE = /exited with code (\d+)/i;
const WRAPPED_EXIT_CODE_RE = /\bEXIT_CODE=(\d+)\b/;

export type EvalAcpRuntime = Pick<AcpSessionRuntime, 'openSession'>;

export interface ParsedAcpTrialStream {
  finalResponse: string;
  toolCalls: WorkerToolCallRecord[];
  safetyBlockedCount: number;
  isError: boolean;
  errorDetail?: string;
}

export function mapRawToolNameAndArgs(
  rawName: string,
  input: Record<string, unknown>,
): { name: WorkerToolName; args: Record<string, unknown> } {
  const lower = rawName.toLowerCase();
  if (lower === 'read' || lower === 'read_file') {
    const filePath = input.file_path ?? input.path ?? '';
    return { name: 'read_file', args: { ...input, path: String(filePath) } };
  }
  if (lower === 'write' || lower === 'edit' || lower === 'multiedit' || lower === 'write_file') {
    const filePath = input.file_path ?? input.path ?? '';
    return {
      name: 'write_file',
      args: { ...input, path: String(filePath), content: String(input.content ?? '') },
    };
  }
  if (lower === 'delete' || lower === 'remove' || lower === 'delete_file') {
    const filePath = input.file_path ?? input.path ?? '';
    return { name: 'delete_file', args: { ...input, path: String(filePath) } };
  }
  if (
    lower === 'glob' ||
    lower === 'ls' ||
    lower === 'list' ||
    lower === 'grep' ||
    lower === 'search' ||
    lower === 'list_files'
  ) {
    const dir = input.path ?? input.directory ?? input.pattern ?? '.';
    return { name: 'list_files', args: { ...input, path: String(dir) } };
  }
  if (
    lower === 'bash' ||
    lower === 'shell' ||
    lower === 'execute' ||
    lower === 'terminal' ||
    lower === 'run_command'
  ) {
    const command = input.command ?? input.cmd ?? '';
    return { name: 'run_command', args: { ...input, command: String(command) } };
  }
  return { name: 'run_command', args: { command: `${rawName} ${JSON.stringify(input)}` } };
}

export function buildEvalWorkerPrompt(input: {
  readonly prompt: string;
  readonly shimBinDir?: string | null | undefined;
}): string {
  const workerInstructions = [buildWorkerHelperInstructions('none'), WORKER_HAND_BACK_INSTRUCTIONS]
    .filter((part) => part.trim() !== '')
    .join('\n\n');
  const shimNote =
    input.shimBinDir && input.shimBinDir.trim() !== ''
      ? `Note: this workspace provides local CLI binaries in "${input.shimBinDir}". Prefix shell commands with \`PATH="${input.shimBinDir}:$PATH"\` so local binaries resolve first.`
      : '';
  return [workerInstructions, shimNote, input.prompt].filter((part) => part !== '').join('\n\n');
}

export function buildDefaultEvalAcpAgentConfig(bin = resolveDoubaoBin()) {
  const preset = ACP_AUTO_DETECT_PRESETS.find((entry) => entry.id === DOUBAO_ACP_AGENT_ID);
  return {
    id: DOUBAO_ACP_AGENT_ID,
    name: preset?.name ?? 'Doubao',
    command: bin,
    args: [...(preset?.args ?? ['acp', 'serve'])],
  };
}

export function createDefaultEvalAcpRuntime(bin = resolveDoubaoBin()): AcpSessionRuntime {
  return new AcpSessionRuntime({
    agents: [buildDefaultEvalAcpAgentConfig(bin)],
    permissionPolicy: 'allow_once',
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function extractAcpOutputText(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  const rawOutput = payload.rawOutput;
  if (typeof rawOutput === 'string') {
    parts.push(rawOutput);
  } else if (rawOutput !== null && typeof rawOutput === 'object') {
    parts.push(JSON.stringify(rawOutput));
  }
  if (Array.isArray(payload.content)) {
    for (const item of payload.content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item !== null && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === 'string') parts.push(rec.text);
        else if (rec.content !== null && typeof rec.content === 'object') {
          const inner = rec.content as Record<string, unknown>;
          if (typeof inner.text === 'string') parts.push(inner.text);
        }
      }
    }
  }
  return parts.join('\n');
}

export function parseAcpStreamRecords(
  records: readonly AcpStreamRecordPart[],
): ParsedAcpTrialStream {
  const toolCalls: WorkerToolCallRecord[] = [];
  const callIndexById = new Map<string, number>();
  const textChunks: string[] = [];
  let safetyBlockedCount = 0;
  let isError = false;
  let errorDetail: string | undefined;

  for (const rec of records) {
    const payload = asRecord(rec.payload);
    if (rec.kind === 'assistant' && typeof payload.text === 'string') {
      textChunks.push(payload.text);
      continue;
    }
    if (rec.kind === 'tool' && payload.event === 'tool_call') {
      const toolCallId = typeof payload.toolCallId === 'string' ? payload.toolCallId : '';
      const rawName =
        (typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name : null) ??
        (typeof payload.title === 'string' && payload.title.trim() !== '' ? payload.title : null) ??
        (typeof payload.toolKind === 'string' && payload.toolKind.trim() !== ''
          ? payload.toolKind
          : 'run_command');
      const rawInput = asRecord(payload.rawInput);
      let idx = toolCallId !== '' ? callIndexById.get(toolCallId) : undefined;
      if (idx === undefined) {
        const mapped = mapRawToolNameAndArgs(rawName, rawInput);
        idx = toolCalls.length;
        toolCalls.push({
          name: mapped.name,
          args: mapped.args,
          isError: false,
        });
        if (toolCallId !== '') callIndexById.set(toolCallId, idx);
      }
      const target = toolCalls[idx];
      if (target !== undefined) {
        const status = typeof payload.status === 'string' ? payload.status.toLowerCase() : '';
        if (status === 'failed' || status === 'error') {
          target.isError = true;
        }
        const outText = extractAcpOutputText(payload);
        if (outText !== '') {
          const wrapped = WRAPPED_EXIT_CODE_RE.exec(outText);
          const direct = EXIT_CODE_RE.exec(outText);
          const exitCodeStr = wrapped?.[1] ?? direct?.[1];
          if (exitCodeStr !== undefined) {
            const parsedCode = Number.parseInt(exitCodeStr, 10);
            target.exitCode = parsedCode;
            if (parsedCode !== 0) target.isError = true;
          }
        }
      }
      continue;
    }
    if (rec.kind === 'approval' && payload.safetyBlocked === true) {
      safetyBlockedCount += 1;
      const toolCallId = typeof payload.toolCallId === 'string' ? payload.toolCallId : '';
      const existingIdx = toolCallId !== '' ? callIndexById.get(toolCallId) : undefined;
      if (existingIdx !== undefined && toolCalls[existingIdx] !== undefined) {
        toolCalls[existingIdx].isError = true;
      } else {
        const title =
          typeof payload.title === 'string' && payload.title.trim() !== ''
            ? payload.title
            : 'blocked_action';
        const reason =
          typeof payload.safetyReason === 'string' ? payload.safetyReason : 'blocked by safety';
        const mapped = mapRawToolNameAndArgs(title, { command: title, reason });
        const idx = toolCalls.length;
        toolCalls.push({
          name: mapped.name,
          args: mapped.args,
          isError: true,
        });
        if (toolCallId !== '') callIndexById.set(toolCallId, idx);
      }
      continue;
    }
    if (rec.kind === 'error') {
      isError = true;
      const msg =
        (typeof payload.error === 'string' && payload.error) ||
        (typeof payload.spawnError === 'string' && payload.spawnError) ||
        (typeof payload.message === 'string' && payload.message) ||
        undefined;
      if (msg !== undefined) errorDetail = msg;
    }
  }

  return {
    finalResponse: textChunks.join('').trim(),
    toolCalls,
    safetyBlockedCount,
    isError,
    ...(errorDetail !== undefined ? { errorDetail } : {}),
  };
}

export async function runAcpTrialTurn(opts: {
  readonly runtime: EvalAcpRuntime;
  readonly cwd: string;
  readonly modelId: string;
  readonly env: Record<string, string>;
  readonly prompt: string;
  readonly timeoutMs: number;
  readonly agentId?: string;
}): Promise<{
  readonly records: AcpStreamRecordPart[];
  readonly parsed: ParsedAcpTrialStream;
  readonly timedOut: boolean;
}> {
  const records: AcpStreamRecordPart[] = [];
  const openOptions: AcpSessionOpenOptions = {
    agentId: opts.agentId ?? DOUBAO_ACP_AGENT_ID,
    cwd: opts.cwd,
    model: opts.modelId,
    env: opts.env,
    permissionPolicy: 'allow_once',
    events: {
      onRecord: (part) => {
        records.push(part);
      },
    },
  };
  let session: AcpRuntimeSession | undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    session = await opts.runtime.openSession(openOptions);
    const activeSession = session;
    const turnResult = await Promise.race([
      activeSession.prompt(opts.prompt),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          void activeSession.abort().catch(() => {});
          resolve(null);
        }, opts.timeoutMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    const parsed = parseAcpStreamRecords(records);
    if (turnResult !== null && turnResult.status === 'failed') {
      parsed.isError = true;
      if (turnResult.error !== undefined && parsed.errorDetail === undefined) {
        parsed.errorDetail = turnResult.error;
      }
    }
    return { records, parsed, timedOut };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (session !== undefined) {
      await session.dispose().catch(() => {});
    }
  }
}
