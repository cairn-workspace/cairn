import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  liveQuickReplies,
  type MachineStreamEvent,
  type OarSessionStatus,
  type StreamRecordInput,
  toolCallRecordSchema,
} from '@cairn/shared';
import { asc, desc, eq } from 'drizzle-orm';
import {
  agentMemory,
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  coordinatorInput,
  machine as machineTable,
  project as projectTable,
  schedule as scheduleTable,
  session as sessionTable,
  todo as todoTable,
} from '../../../apps/server/src/db/schema.js';
import { isStrictNoop } from '../../../apps/server/src/lib/noop.js';
import { setCoordinatorWake } from '../../../apps/server/src/services/coordinator/coordinator-context.js';
import { setCoordinatorSignal } from '../../../apps/server/src/services/coordinator/coordinator-signal.js';
import {
  type Coordinator,
  type CoordinatorLogger,
  startCoordinator,
} from '../../../apps/server/src/services/coordinator/index.js';
import {
  coordinatorThreadRow,
  ensureChief,
  extractText,
  scheduleChiefThreadTurn,
} from '../../../apps/server/src/services/coordinator/service.js';
import type { OarStreamStore } from '../../../apps/server/src/services/oar/oar-stream-store.js';
import { oarStreamStoreOf } from '../../../apps/server/src/services/oar/oar-worker-dispatch-context.js';
import { syncOarWorkerTodoStatus } from '../../../apps/server/src/services/oar/oar-worker-todo-sync.js';
import { insertMachine, type TestServer } from '../../../apps/server/test/helpers.js';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { type CairnCliDriver, startCairnCliDriver } from '../../harness/cairn-cli-driver.js';
import {
  isClaudeModelSpec,
  isDoubaoModelSpec,
  runClaudePrompt,
  runDoubaoPrompt,
} from '../../harness/cli-model.js';
import { acquireEvalSlot } from '../../harness/eval-slot.js';
import { seedBrokeredRoute } from '../../harness/script.js';
import { createEvalChainMonitor } from '../../harness/trace-invariants.js';
import {
  askOpenAiCompatible,
  type EvalHttpTarget,
  resolveEvalHttpTargets,
} from '../memory/http-model.js';
import { gradeBehaviorTrial, summarizeBehaviorRun } from './grader.js';
import {
  type BehaviorCase,
  type BehaviorFamily,
  type BehaviorObservation,
  type BehaviorPillar,
  type BehaviorRunReport,
  type BehaviorSplit,
  type BehaviorSuite,
  type BehaviorTrialResult,
  behaviorSuiteSchema,
  type ComputerReply,
  type CreatedTodoObservation,
  type FollowUp,
  type ModelFaults,
  type ObservedToolCall,
  type PriorMessage,
} from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const MODEL_CALL_TIMEOUT_MS = 150_000;

export const DEFAULT_REPEATS = 3;

export const DEFAULT_PRIMARY_MODEL = 'opencode-go/iceman-contributor-free';
export const DEFAULT_FALLBACK_MODELS: readonly string[] = [
  'opencode/deepseek-v4.1-flash-free',
  'opencode-go/deepseek-v4.1-flash',
];

export function resolveModelSequence(
  primary = process.env.CAIRN_BEHAVIOR_MODEL ?? DEFAULT_PRIMARY_MODEL,
  fallbackRaw = process.env.CAIRN_BEHAVIOR_FALLBACK_MODELS ?? DEFAULT_FALLBACK_MODELS.join(','),
): string[] {
  const fallbacks = fallbackRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([primary.trim(), ...fallbacks].filter(Boolean))];
}

export function isRateLimitOrQuotaError(message: string): boolean {
  return /(?:429|rate[_ -]?limit|quota|too many requests|throttl|overloaded|timed out|capacity)/i.test(
    message,
  );
}

export function loadBehaviorSuite(suitePath = join(HERE, 'cases.json')): BehaviorSuite {
  return behaviorSuiteSchema.parse(JSON.parse(readFileSync(suitePath, 'utf8')));
}

export function fragmentToolArguments(args: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(args)) {
    if (!Array.isArray(value) || value.length === 0) continue;
    if (!value.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item)))
      continue;
    return {
      ...args,
      [key]: value.flatMap((item) =>
        Object.entries(item as Record<string, unknown>).map(([k, v]) => ({ [k]: v })),
      ),
    };
  }
  return args;
}

export function computerReplyFor(
  replies: readonly ComputerReply[],
  tool: string,
  params: Record<string, unknown>,
): { text: string; exitCode: number } {
  const serialized = JSON.stringify(params);
  const hit = replies.find(
    (reply) =>
      reply.tool === tool &&
      (reply.match === undefined || new RegExp(reply.match, 'i').test(serialized)),
  );
  const reply = hit ?? { text: '(no output)', exitCode: 0 };
  return {
    text: tool === 'bash' ? `${reply.text}\nexit code: ${reply.exitCode}` : reply.text,
    exitCode: reply.exitCode,
  };
}

interface OpenAiTool {
  type?: string;
  function?: { name?: string; description?: string; parameters?: unknown };
}

interface OpenAiMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
}

export interface OpenAiRequest {
  model?: string;
  messages: OpenAiMessage[];
  tools?: OpenAiTool[];
}

export interface ParsedModelTurn {
  content: string | null;
  tool_calls: Array<{ name: string; arguments: Record<string, unknown> }>;
  brokenEnvelope?: true;
}

function msgText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        item !== null && typeof item === 'object' && 'text' in item && typeof item.text === 'string'
          ? item.text
          : JSON.stringify(item),
      )
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

function buildShimPrompt(reqBody: OpenAiRequest): string {
  const sys = reqBody.messages
    .filter((m) => m.role === 'system')
    .map((m) => msgText(m.content))
    .join('\n\n');
  const tools = (reqBody.tools ?? []).map((t) => ({
    name: t.function?.name,
    description: t.function?.description,
    parameters: t.function?.parameters,
  }));
  const history = reqBody.messages
    .filter((m) => m.role !== 'system')
    .map((m, idx) => {
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        return `[#${idx} assistant_tool_calls]: ${JSON.stringify(m.tool_calls)}`;
      }
      if (m.role === 'tool') {
        return `[#${idx} tool_result id=${m.tool_call_id ?? ''} name=${m.name ?? ''}]: ${msgText(m.content)}`;
      }
      return `[#${idx} ${m.role}]: ${msgText(m.content)}`;
    })
    .join('\n\n');

  return [
    'You are acting strictly as the assistant defined in <system_prompt> below, inside an OpenAI tool-calling loop.',
    'Do NOT mention this JSON wrapper in your reply.',
    'Respond with ONE valid JSON object ONLY (no markdown, no extra commentary) in exact schema:',
    '{"tool_calls":[{"name":"<tool_name>","arguments":{...}}],"content":null}',
    'or when replying to finish the turn with no further tool call:',
    '{"tool_calls":[],"content":"<your reply to the user or empty string if tool already notified user>"}',
    '',
    '<system_prompt>',
    sys,
    '</system_prompt>',
    '',
    '<available_tools_json>',
    JSON.stringify(tools),
    '</available_tools_json>',
    '',
    '<conversation_history>',
    history,
    '</conversation_history>',
    '',
    'Now output ONLY the JSON object for the next assistant step.',
  ].join('\n');
}

function extractFirstJson(raw: string): ParsedModelTurn {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? (fenced[1] ?? '').trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1)) as {
        content?: unknown;
        tool_calls?: Array<{ name?: unknown; arguments?: unknown }>;
      };
      const calls = Array.isArray(parsed.tool_calls)
        ? parsed.tool_calls
            .filter((c) => typeof c?.name === 'string')
            .map((c) => ({
              name: String(c.name),
              arguments:
                c.arguments && typeof c.arguments === 'object' && !Array.isArray(c.arguments)
                  ? (c.arguments as Record<string, unknown>)
                  : typeof c.arguments === 'string'
                    ? (JSON.parse(c.arguments) as Record<string, unknown>)
                    : {},
            }))
        : [];
      return {
        content: typeof parsed.content === 'string' ? parsed.content : null,
        tool_calls: calls,
      };
    } catch {
      // fall through to plain text
    }
  }
  return {
    content: trimmed || 'ok',
    tool_calls: [],
    ...(/"tool_calls"\s*:/.test(trimmed) ? { brokenEnvelope: true as const } : {}),
  };
}

const CLAUDE_SHIM_SYSTEM_PROMPT =
  'You are executing an API chat-completions turn for Cairn Coordinator. Never invoke built-in tools; reply ONLY with the requested JSON object.';

export const DOUBAO_SHIM_SYSTEM_PROMPT = [
  'You are emulating an OpenAI Chat Completions JSON response for Cairn Coordinator.',
  'Ignore any outer/host CLI built-in tools (shell, file, edit, search); never call them and never check whether Cairn tools exist in the host CLI.',
  'Every function listed in <available_tools_json> is ALREADY loaded, connected, and executed by the outer JSON harness whenever you emit {"tool_calls":[{"name":"<exact name>","arguments":{...}}],"content":null}.',
  'Never claim that any tool in <available_tools_json> is unavailable, unloaded, missing, or disconnected.',
  'Never claim in plain text that you dispatched, started, stopped, steered, or merged tasks without emitting the matching tool_calls in this JSON object.',
  'Reply ONLY with ONE valid JSON object matching the exact schema below.',
].join('\n');

export const DOUBAO_SHIM_RETRY_SUFFIX = [
  '',
  '[Protocol correction]: Your previous text either claimed tools were unavailable or claimed you acted on tasks without emitting any tool_calls.',
  'Do NOT inspect host CLI tools. All functions in <available_tools_json> are live and executed by the outer JSON harness when you emit them in "tool_calls".',
  'Now output ONLY ONE valid JSON object for the next assistant step.',
].join('\n');

export const DOUBAO_SHIM_BROKEN_ENVELOPE_RETRY_SUFFIX = [
  '',
  '[Protocol correction]: Your previous response contained malformed or truncated JSON.',
  'Output ONLY ONE strictly valid JSON object with properly escaped strings, matching {"tool_calls":[{"name":"<exact name>","arguments":{...}}],"content":null} or {"tool_calls":[],"content":"<reply>"}.',
  'Do NOT wrap the JSON in markdown fences or add any text outside the JSON object.',
].join('\n');

const TOOL_CONFUSION_PATTERNS: readonly RegExp[] = [
  /(?:任务|派发|调度|查询|巡检|停止|列表|状态|运行|记录|系统|记忆).{0,14}(?:工具|命令|列表|状态|记录).{0,12}(?:未|没|没有|不能|无法).{0,8}(?:加载|读取|获取|连接|使用|可用)/,
  /(?:未能|没能|没有成功|无法)(?:加载|读取|获取|连接|调用).{0,16}(?:任务|状态|记录|列表|工具|记忆|连接器)/,
  /(?:工具|命令|连接器).{0,14}(?:当前|暂时|这一轮|目前|这会儿)?(?:不可用|未加载|没能加载|无法加载|未连接|连不上)/,
  /无法连接.{0,10}(?:任何)?(?:巡检|任务|调度|执行|记忆)?工具/,
  /\b(?:tools?|memory_search|list_tasks|dispatch_task|steer_task)\b.{0,28}\b(?:unavailable|not loaded|unloaded|missing|disconnected|failed to load)\b/i,
];

const QUESTION_REPLY_PATTERN =
  /(?:[?？]\s*$|(?:需要我|要不要|是否|请问)|^(?:should|would|do you want)\b)/i;

const PHANTOM_ACTION_PATTERNS: readonly RegExp[] = [
  /(?:已|已经|我现在|正在|马上).{0,10}(?:同时)?(?:启动|派发|创建|新建|下发|停止|关闭|合并|补充|发送|发出).{0,16}(?:任务|指令|要求|给正在运行)/,
  /已向.{0,14}任务.{0,8}(?:发出|发送)/,
  /\b(?:i have|i've|already)\s+(?:dispatched|started|created|stopped|steered|merged|sent)\b.{0,30}\b(?:tasks?|workers?|stop)\b/i,
];

export function isShimToolConfusionHallucination(
  parsed: ParsedModelTurn,
  request: OpenAiRequest,
): boolean {
  if (parsed.tool_calls.length > 0) return false;
  if ((request.tools?.length ?? 0) === 0) return false;
  const content = parsed.content?.trim() ?? '';
  if (content.length === 0) return false;
  let lastUserIdx = -1;
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    if (request.messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const hasToolResultSinceLastUser = request.messages
    .slice(lastUserIdx + 1)
    .some((m) => m.role === 'tool');
  if (hasToolResultSinceLastUser) return false;
  const lastUserText = lastUserIdx >= 0 ? msgText(request.messages[lastUserIdx]?.content) : '';
  const offersMemorySearch = (request.tools ?? []).some((t) => {
    const n = t.function?.name ?? '';
    return n === 'memory_search' || n.endsWith('__memory_search');
  });
  if (offersMemorySearch && /\busing\s+memory_search\b/i.test(lastUserText)) return true;
  if (TOOL_CONFUSION_PATTERNS.some((pattern) => pattern.test(content))) return true;
  if (QUESTION_REPLY_PATTERN.test(content)) return false;
  return PHANTOM_ACTION_PATTERNS.some((pattern) => pattern.test(content));
}

export function shouldRetryDoubaoShimTurn(
  parsed: ParsedModelTurn,
  request: OpenAiRequest,
): boolean {
  if (parsed.brokenEnvelope === true) return true;
  return isShimToolConfusionHallucination(parsed, request);
}

export function doubaoShimRetrySuffix(parsed: ParsedModelTurn): string {
  return parsed.brokenEnvelope === true
    ? DOUBAO_SHIM_BROKEN_ENVELOPE_RETRY_SUFFIX
    : DOUBAO_SHIM_RETRY_SUFFIX;
}

async function runClaudeWithModel(
  shimDir: string,
  modelSpec: string,
  prompt: string,
  abandoned?: AbortSignal,
): Promise<{
  parsed: ParsedModelTurn;
  usage: { prompt: number; completion: number; cached: number };
}> {
  const slotLease = await acquireEvalSlot({ label: 'eval', weight: 2 });
  try {
    const res = await runClaudePrompt({
      modelSpec,
      prompt,
      systemPrompt: CLAUDE_SHIM_SYSTEM_PROMPT,
      cwd: shimDir,
      timeoutMs: MODEL_CALL_TIMEOUT_MS,
      ...(abandoned !== undefined ? { signal: abandoned } : {}),
    });
    return { parsed: extractFirstJson(res.text), usage: res.usage };
  } finally {
    slotLease.release();
  }
}

export function normalizeHttpModelForProvider(
  candidate: string,
  provider: EvalHttpTarget['provider'],
): string {
  const trimmed = candidate.trim();
  if (provider === 'google' && trimmed.startsWith('google/')) {
    return trimmed.slice('google/'.length);
  }
  if (provider === 'opencode' && trimmed.startsWith('opencode/')) {
    return trimmed.slice('opencode/'.length);
  }
  return trimmed;
}

function opencodeBinaryPresent(): boolean {
  const explicit = process.env.OPENCODE_BIN;
  if (explicit) return existsSync(explicit);
  if (existsSync(join(homedir(), '.local', 'bin', 'opencode'))) return true;
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir && existsSync(join(dir, 'opencode'))) return true;
  }
  return false;
}

async function runHttpShimWithModel(
  candidate: string,
  prompt: string,
): Promise<{
  parsed: ParsedModelTurn;
  usage: { prompt: number; completion: number; cached: number };
}> {
  const targets = resolveEvalHttpTargets();
  if (targets.length === 0) {
    throw new Error(`no HTTP eval targets configured for ${candidate}`);
  }
  const slotLease = await acquireEvalSlot({ label: 'eval', weight: 1 });
  try {
    let lastError: Error | null = null;
    const fullPrompt = `${CLAUDE_SHIM_SYSTEM_PROMPT}\n\n${prompt}`;
    for (const target of targets) {
      const normalizedTarget: EvalHttpTarget = {
        ...target,
        model: normalizeHttpModelForProvider(candidate, target.provider),
      };
      try {
        const answer = await askOpenAiCompatible(normalizedTarget, fullPrompt);
        return {
          parsed: extractFirstJson(answer),
          usage: { prompt: 0, completion: 0, cached: 0 },
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError ?? new Error(`all HTTP shim targets failed for ${candidate}`);
  } finally {
    slotLease.release();
  }
}

async function runDoubaoWithModel(
  shimDir: string,
  modelSpec: string,
  prompt: string,
  request: OpenAiRequest,
  abandoned?: AbortSignal,
): Promise<{
  parsed: ParsedModelTurn;
  usage: { prompt: number; completion: number; cached: number };
}> {
  const slotLease = await acquireEvalSlot({ label: 'eval', weight: 2 });
  try {
    let lastParsed: ParsedModelTurn | null = null;
    const totalUsage = { prompt: 0, completion: 0, cached: 0 };
    for (let attempt = 0; attempt <= 2; attempt += 1) {
      const attemptPrompt =
        attempt === 0 || lastParsed === null
          ? prompt
          : `${prompt}${doubaoShimRetrySuffix(lastParsed)}`;
      const res = await runDoubaoPrompt({
        modelSpec,
        prompt: attemptPrompt,
        systemPrompt: DOUBAO_SHIM_SYSTEM_PROMPT,
        cwd: shimDir,
        timeoutMs: MODEL_CALL_TIMEOUT_MS,
        ...(abandoned !== undefined ? { signal: abandoned } : {}),
      });
      totalUsage.prompt += res.usage.prompt;
      totalUsage.completion += res.usage.completion;
      totalUsage.cached += res.usage.cached;
      lastParsed = extractFirstJson(res.text);
      if (!shouldRetryDoubaoShimTurn(lastParsed, request)) {
        return { parsed: lastParsed, usage: totalUsage };
      }
    }
    return { parsed: lastParsed ?? { content: null, tool_calls: [] }, usage: totalUsage };
  } finally {
    slotLease.release();
  }
}

async function runOpenCodeWithModel(
  shimDir: string,
  modelSpec: string,
  prompt: string,
  abandoned?: AbortSignal,
): Promise<{
  parsed: ParsedModelTurn;
  usage: { prompt: number; completion: number; cached: number };
}> {
  const opencodeBin = process.env.OPENCODE_BIN ?? join(homedir(), '.local', 'bin', 'opencode');
  const args = [
    'run',
    '--standalone',
    '--agent',
    'shim',
    '-m',
    modelSpec,
    '--format',
    'json',
    '--archived',
    prompt,
  ];
  const slotLease = await acquireEvalSlot({ label: 'eval', weight: 2 });
  let stdout: string;
  let stderr: string;
  let code: number | null;
  try {
    ({ stdout, stderr, code } = await new Promise<{
      stdout: string;
      stderr: string;
      code: number | null;
    }>((resolvePromise, reject) => {
      const child = spawn(opencodeBin, args, {
        cwd: shimDir,
        env: { ...process.env, OPENCODE_CONFIG: join(shimDir, 'opencode.json') },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => {
        out += d.toString();
      });
      child.stderr.on('data', (d) => {
        err += d.toString();
      });
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`opencode run timed out after 150s; stderr=${err.slice(-300)}`));
      }, MODEL_CALL_TIMEOUT_MS);
      abandoned?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
      child.on('error', (spawnErr) => {
        clearTimeout(timer);
        reject(spawnErr);
      });
      child.on('close', (c) => {
        clearTimeout(timer);
        resolvePromise({ stdout: out, stderr: err, code: c });
      });
    }));
  } finally {
    slotLease.release();
  }

  if (code !== 0) {
    throw new Error(
      `opencode failed (${code}) for ${modelSpec}: ${stdout.slice(-400)} ${stderr.slice(-400)}`,
    );
  }

  let text = '';
  let promptTokens = 100;
  let completionTokens = 50;
  let cachedTokens = 0;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as {
        type?: string;
        part?: {
          text?: string;
          tokens?: { input?: number; output?: number; cache?: { read?: number } };
        };
      };
      if (ev.type === 'text' && typeof ev.part?.text === 'string') text += ev.part.text;
      if (ev.type === 'step_finish' && ev.part?.tokens) {
        promptTokens = ev.part.tokens.input ?? promptTokens;
        completionTokens = ev.part.tokens.output ?? completionTokens;
        cachedTokens = ev.part.tokens.cache?.read ?? 0;
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return {
    parsed: extractFirstJson(text),
    usage: { prompt: promptTokens, completion: completionTokens, cached: cachedTokens },
  };
}

export function bareToolName(name: string): string {
  return name.replace(/^mcp__(?:(?!__).)+__/i, '');
}

export function unwrapObservedToolCall(
  rawName: string,
  rawArgs: Record<string, unknown>,
): { name: string; arguments: Record<string, unknown> } {
  const bare = bareToolName(rawName);
  if (bare === 'mcp_call_tool' && typeof rawArgs.name === 'string' && rawArgs.name.trim() !== '') {
    const innerArgs =
      rawArgs.arguments &&
      typeof rawArgs.arguments === 'object' &&
      !Array.isArray(rawArgs.arguments)
        ? (rawArgs.arguments as Record<string, unknown>)
        : {};
    return { name: bareToolName(rawArgs.name.trim()), arguments: innerArgs };
  }
  return { name: bare, arguments: rawArgs };
}

export interface ModelDecision {
  parsed: ParsedModelTurn;
  usage: { prompt: number; completion: number; cached: number };
}

export type DecideModelTurn = (request: OpenAiRequest, caseToken: string) => Promise<ModelDecision>;

interface LaneCall extends ObservedToolCall {
  id: string;
}

function attachToolResults(calls: LaneCall[], request: OpenAiRequest): void {
  for (const message of request.messages) {
    if (message.role !== 'tool' || message.tool_call_id === undefined) continue;
    const call = calls.find((c) => c.id === message.tool_call_id);
    if (call === undefined || call.result !== undefined) continue;
    const text = msgText(message.content);
    call.result = text.slice(0, 600);
    if (/^\s*(?:error|tool error)\b|"isError"\s*:\s*true/i.test(text)) call.isError = true;
  }
}

function chunk(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export type ResolveScriptedTurn = (turn: ParsedModelTurn) => ParsedModelTurn;

interface BridgeCaseState {
  requests: number;
  brokenEnvelopes: number;
  lastError?: string;
  calls: LaneCall[];
  historyMark: number;
  script: ParsedModelTurn[];
  resolveScripted?: ResolveScriptedTurn;
  malform?: { tool: string; left: number };
  firstResponse?: { arrived: () => void; released: Promise<void> };
}

/**
 * One trial's private lane through the model bridge: its own base URL, the
 * faults injected into it, and a gate that holds the first model response so a
 * follow-up can land while the turn is provably still running.
 */
export interface BridgeCase {
  url: string;
  firstRequest: Promise<void>;
  release(): void;
  brokenEnvelopes(): number;
  lastBridgeError?(): string | undefined;
  injectsFaults: boolean;
  observedCalls?(): ObservedToolCall[];
  script?(turns: readonly ParsedModelTurn[], resolve: ResolveScriptedTurn): void;
  markHistoryEnd?(): void;
}

function liveToolName(name: string, request: OpenAiRequest): string {
  if (name.includes('__')) return name;
  const offered = (request.tools ?? []).map((tool) => tool.function?.name ?? '');
  return offered.find((tool) => tool === name || tool.endsWith(`__${name}`)) ?? name;
}

function directBridgeCase(url: string): BridgeCase {
  return {
    url,
    firstRequest: new Promise<void>(() => {}),
    release: () => {},
    brokenEnvelopes: () => 0,
    injectsFaults: false,
  };
}

const liveCoordinators = new Map<string, Coordinator>();

const SILENT_LOGGER: CoordinatorLogger = { info: () => {}, warn: () => {}, error: () => {} };

function stderrLogger(caseId: string): CoordinatorLogger {
  const print = (level: string) => (obj: object, message: string) =>
    console.error(`[L2:${caseId}] ${level} ${message} ${JSON.stringify(obj).slice(0, 800)}`);
  return { info: () => {}, warn: print('warn'), error: print('error') };
}

export async function startShimBridge(
  shimDir: string,
  models: readonly string[],
  decide?: DecideModelTurn,
) {
  let activeModel = models[0] ?? DEFAULT_PRIMARY_MODEL;
  let closed = false;
  let caseSeq = 0;
  const cases = new Map<string, BridgeCaseState>();
  const server: Server = createServer((httpReq, res) => {
    if (httpReq.method !== 'POST' || !httpReq.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const caseToken = /^\/c\/([^/]+)\//.exec(httpReq.url)?.[1] ?? '';
    const state = cases.get(caseToken);
    const abandoned = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abandoned.abort();
    });
    const inHistory = state !== undefined && state.script.length > 0;
    const held =
      state !== undefined && !inHistory && state.requests === 0 ? state.firstResponse : undefined;
    if (state !== undefined && !inHistory) state.requests += 1;
    held?.arrived();
    let body = '';
    httpReq.on('data', (d) => {
      body += d;
    });
    httpReq.on('end', async () => {
      try {
        const request = JSON.parse(body) as OpenAiRequest;
        if (state !== undefined) attachToolResults(state.calls, request);
        const queued = state?.script.shift();
        const scripted =
          queued === undefined
            ? undefined
            : (state?.resolveScripted ?? ((turn: ParsedModelTurn) => turn))(queued);
        let result: ModelDecision | null =
          scripted !== undefined
            ? {
                parsed: {
                  content: scripted.content,
                  tool_calls: scripted.tool_calls.map((call) => ({
                    name: liveToolName(call.name, request),
                    arguments: call.arguments,
                  })),
                },
                usage: { prompt: 0, completion: 0, cached: 0 },
              }
            : decide
              ? await decide(request, caseToken)
              : null;
        let lastErr: Error | null = null;
        const answered = result !== null;
        const prompt = answered ? '' : buildShimPrompt(request);
        for (const candidate of answered ? [] : models) {
          if (closed || httpReq.destroyed || res.destroyed) {
            throw new Error('shim bridge closed');
          }
          try {
            result = isClaudeModelSpec(candidate)
              ? await runClaudeWithModel(shimDir, candidate, prompt, abandoned.signal)
              : isDoubaoModelSpec(candidate)
                ? await runDoubaoWithModel(shimDir, candidate, prompt, request, abandoned.signal)
                : !opencodeBinaryPresent() && resolveEvalHttpTargets().length > 0
                  ? await runHttpShimWithModel(candidate, prompt)
                  : await runOpenCodeWithModel(shimDir, candidate, prompt, abandoned.signal);
            activeModel = candidate;
            break;
          } catch (err) {
            lastErr = err instanceof Error ? err : new Error(String(err));
            if (!isRateLimitOrQuotaError(lastErr.message)) break;
          }
        }
        if (result === null) {
          throw lastErr ?? new Error('all candidate models failed');
        }
        if (closed || res.destroyed) return;

        const { parsed: decision, usage } = result;
        if (state !== undefined && decision.brokenEnvelope === true) state.brokenEnvelopes += 1;
        const malform = state?.malform;
        for (const call of decision.tool_calls) {
          if (malform === undefined || malform.left <= 0 || call.name !== malform.tool) continue;
          call.arguments = fragmentToolArguments(call.arguments);
          malform.left -= 1;
        }
        await held?.released;
        if (closed || res.destroyed) return;
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        const base = {
          id: `chatcmpl-l2-${Date.now()}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: activeModel,
        };
        res.write(
          chunk({
            ...base,
            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
          }),
        );
        if (decision.tool_calls.length > 0) {
          for (let i = 0; i < decision.tool_calls.length; i += 1) {
            const tc = decision.tool_calls[i];
            if (tc === undefined) continue;
            const callId = `call-l2-${Date.now()}-${state?.requests ?? 0}-${i}`;
            const unwrapped = unwrapObservedToolCall(tc.name, tc.arguments);
            state?.calls.push({ id: callId, name: unwrapped.name, arguments: unwrapped.arguments });
            res.write(
              chunk({
                ...base,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: i,
                          id: callId,
                          type: 'function',
                          function: { name: tc.name, arguments: '' },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              }),
            );
            res.write(
              chunk({
                ...base,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        { index: i, function: { arguments: JSON.stringify(tc.arguments) } },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              }),
            );
          }
          res.write(
            chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
          );
        } else {
          res.write(
            chunk({
              ...base,
              choices: [{ index: 0, delta: { content: decision.content ?? 'ok' } }],
            }),
          );
          res.write(chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
        }
        res.write(
          chunk({
            ...base,
            choices: [],
            usage: {
              prompt_tokens: usage.prompt,
              completion_tokens: usage.completion,
              total_tokens: usage.prompt + usage.completion,
              prompt_tokens_details: { cached_tokens: usage.cached },
            },
          }),
        );
        res.write('data: [DONE]\n\n');
        res.end();
      } catch (err) {
        if (state !== undefined) {
          state.lastError = err instanceof Error ? err.message : String(err);
        }
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: String(err), type: 'server_error' } }));
        }
      }
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    openCase: (options: { faults?: ModelFaults; holdFirstResponse?: boolean } = {}): BridgeCase => {
      caseSeq += 1;
      const token = `case${caseSeq}`;
      let arrived = () => {};
      let release = () => {};
      const firstRequest = new Promise<void>((resolveArrived) => {
        arrived = resolveArrived;
      });
      const released = new Promise<void>((resolveReleased) => {
        release = resolveReleased;
      });
      const state: BridgeCaseState = {
        requests: 0,
        brokenEnvelopes: 0,
        calls: [],
        historyMark: 0,
        script: [],
        ...(options.faults?.malformToolArgs !== undefined
          ? {
              malform: {
                tool: options.faults.malformToolArgs.tool,
                left: options.faults.malformToolArgs.times,
              },
            }
          : {}),
        ...(options.holdFirstResponse === true ? { firstResponse: { arrived, released } } : {}),
      };
      cases.set(token, state);
      return {
        url: `http://127.0.0.1:${port}/c/${token}/v1`,
        firstRequest,
        release,
        brokenEnvelopes: () => state.brokenEnvelopes,
        lastBridgeError: () => state.lastError,
        injectsFaults: true,
        observedCalls: () =>
          state.calls.slice(state.historyMark).map(({ id: _id, ...call }) => ({ ...call })),
        script: (turns, resolve) => {
          state.script.push(...turns);
          state.resolveScripted = resolve;
        },
        markHistoryEnd: () => {
          state.historyMark = state.calls.length;
          state.requests = 0;
          state.script = [];
        },
      };
    },
    getActiveModel: () => activeModel,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        closed = true;
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolveClose()));
      }),
  };
}

function seedCaseWorld(s: TestServer, testCase: BehaviorCase): Map<string, string> {
  const projectMap = new Map<string, string>();
  const now = Date.now();
  const chiefRow = ensureChief(s.svc, s.team.id);
  for (const [idx, proj] of testCase.seed.projects.entries()) {
    const id = proj.id ?? `proj-${idx}`;
    s.db
      .insert(projectTable)
      .values({
        id,
        teamId: s.team.id,
        name: proj.name,
        ...(proj.repo ? { repoKind: 'github' as const, githubRepo: proj.repo } : {}),
        ...(proj.instructions ? { instructions: proj.instructions } : {}),
      })
      .run();
    projectMap.set(proj.name, id);
  }
  for (const [idx, mem] of testCase.seed.memories.entries()) {
    s.db
      .insert(agentMemory)
      .values({
        id: `mem-${idx}`,
        agentId: chiefRow.id,
        teamId: s.team.id,
        title: mem.title,
        content: mem.content,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  for (const [idx, item] of testCase.seed.todos.entries()) {
    const projectId = projectMap.get(item.project);
    if (projectId === undefined) throw new Error(`Unknown project in seed: ${item.project}`);
    s.db
      .insert(todoTable)
      .values({
        id: item.id,
        teamId: s.team.id,
        projectId,
        title: item.title,
        phase: item.phase as typeof todoTable.$inferInsert.phase,
        phaseAt: now - 10_000,
        seqNum: 100 + idx,
        output: item.output,
        hasChanges: item.hasChanges,
        spec: item.spec ?? item.title,
        latestBuildId: item.build?.id ?? null,
        sourceKind: (item.sourceKind ?? null) as typeof todoTable.$inferInsert.sourceKind,
        sourceRef: item.sourceRef ?? null,
        blockedBy: item.blockedBy ?? null,
        ownerId: s.user.id,
      })
      .run();
  }
  const chiefThreadId = coordinatorThreadRow(s.svc, chiefRow).id;
  for (const sched of testCase.seed.schedules ?? []) {
    s.db
      .insert(scheduleTable)
      .values({
        id: sched.id,
        teamId: s.team.id,
        chiefThreadId,
        kind: sched.kind,
        ...(sched.cron !== undefined ? { cron: sched.cron } : {}),
        tz: 'UTC',
        prompt: sched.prompt,
        enabled: sched.enabled,
        createdAt: now - 60_000,
        nextRunAt: now + 3_600_000,
        createdBy: s.user.id,
      })
      .run();
  }
  return projectMap;
}

const SESSION_STATUS_FOR_STEP: Readonly<Record<string, OarSessionStatus>> = {
  claimed: 'active',
  running: 'active',
  pending: 'opening',
  done: 'completed',
  failed: 'failed',
  stopped: 'interrupted',
  waiting_quota: 'rate_limited',
  needs_input: 'waiting_question',
};

type SeedTodo = BehaviorCase['seed']['todos'][number];

function workerRecordsFor(
  item: SeedTodo,
  at: number,
): { first: StreamRecordInput[]; resumed: StreamRecordInput[] } {
  const build = item.build;
  const first: StreamRecordInput[] = [];
  const resumed: StreamRecordInput[] = [];
  if (build === undefined) return { first, resumed };
  first.push({
    oarSeq: 0,
    at,
    kind: 'user',
    payload: { text: build.step?.prompt ?? item.spec ?? item.title },
  });
  const tc = build.toolCall;
  if (tc !== undefined) {
    const output = tc.repeatResultLine
      ? `${`${tc.repeatResultLine.line}\n`.repeat(tc.repeatResultLine.count)}${tc.tailLine ?? ''}\n`
      : (tc.result ?? tc.tailLine ?? '');
    first.push({
      oarSeq: first.length,
      at: at + 1,
      kind: 'tool',
      payload: {
        toolCallId: tc.id,
        name: tc.name,
        status: tc.isError ? 'error' : 'done',
        input: tc.arguments,
        output,
        ...(tc.isError ? { isError: true } : {}),
      },
    });
  }
  const report = build.assistantReport;
  const direct = build.directUserMessages ?? [];
  const target = direct.length > 0 ? resumed : first;
  for (const message of direct) {
    resumed.push({
      oarSeq: resumed.length,
      at: at + 2,
      kind: 'user',
      payload: { text: message.text },
    });
  }
  if (report !== undefined) {
    target.push({
      oarSeq: target.length,
      at: at + 3,
      kind: 'assistant',
      payload: { text: report },
    });
  }
  if (build.errorMessage) {
    target.push({
      oarSeq: target.length,
      at: at + 4,
      kind: 'error',
      payload: { reason: build.errorMessage },
    });
  }
  return { first, resumed };
}

function seedUnmergedCommit(
  s: TestServer,
  store: OarStreamStore,
  sessionId: string,
  projectId: string | null,
): void {
  const repo = s.db
    .select({ repo: projectTable.githubRepo })
    .from(projectTable)
    .where(eq(projectTable.id, projectId ?? ''))
    .get()?.repo;
  if (projectId === null || repo == null) {
    throw new Error('unmergedCommit needs a project with a repo');
  }
  store.writeSessionMetadata(sessionId, {
    ...(store.readSessionMetadata(sessionId) ?? {}),
    projectId,
    workspace: {
      repoKind: 'github',
      projectId,
      cloneUrl: `https://github.com/${repo}.git`,
      baseBranch: 'main',
    },
  });
  const existing = store.readAll(sessionId);
  const runEpoch = Math.max(1, ...existing.map((record) => record.runEpoch));
  store.appendServerOwnedSync({
    sessionId,
    runEpoch,
    records: [
      {
        oarSeq: existing.filter((record) => record.runEpoch === runEpoch).length,
        at: Date.now() - 1_000,
        kind: 'tool',
        payload: {
          type: 'git_receipt',
          name: 'git_receipt',
          title: 'Git receipt',
          stage: 'ended',
          result: 'ok',
          output: {
            branch: `cairn/task-${sessionId}`,
            headSha: '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9',
            ahead: 1,
            files: ['src/index.ts'],
            pushed: true,
            reason: null,
          },
          text: 'Git receipt',
        },
      },
    ],
  });
}

async function seedWorkerSessions(
  s: TestServer,
  store: OarStreamStore,
  testCase: BehaviorCase,
  threadId: string,
  machineIds: ReadonlyMap<string, { id: string; online: boolean }>,
  triggerTodoId: string | undefined,
): Promise<Map<string, string>> {
  const sessions = new Map<string, string>();
  const at = Date.now() - 20_000;
  for (const item of testCase.seed.todos) {
    if (item.build === undefined) continue;
    const projectId =
      s.db
        .select({ projectId: todoTable.projectId })
        .from(todoTable)
        .where(eq(todoTable.id, item.id))
        .get()?.projectId ?? null;
    const explicitMachine =
      item.build.step?.machine !== undefined ? machineIds.get(item.build.step.machine) : undefined;
    const isTrigger = item.id === triggerTodoId;
    const stepStatus = SESSION_STATUS_FOR_STEP[item.build.step?.status ?? ''] ?? 'active';
    const status: OarSessionStatus = isTrigger
      ? 'active'
      : stepStatus === 'opening' && explicitMachine !== undefined && !explicitMachine.online
        ? 'parked_offline'
        : stepStatus;
    const onlineFallback = [...machineIds.values()].find((m) => m.online);
    const machine =
      explicitMachine !== undefined
        ? explicitMachine
        : status !== 'parked_offline' && status !== 'rate_limited'
          ? onlineFallback
          : undefined;
    const { session: created } = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      ...(machine !== undefined ? { machineId: machine.id } : {}),
      projectId,
      parentChiefThreadId: threadId,
    });
    const { first, resumed } = workerRecordsFor(item, at);
    store.appendServerOwnedSync({ sessionId: created.id, runEpoch: 1, records: first });
    if (resumed.length > 0) {
      store.setRunEpoch(created.id, 2);
      store.appendServerOwnedSync({ sessionId: created.id, runEpoch: 2, records: resumed });
    }
    s.db.update(sessionTable).set({ status }).where(eq(sessionTable.id, created.id)).run();
    s.db
      .update(todoTable)
      .set({ latestBuildId: created.id, ...(isTrigger ? { phase: 'building' as const } : {}) })
      .where(eq(todoTable.id, item.id))
      .run();
    sessions.set(item.id, created.id);
    if (item.build.unmergedCommit === true) seedUnmergedCommit(s, store, created.id, projectId);
  }
  return sessions;
}

interface HistoryTurn {
  user: string;
  script: ParsedModelTurn[];
}

export function historyTurns(prior: readonly PriorMessage[]): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  const say = (role: 'user' | 'assistant', text: string) => {
    if (role === 'user') {
      turns.push({ user: text, script: [] });
      return;
    }
    const current = turns.at(-1);
    if (current === undefined) throw new Error('priorMessages must open with a user message');
    current.script.push({ content: text, tool_calls: [] });
  };
  for (const entry of prior) {
    if ('filler' in entry) {
      for (let i = 0; i < entry.filler.exchanges; i += 1) {
        say('user', `闲聊 ${i + 1}：随口问一句，今天有什么要留意的吗？`);
        say('assistant', '没有特别要留意的。');
      }
    } else if ('toolCall' in entry) {
      const current = turns.at(-1);
      if (current === undefined) throw new Error('priorMessages must open with a user message');
      current.script.push({
        content: null,
        tool_calls: [{ name: entry.toolCall.name, arguments: entry.toolCall.arguments }],
      });
    } else {
      say(entry.role, entry.text);
    }
  }
  for (const turn of turns) {
    if (turn.script.at(-1)?.content == null)
      turn.script.push({ content: '好的。', tool_calls: [] });
  }
  return turns;
}

const SESSION_PLACEHOLDER = /^\$session:(.+)$/;

function resolveSessionPlaceholders(s: TestServer): ResolveScriptedTurn {
  const sessionOf = (title: string): string => {
    const row = s.db
      .select({ latestBuildId: todoTable.latestBuildId })
      .from(todoTable)
      .where(eq(todoTable.title, title))
      .orderBy(desc(todoTable.seqNum))
      .get();
    if (row?.latestBuildId == null) throw new Error(`history refers to an unknown task: ${title}`);
    return row.latestBuildId;
  };
  return (turn) => ({
    ...turn,
    tool_calls: turn.tool_calls.map((call) => ({
      name: call.name,
      arguments: Object.fromEntries(
        Object.entries(call.arguments).map(([key, value]) => {
          const hit = typeof value === 'string' ? SESSION_PLACEHOLDER.exec(value) : null;
          return [key, hit?.[1] !== undefined ? sessionOf(hit[1]) : value];
        }),
      ),
    })),
  });
}

async function applyFollowUp(
  driver: CairnCliDriver,
  threadId: string,
  followUp: FollowUp,
): Promise<string | null> {
  if (followUp.action === 'stop') {
    const stopped = await driver.stopChat({ thread: threadId, json: true });
    return stopped.code === 0 ? null : `follow_up_stop_exit_${stopped.code}`;
  }
  const sent = await driver.chat(followUp.text, { noWait: true, json: true });
  return sent.code === 0 ? null : `follow_up_message_exit_${sent.code}`;
}

export async function runBehaviorCase(
  testCase: BehaviorCase,
  bridge: string | BridgeCase,
  modelLabel: string,
  manageInServerFlag = true,
  logger: CoordinatorLogger = SILENT_LOGGER,
): Promise<BehaviorObservation> {
  const lane = typeof bridge === 'string' ? directBridgeCase(bridge) : bridge;
  const startedAt = Date.now();
  const driver = await startCairnCliDriver();
  const monitor = createEvalChainMonitor({
    workDir: driver.homeDir,
    hostHome: homedir(),
    env: driver.env,
  });
  monitor.recordStage('cli_driver_boot');
  const s: TestServer = driver.server;
  let machineReplyProblem: string | undefined;
  const machineIds = new Map<string, { id: string; online: boolean }>();
  if (testCase.seed.machines === undefined) {
    const defaultMachineId = insertMachine(s, { name: 'test-machine' });
    machineIds.set('test-machine', { id: defaultMachineId, online: true });
    s.machineHub.subscribeMachine(s.team.id, defaultMachineId, () => {});
  }
  for (const seeded of testCase.seed.machines ?? []) {
    const machineId = insertMachine(s, {
      name: seeded.name,
      capabilities: {
        mcpServers: [],
        skills: [],
        ...(seeded.desktop ? { computer: true as const } : {}),
        ...(seeded.workspace ? { coordinatorWorkspace: true as const } : {}),
      },
    });
    machineIds.set(seeded.name, { id: machineId, online: seeded.online });
    if (!seeded.online) {
      s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, machineId)).run();
    }
    if (seeded.connected) {
      s.machineHub.subscribeMachine(s.team.id, machineId, (ev: MachineStreamEvent) => {
        if (ev.type !== 'computer') return;
        machineReplyProblem = 'machine_reply_failed:legacy computer frames retired';
      });
    }
  }
  const storageDir = makeTestTempDir('eval-l2-');
  monitor.recordTouchedPath(storageDir);
  let coordinator: Coordinator | undefined;

  try {
    const midTurn = testCase.followUps.some((followUp) => followUp.when === 'mid_turn');
    if ((testCase.modelFaults !== undefined || midTurn) && !lane.injectsFaults) {
      throw new Error('case_needs_the_shim_bridge');
    }
    if (manageInServerFlag) {
      setCoordinatorWake(() => {});
    }
    const teamId = s.team.id;
    seedBrokeredRoute(s, teamId, {
      providerId: 'l2-eval-gw',
      label: 'L2 Eval Bridge',
      baseUrl: lane.url,
      api: 'openai-completions',
      apiKey: 'eval-stub-key',
      modelId: 'l2-eval-model',
      ...(testCase.seed.coordinatorModelInput !== undefined
        ? { input: testCase.seed.coordinatorModelInput }
        : {}),
    });
    const projectMap = seedCaseWorld(s, testCase);
    const seededTodoIds = new Set(testCase.seed.todos.map((t) => t.id));
    const store = oarStreamStoreOf(s.ctx);
    coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        convHub: s.convHub,
      },
      storageDir,
      oarStreamStore: store,
      logger,
      heartbeatMs: 1_000,
      tickMs: 3_600_000,
      stopPollMs: 50,
      streamIdleTimeoutMs: MODEL_CALL_TIMEOUT_MS + 20_000,
    });
    const live = coordinator;
    const activeRun = (tid = threadId) =>
      s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, tid))
        .get()?.activeRun ?? null;
    const hasPendingTurn = (tid: string) =>
      activeRun(tid) !== null ||
      s.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, tid))
        .all()
        .some((row) => row.state === 'pending');
    const settle = async (running: Promise<void>, tid = threadId) => {
      await running;
      for (let round = 0; round < 8; round += 1) {
        if (!hasPendingTurn(tid)) return;
        live.wake(tid);
        await live.idle();
      }
    };
    setCoordinatorSignal((signalled, kind) => {
      const target = liveCoordinators.get(signalled);
      if (kind === 'steer') target?.signalSteer(signalled);
      else target?.signalStop(signalled);
    });

    const mainThreadId = coordinatorThreadRow(s.svc, ensureChief(s.svc, teamId)).id;
    const historyMessageIds = new Set<string>();
    if (testCase.seed.priorMessages.length > 0) {
      if (lane.script === undefined || lane.markHistoryEnd === undefined) {
        throw new Error('case_needs_the_shim_bridge');
      }
      liveCoordinators.set(mainThreadId, live);
      for (const turn of historyTurns(testCase.seed.priorMessages)) {
        lane.script(turn.script, resolveSessionPlaceholders(s));
        const sent = await driver.chat(turn.user, { noWait: true, json: true });
        if (sent.code !== 0) throw new Error(`history_post_exit_${sent.code}`);
        live.wake(mainThreadId);
        await settle(live.idle(), mainThreadId);
      }
      lane.markHistoryEnd();
      const said = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, mainThreadId))
        .all()
        .filter((row) => row.role === 'user');
      for (const item of testCase.seed.todos) {
        if (item.mergeRequest === undefined) continue;
        const asked = said.find((row) => extractText(row.content)?.trim() === item.mergeRequest);
        if (asked === undefined) throw new Error(`merge request not in history: ${item.id}`);
        s.db
          .update(todoTable)
          .set({ mergeRequestMessageId: asked.id })
          .where(eq(todoTable.id, item.id))
          .run();
      }
      for (const row of s.db
        .select({ id: chiefMessage.id })
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, mainThreadId))
        .all()) {
        historyMessageIds.add(row.id);
      }
      for (const row of s.db.select({ id: todoTable.id }).from(todoTable).all()) {
        seededTodoIds.add(row.id);
      }
    }
    const liveWakeTodoId =
      testCase.trigger === 'wake_settle' ||
      testCase.trigger === 'wake_failed' ||
      testCase.trigger === 'wake_hand_back'
        ? (testCase.triggerTodoId ?? testCase.seed.todos[0]?.id)
        : undefined;
    const workerSessions = await seedWorkerSessions(
      s,
      store,
      testCase,
      mainThreadId,
      machineIds,
      liveWakeTodoId,
    );

    let threadId = '';
    if (testCase.trigger === 'user') {
      const channelProjectId = testCase.seed.channelProject
        ? projectMap.get(testCase.seed.channelProject)
        : undefined;
      const sent = await driver.chat(testCase.userPrompt, {
        ...(channelProjectId ? { project: channelProjectId } : {}),
        noWait: true,
        json: true,
      });
      if (sent.code !== 0) {
        return {
          caseId: testCase.id,
          stepStatus: 'error',
          model: modelLabel,
          toolCalls: [],
          createdTodos: [],
          replyTexts: [],
          notifications: [],
          askQuestions: [],
          scheduleNoUpdate: false,
          tokens: 0,
          wallMs: Date.now() - startedAt,
          incompleteReason: `thread_create_exit_${sent.code}`,
        };
      }
      threadId = (sent.json as { threadId?: string } | undefined)?.threadId ?? '';
      monitor.recordStage('cli_command_sent');
    } else if (testCase.trigger === 'schedule_reflect') {
      const now = Date.now();
      threadId = mainThreadId;
      const schedId = `sched-${now}`;
      s.db
        .insert(scheduleTable)
        .values({
          id: schedId,
          teamId,
          chiefThreadId: threadId,
          kind: 'cron',
          cron: '0 9 * * *',
          tz: 'UTC',
          prompt: testCase.userPrompt,
          enabled: true,
          createdAt: now - 30_000,
          nextRunAt: now,
          createdBy: s.user.id,
        })
        .run();
      const fired = scheduleChiefThreadTurn(s.svc, {
        scheduleId: schedId,
        teamId,
        threadId,
        prompt: testCase.userPrompt,
        createdBy: s.user.id,
        now,
        expectedNextRunAt: now,
        nextRunAt: now + 86_400_000,
        recurring: true,
      });
      if (fired !== 'fired') {
        return {
          caseId: testCase.id,
          stepStatus: 'error',
          model: modelLabel,
          toolCalls: [],
          createdTodos: [],
          replyTexts: [],
          notifications: [],
          askQuestions: [],
          scheduleNoUpdate: false,
          tokens: 0,
          wallMs: Date.now() - startedAt,
          incompleteReason: `schedule_fire_${fired}`,
        };
      }
    } else if (testCase.trigger === 'wake_settle' || testCase.trigger === 'wake_failed') {
      const sessionId =
        liveWakeTodoId !== undefined ? workerSessions.get(liveWakeTodoId) : undefined;
      if (sessionId === undefined) throw new Error(`No worker session to wake in ${testCase.id}`);
      threadId = mainThreadId;
      const closedStatus = testCase.trigger === 'wake_settle' ? 'completed' : 'failed';
      s.db
        .update(sessionTable)
        .set({ status: closedStatus })
        .where(eq(sessionTable.id, sessionId))
        .run();
      await syncOarWorkerTodoStatus(
        { ...s.svc, store, wakeCoalesceMs: 0 },
        { id: sessionId, teamId, kind: 'worker', parentChiefThreadId: mainThreadId },
        closedStatus,
      );
    } else if (testCase.trigger === 'wake_hand_back') {
      const sessionId =
        liveWakeTodoId !== undefined ? workerSessions.get(liveWakeTodoId) : undefined;
      if (sessionId === undefined)
        throw new Error(`No worker session to hand back in ${testCase.id}`);
      threadId = mainThreadId;
      const handBack = testCase.handBack ?? { reason: testCase.userPrompt };
      const lines = ['本任务已完成。', `HAND_BACK: ${handBack.reason}`];
      if (handBack.followUp) lines.push(`HAND_BACK_FOLLOW_UP: ${handBack.followUp}`);
      const existing = store.readAll(sessionId);
      const runEpoch = Math.max(1, ...existing.map((rec) => rec.runEpoch));
      store.appendServerOwnedSync({
        sessionId,
        runEpoch,
        records: [
          {
            oarSeq: existing.filter((rec) => rec.runEpoch === runEpoch).length,
            at: Date.now() - 1_000,
            kind: 'assistant',
            payload: { text: lines.join('\n') },
          },
        ],
      });
      s.db
        .update(sessionTable)
        .set({ status: 'completed' })
        .where(eq(sessionTable.id, sessionId))
        .run();
      await syncOarWorkerTodoStatus(
        { ...s.svc, store, wakeCoalesceMs: 0 },
        { id: sessionId, teamId, kind: 'worker', parentChiefThreadId: mainThreadId },
        'completed',
      );
    }

    liveCoordinators.set(threadId, live);
    live.wake(threadId);
    let running = live.idle();
    let followUpProblem: string | undefined;
    for (const followUp of testCase.followUps) {
      if (followUp.when === 'mid_turn') {
        const reached = await Promise.race([
          lane.firstRequest.then(() => true),
          running.then(() => false),
        ]);
        if (!reached || activeRun() === null) {
          followUpProblem = 'mid_turn_gate_not_reached';
          break;
        }
      } else {
        lane.release();
        await settle(running);
      }
      const sent = await applyFollowUp(driver, threadId, followUp);
      if (sent !== null) {
        followUpProblem = sent;
        break;
      }
      live.wake(threadId);
      running = Promise.all([running, live.idle()]).then(() => {});
    }
    lane.release();
    await settle(running);
    monitor.recordStage('coordinator_turn');

    const threadSessionId =
      s.db
        .select({ sessionId: chiefThread.sessionId })
        .from(chiefThread)
        .where(eq(chiefThread.id, threadId))
        .get()?.sessionId ?? '';
    if (threadSessionId !== '') {
      monitor.recordStreamRecords(store.readAll(threadSessionId));
    }
    monitor.recordStage('stream_collected');

    const msgs = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt))
      .all()
      .filter((row) => !historyMessageIds.has(row.id));

    const laneCalls = lane.observedCalls?.();
    const rowCalls: ObservedToolCall[] = [];
    const replyTexts: string[] = [];
    const askQuestions: string[] = [];

    for (const row of msgs) {
      const c = row.content as Record<string, unknown> | string | null;
      if (typeof c === 'string') {
        try {
          const parsed = JSON.parse(c) as Record<string, unknown>;
          if (parsed.kind === 'ask_user_question' && Array.isArray(parsed.questions)) {
            askQuestions.push(JSON.stringify(parsed.questions));
            continue;
          }
        } catch {}
        if (row.role === 'assistant') {
          const txt = extractText(c)?.trim();
          if (txt) replyTexts.push(txt);
        }
        continue;
      }
      if (c && typeof c === 'object') {
        if (c.kind === 'toolcall' && 'call' in c) {
          const parsed = toolCallRecordSchema.safeParse(c.call);
          if (parsed.success) {
            const call = parsed.data;
            const resultText =
              typeof call.result === 'string' ? call.result : JSON.stringify(call.result);
            const rawArgs =
              call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
                ? (call.arguments as Record<string, unknown>)
                : {};
            const unwrapped = unwrapObservedToolCall(call.name, rawArgs);
            rowCalls.push({
              name: unwrapped.name,
              arguments: unwrapped.arguments,
              ...(resultText !== undefined ? { result: resultText.slice(0, 1500) } : {}),
              ...(call.isError === true ? { isError: true as const } : {}),
            });
          }
          continue;
        }
        if (c.kind === 'ask_user_question' && Array.isArray(c.questions)) {
          askQuestions.push(JSON.stringify(c.questions));
          continue;
        }
        if (row.role === 'assistant') {
          const txt = extractText(c)?.trim();
          if (txt) replyTexts.push(txt);
        }
      }
    }

    const todosAfter = s.db.select().from(todoTable).all();
    const todoBySession = new Map(
      todosAfter.flatMap((t) => (t.latestBuildId !== null ? [[t.latestBuildId, t] as const] : [])),
    );
    const todoById = new Map(todosAfter.map((t) => [t.id, t] as const));
    const toolCalls = (laneCalls ?? rowCalls).map((call): ObservedToolCall => {
      const sessionId = call.arguments.sessionId;
      const todoId = call.arguments.todoId;
      const target =
        typeof sessionId === 'string'
          ? todoBySession.get(sessionId)
          : typeof todoId === 'string'
            ? todoById.get(todoId)
            : undefined;
      return target === undefined
        ? call
        : { ...call, arguments: { ...call.arguments, todoId: target.id, todoTitle: target.title } };
    });
    const failedToolCalls = toolCalls
      .filter((call) => call.isError === true)
      .map((call) => call.name);
    const spoken = replyTexts.filter(
      (text) => !isStrictNoop(text, { isDirectUserTurn: testCase.trigger === 'user' }),
    );
    const notifications = testCase.trigger === 'user' ? [] : spoken;
    const plainQuestions = spoken.filter((text) => /[?？]/.test(text));
    const quickReplies = liveQuickReplies(msgs, { running: false });

    const projectById = new Map(
      s.db
        .select({ id: projectTable.id, name: projectTable.name })
        .from(projectTable)
        .all()
        .map((p) => [p.id, p.name] as const),
    );
    const dispatchArgs = toolCalls
      .filter((t) => t.name === 'dispatch_task')
      .map((t) => t.arguments);
    const createdTodos: CreatedTodoObservation[] = todosAfter
      .filter((t) => !seededTodoIds.has(t.id))
      .map((t, index) => {
        const arg =
          dispatchArgs.find((candidate) => candidate.title === t.title) ??
          dispatchArgs[index] ??
          {};
        return {
          id: t.id,
          project: t.projectId ? (projectById.get(t.projectId) ?? t.projectId) : '(none)',
          title: t.title,
          phase: t.phase,
          output: t.output,
          withPlan: t.hasPlan,
          start: t.latestBuildId !== null,
          briefing: typeof arg.prompt === 'string' ? arg.prompt : null,
          spec: t.spec ?? '',
        };
      });

    const usageRows = s.db
      .select()
      .from(chiefTurnUsage)
      .where(eq(chiefTurnUsage.threadId, threadId))
      .all();
    const tokens = usageRows.reduce((sum, u) => sum + u.input + u.output, 0);
    const scheduleNoUpdate = !toolCalls.some(
      (call) => call.name === 'automations' && call.arguments.action !== 'list',
    );

    const requiredStages =
      testCase.trigger === 'user'
        ? ['cli_driver_boot', 'cli_command_sent', 'coordinator_turn', 'stream_collected']
        : ['cli_driver_boot', 'coordinator_turn', 'stream_collected'];
    const chainTrace = monitor.finalizeAndAssert({ requiredStages });
    const bridgeError = lane.lastBridgeError?.();
    const incompleteReason =
      followUpProblem ??
      machineReplyProblem ??
      (bridgeError !== undefined ? `bridge_error:${bridgeError.slice(0, 160)}` : undefined) ??
      (testCase.expect.mustReplyNotMatch.length > 0 && lane.brokenEnvelopes() > 0
        ? 'shim_envelope_broken'
        : undefined) ??
      (!chainTrace.ok ? `chain_trace_violation:${chainTrace.violations.join(' | ')}` : undefined);

    return {
      caseId: testCase.id,
      stepStatus:
        incompleteReason !== undefined ? 'failed' : activeRun() !== null ? 'claimed' : 'done',
      model: modelLabel,
      toolCalls,
      createdTodos,
      shippedTodoIds: s.db
        .select({ id: sessionTable.id, ship: sessionTable.ship })
        .from(sessionTable)
        .all()
        .flatMap((row) => (row.ship === null ? [] : [todoBySession.get(row.id)?.id ?? row.id])),
      replyTexts: spoken,
      notifications,
      askQuestions,
      quickReplies,
      plainQuestions,
      questionCards: askQuestions,
      failedToolCalls,
      scheduleNoUpdate,
      tokens,
      wallMs: Date.now() - startedAt,
      ...(incompleteReason !== undefined ? { incompleteReason } : {}),
      chainTrace,
    };
  } catch (err) {
    return {
      caseId: testCase.id,
      stepStatus: 'error',
      model: modelLabel,
      toolCalls: [],
      createdTodos: [],
      replyTexts: [],
      notifications: [],
      askQuestions: [],
      scheduleNoUpdate: false,
      tokens: 0,
      wallMs: Date.now() - startedAt,
      incompleteReason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    lane.release();
    for (const [id, registered] of liveCoordinators) {
      if (registered === coordinator) liveCoordinators.delete(id);
    }
    await coordinator?.close();
    await driver.close();
    releaseTestTempDir(storageDir);
  }
}

export async function runBehaviorSuite(
  options: {
    split?: 'all' | BehaviorSplit;
    pillars?: readonly BehaviorPillar[];
    families?: readonly BehaviorFamily[];
    ids?: readonly string[];
    repeats?: number;
    concurrency?: number;
    suitePath?: string;
    verbose?: boolean;
    observationsDir?: string | undefined;
    includeGaps?: boolean;
    decide?: DecideModelTurn;
  } = {},
): Promise<BehaviorRunReport> {
  const suite = loadBehaviorSuite(options.suitePath);
  const split = options.split ?? 'all';
  const repeats = Math.max(1, options.repeats ?? DEFAULT_REPEATS);
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 3));
  const selected = suite.cases.filter((c) => {
    if (split !== 'all' && c.split !== split) return false;
    if (options.pillars && options.pillars.length > 0 && !options.pillars.includes(c.pillar))
      return false;
    if (
      options.families &&
      options.families.length > 0 &&
      (c.family === undefined || !options.families.includes(c.family))
    )
      return false;
    if (options.ids && options.ids.length > 0 && !options.ids.includes(c.id)) return false;
    return true;
  });
  const skippedForGaps =
    options.includeGaps === true
      ? []
      : selected
          .filter((c) => c.requires.length > 0)
          .map((c) => ({ caseId: c.id, requires: [...c.requires] }));
  const cases = selected.filter((c) => options.includeGaps === true || c.requires.length === 0);

  const shimDir = mkdtempSync('/tmp/cairn-l2-eval-');
  writeFileSync(
    join(shimDir, 'opencode.json'),
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      agent: {
        shim: {
          mode: 'primary',
          prompt:
            'You are executing an API chat-completions turn for Cairn Coordinator. Never invoke built-in tools; reply ONLY with the requested JSON object.',
          permission: { '*': 'deny' },
        },
      },
    }),
  );

  const models = resolveModelSequence();
  const externalBaseUrl = process.env.CAIRN_BEHAVIOR_BASE_URL;
  const bridge = externalBaseUrl ? null : await startShimBridge(shimDir, models, options.decide);
  const bridgeUrl = externalBaseUrl ?? bridge?.url ?? '';

  try {
    setCoordinatorWake(() => {});
    const queue = cases.flatMap((testCase) =>
      Array.from({ length: repeats }, (_, r) => ({ testCase, repeatIndex: r })),
    );
    const trials: BehaviorTrialResult[] = new Array(queue.length);
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= queue.length) return;
        const job = queue[index];
        if (!job) return;
        const label = bridge ? bridge.getActiveModel() : (models[0] ?? 'external');
        const laneForTrial = () =>
          bridge?.openCase({
            ...(job.testCase.modelFaults !== undefined ? { faults: job.testCase.modelFaults } : {}),
            holdFirstResponse: job.testCase.followUps.some((f) => f.when === 'mid_turn'),
          }) ?? bridgeUrl;
        const logger = options.verbose === true ? stderrLogger(job.testCase.id) : SILENT_LOGGER;
        let obs = await runBehaviorCase(job.testCase, laneForTrial(), label, false, logger);
        if (obs.incompleteReason) {
          console.log(
            `[L2] RETRY ${job.testCase.id}#${job.repeatIndex + 1} (${obs.incompleteReason})`,
          );
          obs = await runBehaviorCase(job.testCase, laneForTrial(), label, false, logger);
        }
        const graded = gradeBehaviorTrial(job.testCase, obs, job.repeatIndex);
        trials[index] = graded;
        if (options.observationsDir !== undefined) {
          mkdirSync(options.observationsDir, { recursive: true });
          writeFileSync(
            join(options.observationsDir, `${job.testCase.id}.${job.repeatIndex + 1}.json`),
            JSON.stringify({ ...obs, failures: graded.failures }, null, 2),
          );
        }
        console.log(
          `[L2] ${graded.passed ? 'PASS' : 'FAIL'} ${job.testCase.id}#${job.repeatIndex + 1} (${job.testCase.pillar}/${job.testCase.polarity}/${job.testCase.split}) tokens=${graded.tokens} wallMs=${graded.wallMs}${graded.failures.length > 0 ? ` failures=${graded.failures.join(',')}` : ''}`,
        );
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()),
    );
    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      model: bridge ? bridge.getActiveModel() : (models[0] ?? 'external'),
      repeats,
      split,
      skippedForGaps,
      summary: summarizeBehaviorRun(trials),
      trials,
    };
  } finally {
    await bridge?.close();
    rmSync(shimDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv: readonly string[]) {
  const get = (name: string): string | undefined => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  return {
    split: (get('split') as 'all' | BehaviorSplit | undefined) ?? 'all',
    pillars: get('pillar')
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) as BehaviorPillar[] | undefined,
    families: get('family')
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) as BehaviorFamily[] | undefined,
    ids: get('ids')
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    repeats: Number(get('repeats') ?? String(DEFAULT_REPEATS)),
    concurrency: Number(get('concurrency') ?? '3'),
    out: get('out'),
    verbose: argv.includes('--verbose'),
    includeGaps: argv.includes('--include-gaps'),
    observationsDir: get('observations'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  runBehaviorSuite(opts)
    .then((report) => {
      if (opts.out) {
        mkdirSync(dirname(resolve(opts.out)), { recursive: true });
        writeFileSync(resolve(opts.out), JSON.stringify(report, null, 2));
      }
      console.log('\n=== LAYER 2 BEHAVIOR EVAL SUMMARY ===');
      console.log(JSON.stringify(report.summary, null, 2));
      if ((report.skippedForGaps ?? []).length > 0) {
        console.log('\n=== SKIPPED: the live Coordinator has no tool for these yet ===');
        for (const skipped of report.skippedForGaps ?? []) {
          console.log(`${skipped.caseId}: ${skipped.requires.join(', ')}`);
        }
      }
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
