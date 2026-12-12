import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const MAX_DEVIN_STDOUT_BUFFER_BYTES = 1024 * 1024;
const MAX_DEVIN_STDERR_CHARS = 64 * 1024;

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_DEVIN_MODELS,
  type DevinSubscriptionModel,
  devinCatalogFamilies,
  devinInferredThinking,
  devinSweVariant,
} from '@cairn/shared';
import {
  childEnv,
  collectLines,
  DEFAULT_DEVIN_TIMEOUT_MS,
  devinBin,
  errorReason,
} from './devin-cli.js';

const MAX_MODEL_UPDATE_WAIT_MS = 2_000;
const MAX_MODELS = 2000;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_MODEL_NAME_LENGTH = 256;
const SUPPORTS_IMAGES_META = 'cognition.ai/supportsImages';

type Reason = 'auth' | 'timeout' | 'unavailable' | 'failed';
type Failure = { ok: false; reason: Reason };
export type DevinSubscriptionModelsResult =
  | { ok: true; models: DevinSubscriptionModel[] }
  | Failure;

interface AcpModelOption {
  value: string;
  name: string;
  supportsImages?: boolean;
}

function failure(text: string): Failure {
  return { ok: false, reason: errorReason(text).reason ?? 'failed' };
}

function acpFailure(error: { code?: number; message?: string }): Failure {
  return error.code === -32000 ? { ok: false, reason: 'auth' } : failure(error.message ?? '');
}

function stringOf(value: unknown, max: number, token: string): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    !value.includes(token)
    ? value
    : undefined;
}

function modelOptionsOf(configOptions: unknown, token: string): AcpModelOption[] {
  if (!Array.isArray(configOptions)) return [];
  const options: AcpModelOption[] = [];
  for (const option of configOptions) {
    if (typeof option !== 'object' || option === null) continue;
    const record = option as { category?: unknown; type?: unknown; options?: unknown };
    if (record.category !== 'model' || record.type !== 'select' || !Array.isArray(record.options)) {
      continue;
    }
    for (const entry of record.options) {
      if (typeof entry !== 'object' || entry === null) continue;
      const candidates =
        'value' in entry ? [entry] : ((entry as { options?: unknown }).options ?? []);
      if (!Array.isArray(candidates)) continue;
      for (const candidate of candidates) {
        if (typeof candidate !== 'object' || candidate === null) continue;
        const { value, name, _meta } = candidate as {
          value?: unknown;
          name?: unknown;
          _meta?: unknown;
        };
        const id = stringOf(value, MAX_MODEL_ID_LENGTH, token);
        if (id === undefined) continue;
        const label = typeof name === 'string' && name !== '' ? name : id;
        if (stringOf(label, MAX_MODEL_NAME_LENGTH, token) === undefined) continue;
        const supportsImages =
          typeof _meta === 'object' && _meta !== null
            ? (_meta as Record<string, unknown>)[SUPPORTS_IMAGES_META]
            : undefined;
        options.push({
          value: id,
          name: label,
          ...(typeof supportsImages === 'boolean' ? { supportsImages } : {}),
        });
      }
    }
  }
  return options;
}

function acpModelOptions(
  home: string,
  token: string,
  timeoutMs: number,
  updateWaitMs: number,
): Promise<{ ok: true; options: AcpModelOption[] } | Failure> {
  return new Promise((resolve) => {
    const bin = devinBin(['acp', '--process-model', 'in-process']);
    const child = spawn(bin.command, bin.args, {
      cwd: home,
      env: childEnv(home, token),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let settled = false;
    let sessionId: string | undefined;
    let updateDeadline: ReturnType<typeof setTimeout> | undefined;
    let output = '';
    let buffer = '';
    const stderrDecoder = new StringDecoder('utf8');
    const byValue = new Map<string, AcpModelOption>();
    const bufferedUpdates = new Map<string, AcpModelOption[]>();
    const merge = (options: AcpModelOption[]) => {
      for (const option of options) {
        if (byValue.size >= MAX_MODELS) break;
        if (!byValue.has(option.value)) byValue.set(option.value, option);
      }
    };
    const finish = (result: { ok: true; options: AcpModelOption[] } | Failure) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(updateDeadline);
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve(result);
    };
    const finishOptions = () =>
      finish(
        byValue.size > 0
          ? { ok: true, options: [...byValue.values()] }
          : { ok: false, reason: 'failed' },
      );
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);
    timer.unref?.();
    const write = (id: number, method: string, params: unknown) => {
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch {
        finish({ ok: false, reason: 'failed' });
      }
    };
    const onMessage = (line: string) => {
      let message: {
        id?: number;
        method?: string;
        params?: {
          sessionId?: unknown;
          update?: { sessionUpdate?: unknown; configOptions?: unknown };
        };
        result?: { authMethods?: { id?: unknown }[]; sessionId?: unknown; configOptions?: unknown };
        error?: { code?: number; message?: string };
      };
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.method === 'session/update') {
        const update = message.params?.update;
        const updateSession = message.params?.sessionId;
        if (update?.sessionUpdate !== 'config_option_update' || typeof updateSession !== 'string') {
          return;
        }
        const options = modelOptionsOf(update.configOptions, token);
        if (options.length === 0) return;
        if (sessionId === undefined) {
          if (bufferedUpdates.has(updateSession) || bufferedUpdates.size < 16) {
            bufferedUpdates.set(
              updateSession,
              [...(bufferedUpdates.get(updateSession) ?? []), ...options].slice(0, MAX_MODELS),
            );
          }
        } else if (sessionId === updateSession) {
          merge(options);
        }
        return;
      }
      if (message.id === 1) {
        if (message.error !== undefined) {
          finish(acpFailure(message.error));
          return;
        }
        const methods = (message.result?.authMethods ?? [])
          .map((method) => method.id)
          .filter((id): id is string => typeof id === 'string');
        const methodId = methods.find((id) => /devin|key|token/i.test(id)) ?? methods[0] ?? null;
        if (methodId !== null) {
          write(2, 'authenticate', { methodId, _meta: { api_key: token } });
        } else {
          write(3, 'session/new', { cwd: home, mcpServers: [] });
        }
        return;
      }
      if (message.id === 2) {
        if (message.error !== undefined) {
          finish(acpFailure(message.error));
          return;
        }
        write(3, 'session/new', { cwd: home, mcpServers: [] });
        return;
      }
      if (message.id === 3) {
        if (message.error !== undefined) {
          finish(acpFailure(message.error));
          return;
        }
        const openedSessionId = message.result?.sessionId;
        if (typeof openedSessionId !== 'string' || openedSessionId === '') {
          finish({ ok: false, reason: 'failed' });
          return;
        }
        sessionId = openedSessionId;
        merge(modelOptionsOf(message.result?.configOptions, token));
        const earlier = bufferedUpdates.get(sessionId);
        if (earlier !== undefined) merge(earlier);
        updateDeadline = setTimeout(finishOptions, updateWaitMs);
        updateDeadline.unref?.();
      }
    };
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ ok: false, reason: error.code === 'ENOENT' ? 'unavailable' : 'failed' });
    });
    child.stdin.on('error', () => finish({ ok: false, reason: 'failed' }));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (settled) return;
      const { lines, rest } = collectLines(buffer + chunk);
      buffer = rest;
      for (const line of lines) {
        if (settled) return;
        if (line.trim() !== '') onMessage(line);
      }
      if (Buffer.byteLength(buffer, 'utf8') > MAX_DEVIN_STDOUT_BUFFER_BYTES) {
        finish({ ok: false, reason: 'failed' });
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled) return;
      const text = stderrDecoder.write(chunk);
      if (output.length < MAX_DEVIN_STDERR_CHARS) {
        output = (output + text).slice(0, MAX_DEVIN_STDERR_CHARS);
      }
    });
    child.on('close', (code) => {
      const tailStderr = stderrDecoder.end();
      if (tailStderr !== '' && output.length < MAX_DEVIN_STDERR_CHARS) {
        output = (output + tailStderr).slice(0, MAX_DEVIN_STDERR_CHARS);
      }
      if (sessionId !== undefined && code === 0) {
        finishOptions();
        return;
      }
      finish(code === 0 ? { ok: false, reason: 'failed' } : failure(output));
    });
    write(1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { session: {}, fs: { readTextFile: false, writeTextFile: false } },
    });
  });
}

function staticDevinModel(option: AcpModelOption): DevinSubscriptionModel {
  const baseId = devinSweVariant(option.value)?.baseId ?? option.value;
  const builtin = DEFAULT_DEVIN_MODELS.find(
    (entry) =>
      entry.id === option.value || (devinSweVariant(entry.id)?.baseId ?? entry.id) === baseId,
  );
  const inferred = devinInferredThinking(option.value);
  const thinkingLevels = builtin?.thinkingLevels ?? inferred.thinkingLevels;
  const thinkingDefault = builtin?.thinkingDefault ?? inferred.thinkingDefault;
  return {
    id: option.value,
    name: option.name,
    ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    ...(thinkingDefault !== undefined ? { thinkingDefault } : {}),
    ...(option.supportsImages !== undefined ? { supportsImages: option.supportsImages } : {}),
  };
}

export async function fetchDevinSubscriptionModels(
  token: string,
  options: { timeoutMs?: number; updateWaitMs?: number } = {},
): Promise<DevinSubscriptionModelsResult> {
  const home = await mkdtemp(join(tmpdir(), 'cairn-devin-models-'));
  try {
    const acp = await acpModelOptions(
      home,
      token,
      options.timeoutMs ?? DEFAULT_DEVIN_TIMEOUT_MS,
      options.updateWaitMs ?? MAX_MODEL_UPDATE_WAIT_MS,
    );
    if (!acp.ok) return acp;
    const models = devinCatalogFamilies(acp.options.map(staticDevinModel));
    return { ok: true, models: models.slice(0, MAX_MODELS) };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
