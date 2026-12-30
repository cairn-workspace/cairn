import { isExternalConnectorToolName, TOOL_NAMES } from '@cairn/shared';
import quickjsSinglefilePkg from '@jitl/quickjs-singlefile-cjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import {
  assertSecretAcl,
  type HostToolDefinition,
  type HostToolsSessionAcl,
  invokeWithBudget,
  isRecord,
  isToolPermitted,
  messageOf,
  normalizeToolOutputForSandbox,
  type ParsedQuickJsError,
  parseQuickJsError,
  safeJsonStringify,
  validateToolArguments,
} from './mcp-host-helpers.js';
import { type McpResultGate, QUERY_RESULT_TOOL_NAME } from './mcp-result-gate.js';
import {
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
  type ToolEconomyCandidate,
} from './mcp-tool-economy.js';

export const MCP_EXECUTE_JS_NAME = TOOL_NAMES.mcpExecuteJs;
export const DEFAULT_CODE_MODE_TIMEOUT_MS = 15_000;
export const DEFAULT_CODE_MODE_MAX_TIMEOUT_MS = 30_000;
export const DEFAULT_CODE_MODE_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CODE_MODE_MAX_STACK_BYTES = 1024 * 1024;
export const DEFAULT_CODE_MODE_MAX_CALLS = 25;

const MAX_LOG_ENTRIES = 100;
const MAX_LOG_ENTRY_CHARS = 1024;
const MAX_TOTAL_LOG_CHARS = 16 * 1024;
const WRAPPER_PREFIX = '(async () => {"use strict"; ';
const SCRIPT_FILENAME = 'codemode.js';
const BLOCKED_META_TOOLS = new Set<string>([
  MCP_EXECUTE_JS_NAME,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
  QUERY_RESULT_TOOL_NAME,
]);

export interface CodeModeOptions {
  readonly enabled?: boolean;
  readonly defaultTimeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly memoryLimitBytes?: number;
  readonly maxCalls?: number;
}

export interface ExecuteCodeModeInput {
  readonly code: string;
  readonly timeoutMs?: number;
  readonly getTools: () => readonly HostToolDefinition[];
  readonly acl?: HostToolsSessionAcl;
  readonly resultGate: McpResultGate;
  readonly toolCallBudgetMs?: number | null;
  readonly options?: CodeModeOptions;
}

export type CodeModeExecutionResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export const MCP_EXECUTE_JS_DESCRIPTOR: ToolEconomyCandidate = {
  name: MCP_EXECUTE_JS_NAME,
  description:
    'Execute an async JavaScript body inside a QuickJS WASM sandbox with top-level await and return. Call any permitted session tool via await tools.<toolName>(args), await tools["name"](args), or await call(name, args), and use await Promise.all([...]) to fan out concurrent reads, filter/aggregate large JSON payloads in-sandbox, or run conditional follow-up calls in one turn. JSON tool outputs auto-parse to objects/arrays. Guardrails: 64MB RAM, 15s default / 30s max timeout, max 25 tool calls, no Node/filesystem/network globals.',
  inputSchema: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description:
          'JavaScript async function body (top-level await and return supported). Call permitted tools via await tools.<tool_name>(args) or await call(name, args).',
      },
      timeoutMs: {
        type: 'number',
        description: 'Optional execution timeout in milliseconds (default 15000, max 30000).',
      },
    },
    required: ['code'],
    additionalProperties: false,
  },
  alwaysLoad: true,
};

class CodeModeSandboxError extends Error {
  readonly parsed: ParsedQuickJsError;
  constructor(parsed: ParsedQuickJsError) {
    super(parsed.message);
    this.parsed = parsed;
  }
}

let quickjsModulePromise: Promise<QuickJSWASMModule> | undefined;

const isQuickJsSyncVariant = (v: unknown): v is QuickJSSyncVariant =>
  isRecord(v) &&
  v.type === 'sync' &&
  typeof v.importFFI === 'function' &&
  typeof v.importModuleLoader === 'function';

function loadQuickJsModule(): Promise<QuickJSWASMModule> {
  if (quickjsModulePromise === undefined) {
    const pkg: unknown = quickjsSinglefilePkg;
    const variant = isQuickJsSyncVariant(pkg)
      ? pkg
      : isRecord(pkg) && isQuickJsSyncVariant(pkg.default)
        ? pkg.default
        : undefined;
    if (variant === undefined) {
      return Promise.reject(new Error('Failed to load QuickJS singlefile WASM variant'));
    }
    quickjsModulePromise = newQuickJSWASMModuleFromVariant(variant).catch((error: unknown) => {
      quickjsModulePromise = undefined;
      throw error;
    });
  }
  return quickjsModulePromise;
}

const wasmHeapBytes = (mod: QuickJSWASMModule): number => {
  try {
    return mod.getWasmMemory().buffer.byteLength;
  } catch {
    return 0;
  }
};

const SANDBOX_BOOTSTRAP = `(() => {
  const hostCall = globalThis.__hostCall, hostLog = globalThis.__hostLog;
  delete globalThis.__hostCall; delete globalThis.__hostLog;
  const invoke = (name, args) => hostCall(String(name), args === undefined ? '{}' : JSON.stringify(args)).then((raw) => {
    const env = JSON.parse(raw);
    if (!env.ok) throw new Error(env.error || 'Tool call failed');
    return env.value;
  });
  const fmt = (arg) => { if (typeof arg === 'string') return arg; try { return JSON.stringify(arg); } catch { return String(arg); } };
  globalThis.call = (name, args) => invoke(name, args);
  globalThis.tools = new Proxy(Object.create(null), {
    get(_t, prop) { return typeof prop !== 'string' || prop === 'then' || prop === 'toJSON' ? undefined : (args) => invoke(prop, args); },
  });
  globalThis.console = Object.freeze({
    log: (...a) => hostLog('log', a.map(fmt).join(' ')),
    info: (...a) => hostLog('info', a.map(fmt).join(' ')),
    warn: (...a) => hostLog('warn', a.map(fmt).join(' ')),
    error: (...a) => hostLog('error', a.map(fmt).join(' ')),
  });
})();`;

const buildErrorResponse = (
  parsed: ParsedQuickJsError,
  logs: readonly string[],
): CodeModeExecutionResult => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        error: parsed.message,
        ...(parsed.line !== undefined ? { line: parsed.line } : {}),
        ...(parsed.column !== undefined ? { column: parsed.column } : {}),
        ...(logs.length > 0 ? { logs } : {}),
      }),
    },
  ],
  isError: true,
});

function resolveTimeoutMs(
  requested: number | undefined,
  options: CodeModeOptions | undefined,
): number {
  const def = Math.max(1, Math.floor(options?.defaultTimeoutMs ?? DEFAULT_CODE_MODE_TIMEOUT_MS));
  const max = Math.max(def, Math.floor(options?.maxTimeoutMs ?? DEFAULT_CODE_MODE_MAX_TIMEOUT_MS));
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) return def;
  return Math.min(max, Math.max(1, Math.floor(requested)));
}

function serializeFinalOutput(value: unknown, logs: readonly string[]): string {
  if (logs.length > 0) {
    return safeJsonStringify(
      { result: value === undefined ? null : value, logs },
      JSON.stringify({ result: String(value), logs }),
    );
  }
  if (value === undefined) return 'null';
  return typeof value === 'string' ? value : safeJsonStringify(value, String(value));
}

function safeDispose(resource: { dispose(): void } | undefined): void {
  try {
    resource?.dispose();
  } catch {
    // Ignore disposal errors after OOM or forced timeout interruption.
  }
}

const toParsedError = (err: unknown): ParsedQuickJsError =>
  err instanceof CodeModeSandboxError ? err.parsed : { message: messageOf(err) };

export function shouldEnableCodeModeForTools(
  options: CodeModeOptions | undefined,
  permittedTools: readonly { readonly name: string }[],
): boolean {
  if (permittedTools.length === 0) return false;
  if (options?.enabled === false) return false;
  if (options?.enabled === true) return true;
  return permittedTools.some((tool) => isExternalConnectorToolName(tool.name));
}

export async function executeCodeModeScript(
  input: ExecuteCodeModeInput,
): Promise<CodeModeExecutionResult> {
  const timeoutMs = resolveTimeoutMs(input.timeoutMs, input.options);
  const memoryLimitBytes = Math.max(
    1024 * 1024,
    Math.floor(input.options?.memoryLimitBytes ?? DEFAULT_CODE_MODE_MEMORY_LIMIT_BYTES),
  );
  const maxCalls = Math.max(1, Math.floor(input.options?.maxCalls ?? DEFAULT_CODE_MODE_MAX_CALLS));

  const logs: string[] = [];
  let totalLogChars = 0;
  let callCount = 0;
  let runtime: QuickJSRuntime | undefined;
  let vm: QuickJSContext | undefined;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guardState = { timedOut: false, memoryExceeded: false, timeoutMs, memoryLimitBytes };
  const pendingDeferreds = new Set<QuickJSDeferredPromise>();
  const handlesToDispose: QuickJSHandle[] = [];

  try {
    const quickjs = await loadQuickJsModule();
    runtime = quickjs.newRuntime();
    runtime.setMemoryLimit(memoryLimitBytes);
    runtime.setMaxStackSize(DEFAULT_CODE_MODE_MAX_STACK_BYTES);
    const deadline = Date.now() + timeoutMs;
    runtime.setInterruptHandler(() => {
      if (wasmHeapBytes(quickjs) > memoryLimitBytes) {
        guardState.memoryExceeded = true;
        return true;
      }
      if (Date.now() > deadline) {
        guardState.timedOut = true;
        return true;
      }
      return false;
    });
    vm = runtime.newContext();

    let rejectFatal: ((err: CodeModeSandboxError) => void) | undefined;
    const fatalPromise = new Promise<never>((_r, reject) => {
      rejectFatal = reject;
    });

    const drainJobs = (): boolean => {
      if (disposed || runtime === undefined || vm === undefined) return false;
      for (;;) {
        const jobRes = runtime.executePendingJobs();
        if (jobRes.error) {
          const dumped = vm.dump(jobRes.error);
          jobRes.error.dispose();
          rejectFatal?.(
            new CodeModeSandboxError(parseQuickJsError(dumped, WRAPPER_PREFIX.length, guardState)),
          );
          return false;
        }
        if (jobRes.value === 0) return true;
      }
    };

    const failEnv = (error: string) => JSON.stringify({ ok: false, error });
    const invokeInnerTool = async (name: string, argsJson: string): Promise<string> => {
      if (BLOCKED_META_TOOLS.has(name)) {
        return failEnv(`cannot invoke meta-tool ${name} recursively`);
      }
      callCount += 1;
      if (callCount > maxCalls) {
        return failEnv(`${MCP_EXECUTE_JS_NAME} exceeded maximum tool call limit (${maxCalls})`);
      }
      let rawArgs: unknown = {};
      if (argsJson.trim() !== '') {
        try {
          rawArgs = JSON.parse(argsJson);
        } catch {
          return failEnv(`tool ${name} received invalid JSON arguments`);
        }
      }
      const tool = input.getTools().find((c) => c.name === name);
      if (tool === undefined) return failEnv(`unknown tool: ${name}`);
      if (!isToolPermitted(tool, input.acl)) {
        return failEnv(`tool ${name} is not permitted for this session`);
      }
      const validated = validateToolArguments(tool.name, tool.inputSchema, rawArgs);
      if (!validated.ok) return failEnv(validated.message);
      try {
        assertSecretAcl(tool.name, validated.arguments, input.acl);
        const output = await invokeWithBudget(
          tool.name,
          () => tool.invoke(validated.arguments),
          input.toolCallBudgetMs,
        );
        const value = normalizeToolOutputForSandbox(output);
        return safeJsonStringify(
          { ok: true, value },
          JSON.stringify({ ok: true, value: String(value) }),
        );
      } catch (error) {
        return failEnv(messageOf(error));
      }
    };

    const hostCallFn = vm.newFunction('__hostCall', (nameHandle, argsHandle) => {
      if (vm === undefined) throw new Error('sandbox disposed');
      const deferred = vm.newPromise();
      pendingDeferreds.add(deferred);
      const toolName = vm.getString(nameHandle);
      const argsJson = argsHandle !== undefined ? vm.getString(argsHandle) : '{}';
      void invokeInnerTool(toolName, argsJson).then((envJson) => {
        if (disposed || vm === undefined || !pendingDeferreds.has(deferred)) return;
        pendingDeferreds.delete(deferred);
        try {
          const strHandle = vm.newString(envJson);
          deferred.resolve(strHandle);
          strHandle.dispose();
          deferred.dispose();
          drainJobs();
        } catch (error) {
          safeDispose(deferred);
          rejectFatal?.(new CodeModeSandboxError({ message: messageOf(error) }));
        }
      });
      return deferred.handle;
    });
    const hostLogFn = vm.newFunction('__hostLog', (levelHandle, msgHandle) => {
      if (
        vm === undefined ||
        logs.length >= MAX_LOG_ENTRIES ||
        totalLogChars >= MAX_TOTAL_LOG_CHARS
      ) {
        return;
      }
      const level = vm.getString(levelHandle);
      const msg = msgHandle !== undefined ? vm.getString(msgHandle) : '';
      const entry = `${level === 'log' ? '' : `[${level}] `}${msg.slice(0, MAX_LOG_ENTRY_CHARS)}`;
      totalLogChars += entry.length;
      logs.push(entry);
    });
    handlesToDispose.push(hostCallFn, hostLogFn);
    vm.setProp(vm.global, '__hostCall', hostCallFn);
    vm.setProp(vm.global, '__hostLog', hostLogFn);

    const bootstrapRes = vm.evalCode(SANDBOX_BOOTSTRAP, 'bootstrap.js');
    if (bootstrapRes.error) {
      const dumped = vm.dump(bootstrapRes.error);
      bootstrapRes.error.dispose();
      return buildErrorResponse(parseQuickJsError(dumped, WRAPPER_PREFIX.length, guardState), logs);
    }
    bootstrapRes.value.dispose();

    const evalRes = vm.evalCode(`${WRAPPER_PREFIX}${input.code}\n})()`, SCRIPT_FILENAME);
    if (evalRes.error) {
      const dumped = vm.dump(evalRes.error);
      evalRes.error.dispose();
      return buildErrorResponse(parseQuickJsError(dumped, WRAPPER_PREFIX.length, guardState), logs);
    }
    const resolvedPromise = vm.resolvePromise(evalRes.value);
    evalRes.value.dispose();

    const timeoutPromise = new Promise<never>((_r, reject) => {
      timer = setTimeout(
        () => {
          guardState.timedOut = true;
          reject(new CodeModeSandboxError({ message: `Execution timed out after ${timeoutMs}ms` }));
        },
        Math.max(1, deadline - Date.now()),
      );
      timer.unref?.();
    });

    if (!drainJobs()) {
      try {
        await fatalPromise;
      } catch (err) {
        return buildErrorResponse(toParsedError(err), logs);
      }
    }
    let settled: Awaited<typeof resolvedPromise>;
    try {
      settled = await Promise.race([resolvedPromise, timeoutPromise, fatalPromise]);
    } catch (err) {
      return buildErrorResponse(toParsedError(err), logs);
    }
    if (settled.error) {
      const dumped = vm.dump(settled.error);
      settled.error.dispose();
      return buildErrorResponse(parseQuickJsError(dumped, WRAPPER_PREFIX.length, guardState), logs);
    }
    const dumpedValue = vm.dump(settled.value);
    settled.value.dispose();
    if (wasmHeapBytes(quickjs) > memoryLimitBytes) {
      guardState.memoryExceeded = true;
      return buildErrorResponse(parseQuickJsError(null, WRAPPER_PREFIX.length, guardState), logs);
    }
    return {
      content: [
        {
          type: 'text',
          text: input.resultGate.gate(MCP_EXECUTE_JS_NAME, serializeFinalOutput(dumpedValue, logs))
            .text,
        },
      ],
    };
  } catch (error) {
    return buildErrorResponse({ message: messageOf(error) }, logs);
  } finally {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    for (const d of pendingDeferreds) safeDispose(d);
    pendingDeferreds.clear();
    for (const h of handlesToDispose) safeDispose(h);
    safeDispose(vm);
    safeDispose(runtime);
    if (guardState.memoryExceeded) quickjsModulePromise = undefined;
  }
}
