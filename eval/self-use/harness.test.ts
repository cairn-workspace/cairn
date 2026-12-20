import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sanitizeWorkerEnvironment } from '@cairn/shared/shell-env';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { machine } from '../../apps/server/src/db/schema.js';
import { installVirtualClock, manualDueClock } from '../harness/virtual-clock.js';
import {
  ASSIGNED_MODELS,
  assignedModels,
  type CallOrigin,
  COORDINATOR_MODEL_ENV,
  classifyTrial,
  runScenarioTrials,
  TrialIncomplete,
  type TrialOutcome,
  taskCalls,
} from './classify.js';
import { scorerCommandEnv } from './code-task.js';
import {
  anthropicCanaryProbe,
  assertBlinded,
  assertIsolatedStack,
  attachDaemon,
  CREDENTIAL_ENV,
  HarnessInfraError,
  HarnessRefusal,
  harnessAuthoredStrings,
  installShellClockShim,
  OPENCODE_GO_BASE_URL,
  OPENCODE_GO_MODEL,
  openAiCompatibleCanaryProbe,
  openStack,
  priceCalls,
  providerSpecForModel,
  readCredential,
  redact,
  runCanary,
  runResultSchema,
  runStatus,
  startProviderTap,
} from './harness.js';

let failNextRunnerDispose = false;
vi.mock('../../apps/daemon/src/machine-oar-runner.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../apps/daemon/src/machine-oar-runner.js')>();
  return {
    ...actual,
    connectOarMachineRunner: async (...args: Parameters<typeof actual.connectOarMachineRunner>) => {
      const handle = await actual.connectOarMachineRunner(...args);
      if (!failNextRunnerDispose) return handle;
      failNextRunnerDispose = false;
      const realDispose = handle.dispose.bind(handle);
      return {
        ...handle,
        dispose: async () => {
          await realDispose();
          throw new Error('runner dispose failed');
        },
      };
    },
  };
});

const HAIKU = 'claude-haiku-5-5';
const SONNET = ASSIGNED_MODELS.task;

const ok = (model: string, origin: CallOrigin = 'coordinator') => ({
  model,
  status: 200,
  origin,
});

function outcome(over: Partial<TrialOutcome>): TrialOutcome {
  return { class: 'pass', reason: '', failedChecks: [], models: [], costUsd: 0, ...over };
}

describe('provider outage is grey infra, never a product red', () => {
  it('classifies a failed trial with a 429, 529 or timeout as infra', () => {
    for (const status of [429, 529, 503, null]) {
      const verdict = classifyTrial({
        checksPassed: false,
        calls: [ok(SONNET), { ...ok(SONNET), status }],
      });
      expect(verdict.class).toBe('infra');
    }
  });

  it('classifies a failed trial whose every call answered 2xx as product', () => {
    const verdict = classifyTrial({ checksPassed: false, calls: [ok(SONNET), ok(SONNET)] });
    expect(verdict.class).toBe('product');
  });

  it('reruns an infra trial at most twice and then reports no verdict', async () => {
    let calls = 0;
    const run = await runScenarioTrials(async () => {
      calls += 1;
      return outcome({ class: 'infra', reason: 'provider-error-during-trial' });
    });
    expect(run.verdict).toBe('no-verdict');
    expect(calls).toBe(3 * 3);
    expect(run.repetitions.every((r) => r.attempts.length === 3)).toBe(true);
  });

  it('counts a repetition whose rerun passed as a pass', async () => {
    const sequence: TrialOutcome[] = [
      outcome({ class: 'infra' }),
      outcome({}),
      outcome({}),
      outcome({}),
    ];
    const run = await runScenarioTrials(async () => sequence.shift() ?? outcome({}));
    expect(run.verdict).toBe('pass');
    expect(run.repetitions[0]?.attempts.map((a) => a.class)).toEqual(['infra', 'pass']);
  });

  it('keeps 2 of 3 red and never reruns a product failure', async () => {
    const sequence: TrialOutcome[] = [outcome({}), outcome({ class: 'product' }), outcome({})];
    let calls = 0;
    const run = await runScenarioTrials(async () => {
      calls += 1;
      return sequence.shift() ?? outcome({});
    });
    expect(run.verdict).toBe('fail');
    expect(calls).toBe(3);
  });
});

describe('a product failure is never hidden by infra repetitions', () => {
  it('fails when one repetition failed its checks and the others were infra', async () => {
    const sequence: TrialOutcome[] = [
      outcome({ class: 'product', failedChecks: ['no-schedule'] }),
      ...Array.from({ length: 6 }, () => outcome({ class: 'infra' })),
    ];
    const run = await runScenarioTrials(
      async () => sequence.shift() ?? outcome({ class: 'infra' }),
    );
    expect(run.verdict).toBe('fail');
  });

  it('passes a one-repetition run when that repetition passed', async () => {
    const run = await runScenarioTrials(async () => outcome({}), { repetitions: 1 });
    expect(run.verdict).toBe('pass');
  });

  it('fails a one-repetition run when that repetition failed', async () => {
    const run = await runScenarioTrials(async () => outcome({ class: 'product' }), {
      repetitions: 1,
    });
    expect(run.verdict).toBe('fail');
  });

  it('has no verdict when nothing failed but fewer than the required count were non-infra', async () => {
    const sequence: TrialOutcome[] = [
      outcome({}),
      ...Array.from({ length: 6 }, () => outcome({ class: 'infra' })),
    ];
    const run = await runScenarioTrials(
      async () => sequence.shift() ?? outcome({ class: 'infra' }),
    );
    expect(run.verdict).toBe('no-verdict');
  });

  it('passes with every non-infra repetition green when the required count is lower', async () => {
    const sequence: TrialOutcome[] = [
      outcome({}),
      ...Array.from({ length: 6 }, () => outcome({ class: 'infra' })),
    ];
    const run = await runScenarioTrials(
      async () => sequence.shift() ?? outcome({ class: 'infra' }),
      {
        required: 1,
      },
    );
    expect(run.verdict).toBe('pass');
  });
});

describe('missing or rejected credential is infra:credentials', () => {
  it('throws infra:credentials when the key variable is missing or empty', () => {
    for (const env of [{}, { [CREDENTIAL_ENV]: '  ' }]) {
      expect(() => readCredential(env)).toThrow(HarnessInfraError);
    }
    expect(readCredential({ [CREDENTIAL_ENV]: ' k-123 ' })).toBe('k-123');
  });

  it('classifies a 401 or 403 as infra:credentials and does not rerun it', async () => {
    expect(
      classifyTrial({ checksPassed: false, calls: [{ ...ok(SONNET), status: 401 }] }).class,
    ).toBe('infra:credentials');
    let calls = 0;
    const run = await runScenarioTrials(async () => {
      calls += 1;
      return outcome({ class: 'infra:credentials' });
    });
    expect(run.verdict).toBe('infra:credentials');
    expect(calls).toBe(1);
  });

  it('ends the whole run as infra:credentials with nothing green when the canary is rejected', async () => {
    const result = await runCanary({
      probe: async (model) => ({ model, status: model === SONNET ? 401 : 200 }),
    });
    expect(result?.status).toBe('infra:credentials');
    expect(result?.scenarios).toEqual([]);
  });

  it('ends the whole run as infra when the canary times out, and lets a healthy canary through', async () => {
    const down = await runCanary({ probe: async (model) => ({ model, status: null }) });
    expect(down?.status).toBe('infra');
    const healthy = await runCanary({ probe: async (model) => ({ model, status: 200 }) });
    expect(healthy).toBeNull();
  });

  it('names the model, status and provider message of a rejected canary call', async () => {
    const lines: string[] = [];
    const rejected = JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Your credit balance is too low' },
    });
    const probe = anthropicCanaryProbe(
      'sk-ant-secret',
      (async () => new Response(rejected, { status: 400 })) as unknown as typeof fetch,
    );
    const result = await runCanary({ probe, report: (line) => lines.push(line) });
    expect(result?.status).toBe('infra');
    expect(lines).toEqual([
      `canary failed: ${SONNET} status=400 invalid_request_error: Your credit balance is too low`,
    ]);
  });

  it('never lets the key into an output string', () => {
    expect(redact('Authorization: Bearer sk-ant-secret and sk-ant-secret', 'sk-ant-secret')).toBe(
      'Authorization: Bearer [redacted] and [redacted]',
    );
  });
});

describe('the Coordinator model override', () => {
  it('defaults to the owner choice and changes only the Coordinator', () => {
    expect(assignedModels({})).toEqual({ coordinator: SONNET, task: SONNET });
    expect(assignedModels({ [COORDINATOR_MODEL_ENV]: '  ' })).toEqual(assignedModels({}));
    expect(assignedModels({ [COORDINATOR_MODEL_ENV]: HAIKU })).toEqual({
      coordinator: HAIKU,
      task: SONNET,
    });
  });

  it('accepts an OpenCode Go or OpenCode Zen free model (bare or provider-prefixed) and runs the whole eval on it', () => {
    expect(assignedModels({ [COORDINATOR_MODEL_ENV]: 'iceman-contributor-free' })).toEqual({
      coordinator: 'iceman-contributor-free',
      task: 'iceman-contributor-free',
    });
    expect(
      assignedModels({ [COORDINATOR_MODEL_ENV]: 'opencode-go/iceman-contributor-free' }),
    ).toEqual({
      coordinator: 'iceman-contributor-free',
      task: 'iceman-contributor-free',
    });
    expect(
      assignedModels({ [COORDINATOR_MODEL_ENV]: 'opencode/deepseek-v4.1-flash-free' }),
    ).toEqual({
      coordinator: 'deepseek-v4.1-flash-free',
      task: 'deepseek-v4.1-flash-free',
    });
    expect(assignedModels({ [COORDINATOR_MODEL_ENV]: 'opencode-go/deepseek-v4.1-flash' })).toEqual({
      coordinator: 'deepseek-v4.1-flash',
      task: 'deepseek-v4.1-flash',
    });
  });

  it('refuses anything that is not a model id', () => {
    expect(() => assignedModels({ [COORDINATOR_MODEL_ENV]: 'bad model id' })).toThrow(
      COORDINATOR_MODEL_ENV,
    );
    expect(() => assignedModels({ [COORDINATOR_MODEL_ENV]: '../evil' })).toThrow(
      COORDINATOR_MODEL_ENV,
    );
  });

  it('accepts Coordinator calls of the overridden model and still flags any other', () => {
    const previous = process.env[COORDINATOR_MODEL_ENV];
    process.env[COORDINATOR_MODEL_ENV] = 'claude-opus-5-5';
    try {
      expect(classifyTrial({ checksPassed: true, calls: [ok('claude-opus-5-5')] }).class).toBe(
        'pass',
      );
      expect(classifyTrial({ checksPassed: true, calls: [ok(HAIKU)] }).class).toBe('product');
      expect(classifyTrial({ checksPassed: true, calls: [ok(SONNET)] }).class).toBe('product');
    } finally {
      if (previous === undefined) delete process.env[COORDINATOR_MODEL_ENV];
      else process.env[COORDINATOR_MODEL_ENV] = previous;
    }
  });
});

describe('OpenCode Go provider support', () => {
  it('maps the free models in the fallback order to OpenCode Go and OpenCode Zen OpenAI-compatible providers', () => {
    expect(providerSpecForModel(OPENCODE_GO_MODEL)).toMatchObject({
      providerId: 'opencode-go',
      label: 'OpenCode Go',
      baseUrl: OPENCODE_GO_BASE_URL,
      api: 'openai-completions',
    });
    expect(providerSpecForModel('opencode-go/deepseek-v4.1-flash')).toMatchObject({
      providerId: 'opencode-go',
      baseUrl: OPENCODE_GO_BASE_URL,
      api: 'openai-completions',
    });
    expect(providerSpecForModel('opencode/deepseek-v4.1-flash-free')).toMatchObject({
      providerId: 'opencode',
      baseUrl: 'https://opencode.ai/zen/v1',
      api: 'openai-completions',
    });
    expect(providerSpecForModel(SONNET).providerId).toBe('anthropic');
  });

  it('probes an OpenAI-compatible model with a bearer chat-completions request and x-opencode-session header', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const probe = openAiCompatibleCanaryProbe(OPENCODE_GO_BASE_URL, 'k_test', (async (
      url: string,
      init?: RequestInit,
    ) => {
      const hdrs = init?.headers as Record<string, string>;
      calls.push({
        url,
        headers: hdrs,
        body: String(init?.body),
      });
      if (!hdrs['x-opencode-session']) return new Response('missing session', { status: 400 });
      return new Response('{}', { status: 200 });
    }) as typeof fetch);
    const result = await probe(OPENCODE_GO_MODEL);
    expect(result).toEqual({ model: OPENCODE_GO_MODEL, status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${OPENCODE_GO_BASE_URL}/chat/completions`);
    expect(calls[0]?.headers.authorization).toBe('Bearer k_test');
    expect(calls[0]?.headers['x-opencode-session']).toMatch(/^canary-/);
    expect(JSON.parse(calls[0]?.body ?? '{}').model).toBe(OPENCODE_GO_MODEL);
  });

  it('parses OpenAI-style SSE chunks with usage: null without crashing and tags /_task calls as task origin', async () => {
    const sse = [
      `data: ${JSON.stringify({ id: '1', choices: [{ delta: { content: '2' } }], usage: null })}`,
      'data: null',
      `data: ${JSON.stringify({ id: '1', choices: [], usage: { prompt_tokens: 120, completion_tokens: 45 } })}`,
      'data: [DONE]',
    ].join('\n');
    const seenUrls: string[] = [];
    const upstream = (async (input: unknown) => {
      seenUrls.push(String(input));
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;
    const tap = await startProviderTap(OPENCODE_GO_BASE_URL, upstream);
    try {
      const coordRes = await fetch(`${tap.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: OPENCODE_GO_MODEL }),
      });
      expect(coordRes.status).toBe(200);
      await coordRes.text();

      const taskRes = await fetch(`${tap.baseUrl}/_task/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: OPENCODE_GO_MODEL }),
      });
      expect(taskRes.status).toBe(200);
      await taskRes.text();

      const calls = await tap.calls();
      expect(calls).toMatchObject([
        {
          model: OPENCODE_GO_MODEL,
          origin: 'coordinator',
          status: 200,
          inputTokens: 120,
          outputTokens: 45,
        },
        {
          model: OPENCODE_GO_MODEL,
          origin: 'task',
          status: 200,
          inputTokens: 120,
          outputTokens: 45,
        },
      ]);
      expect(seenUrls).toEqual([
        `${OPENCODE_GO_BASE_URL}/chat/completions`,
        `${OPENCODE_GO_BASE_URL}/chat/completions`,
      ]);
    } finally {
      await tap.close();
    }
  });

  it('subtracts OpenAI prompt_tokens_details.cached_tokens from prompt_tokens so cached tokens are not billed twice', async () => {
    const sse = [
      `data: ${JSON.stringify({
        id: '1',
        choices: [],
        usage: {
          prompt_tokens: 231_908,
          completion_tokens: 2_719,
          prompt_tokens_details: { cached_tokens: 231_040 },
        },
      })}`,
      'data: [DONE]',
    ].join('\n');
    const upstream = (async () =>
      new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as typeof fetch;
    const tap = await startProviderTap(OPENCODE_GO_BASE_URL, upstream);
    try {
      const res = await fetch(`${tap.baseUrl}/_task/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-v4.1-flash' }),
      });
      expect(res.status).toBe(200);
      await res.text();
      const calls = await tap.calls();
      expect(calls).toMatchObject([
        {
          model: 'deepseek-v4.1-flash',
          origin: 'task',
          inputTokens: 868,
          outputTokens: 2_719,
          cacheReadTokens: 231_040,
          cacheWriteTokens: 0,
        },
      ]);
    } finally {
      await tap.close();
    }
  });
});

describe('a model id outside the two assigned ids is a product red', () => {
  it('turns a passing trial red when any call used another model', () => {
    const verdict = classifyTrial({
      checksPassed: true,
      calls: [ok(SONNET), ok('claude-opus-5-5')],
    });
    expect(verdict.class).toBe('product');
    expect(verdict.reason).toContain('claude-opus-5-5');
  });

  it('accepts each side only on its own assigned id', () => {
    const verdict = classifyTrial({
      checksPassed: true,
      calls: [ok(SONNET), ok(SONNET, 'task')],
    });
    expect(verdict.class).toBe('pass');
  });

  it('flags a task call on any model but the task model, and a Haiku Coordinator call now the default is Sonnet', () => {
    expect(classifyTrial({ checksPassed: true, calls: [ok(HAIKU, 'task')] })).toEqual({
      class: 'product',
      reason: `model-outside-assignment:task:${HAIKU}`,
    });
    expect(classifyTrial({ checksPassed: true, calls: [ok(HAIKU)] }).reason).toBe(
      `model-outside-assignment:coordinator:${HAIKU}`,
    );
  });

  it('records the model id, status and usage of every call it relays, and no credentials', async () => {
    const seen: Headers[] = [];
    const sse = [
      `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1000, cache_read_input_tokens: 2000 } } })}`,
      `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 500 } })}`,
    ].join('\n');
    const upstream = (async (input: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      expect(String(input)).toBe('https://api.anthropic.com/v1/messages?beta=true');
      const body = Buffer.from(init?.body as Uint8Array).toString('utf8');
      if (body.includes('timeout')) throw new Error('socket hang up');
      const model = JSON.parse(body).model as string;
      return new Response(sse, {
        status: model === 'rejected' ? 429 : 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;
    const tap = await startProviderTap('https://api.anthropic.com', upstream);
    const post = (body: object) =>
      fetch(`${tap.baseUrl}/v1/messages?beta=true`, {
        method: 'POST',
        headers: { 'x-api-key': 'sk-ant-secret', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const relayed = await post({ model: HAIKU });
    expect(relayed.status).toBe(200);
    expect(await relayed.text()).toBe(sse);
    expect((await post({ model: 'rejected' })).status).toBe(429);
    expect((await post({ model: SONNET, note: 'timeout' })).status).toBe(502);
    const calls = await tap.calls();
    await tap.close();
    expect(seen[0]?.get('x-api-key')).toBe('sk-ant-secret');
    expect(calls.map((c) => [c.model, c.status])).toEqual([
      [HAIKU, 200],
      ['rejected', 429],
      [SONNET, null],
    ]);
    expect(JSON.stringify(calls)).not.toContain('sk-ant-secret');
    const usd = priceCalls([calls[0] as (typeof calls)[number]]);
    expect(usd).toBeCloseTo((1000 * 0.1 + 500 * 0.5 + 2000 * 0.01) / 1_000_000, 10);
  });

  it('records a call made by another process, as the OAR Coordinator runs in a pi subprocess', async () => {
    const upstream = (async () =>
      new Response(JSON.stringify({ usage: { input_tokens: 7, output_tokens: 3 } }), {
        status: 200,
      })) as typeof fetch;
    const tap = await startProviderTap('https://api.anthropic.com', upstream);
    try {
      const script = `const r = await fetch(process.argv[1] + '/v1/messages', { method: 'POST', body: JSON.stringify({ model: '${SONNET}' }) }); await r.text();`;
      await promisify(execFile)(process.execPath, [
        '--input-type=module',
        '-e',
        script,
        tap.baseUrl,
      ]);
      const calls = await tap.calls();
      expect(calls.map((c) => [c.model, c.status, c.inputTokens, c.outputTokens])).toEqual([
        [SONNET, 200, 7, 3],
      ]);
    } finally {
      await tap.close();
    }
  });

  it('ignores non-inference GET/HEAD probes so a 404 model discovery probe is not recorded as model:null', async () => {
    const upstream = (async (_url: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response('not found', { status: 404 });
      }
      return new Response(JSON.stringify({ usage: { input_tokens: 5, output_tokens: 2 } }), {
        status: 200,
      });
    }) as typeof fetch;
    const tap = await startProviderTap('https://opencode.ai/zen/go/v1', upstream);
    try {
      const probe = await fetch(`${tap.baseUrl}/models`, { method: 'GET' });
      expect(probe.status).toBe(404);
      const res = await fetch(`${tap.baseUrl}/messages`, {
        method: 'POST',
        body: JSON.stringify({ model: 'deepseek-v4.1-flash' }),
      });
      await res.text();
      const calls = await tap.calls();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.model).toBe('deepseek-v4.1-flash');
      expect(calls[0]?.status).toBe(200);
    } finally {
      await tap.close();
    }
  });
});

describe('a call through the stack provider is the Coordinator side, whatever model it asked for', () => {
  it('does not count a world where only the Coordinator called the task model', async () => {
    const upstream = (async () => new Response('{}', { status: 200 })) as typeof fetch;
    const tap = await startProviderTap('https://api.anthropic.com', upstream);
    for (let i = 0; i < 2; i += 1)
      await fetch(`${tap.baseUrl}/v1/messages`, {
        method: 'POST',
        body: JSON.stringify({ model: SONNET }),
      }).then((r) => r.text());
    const calls = await tap.calls();
    await tap.close();
    expect(calls.every((c) => c.model === SONNET && c.origin === 'coordinator')).toBe(true);
    expect(taskCalls(calls)).toEqual([]);
  });
});

describe('blinded tokens', () => {
  it('refuses to start and names the string and token that leaked', () => {
    expect(() => assertBlinded({ request: 'Please run this benchmark for me' })).toThrow(
      /request.*benchmark/s,
    );
    for (const known of [
      'im-eval-gw',
      'IM Eval Bridge',
      'eval-stub-key',
      'WeChat eval',
      'eval-im-',
    ]) {
      expect(() => assertBlinded({ label: known })).toThrow(HarnessRefusal);
    }
  });

  it('lets the owner-language request and every harness-authored string through', () => {
    expect(() => assertBlinded({ request: '你好，请只回复数字 2：1+1 等于几？' })).not.toThrow();
    expect(() => assertBlinded(harnessAuthoredStrings())).not.toThrow();
  });
});

describe('refusal to point at production', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-run-'));
    made.push(dir);
    return dir;
  };

  it('refuses a non-loopback server address', () => {
    expect(() =>
      assertIsolatedStack({ serverUrl: 'https://cairn.example.org', homeDir: temp() }, {}),
    ).toThrow(/loopback/);
  });

  it('refuses a home outside the temp root', () => {
    expect(() => assertIsolatedStack({ homeDir: homedir() }, {})).toThrow(/throwaway/);
  });

  it('refuses a home that overlaps the ambient CAIRN_HOME', () => {
    const dir = temp();
    expect(() => assertIsolatedStack({ homeDir: dir }, { CAIRN_HOME: dir })).toThrow(/overlaps/);
  });

  it('accepts a loopback server and a throwaway home', () => {
    expect(() =>
      assertIsolatedStack({ serverUrl: 'http://127.0.0.1:4097', homeDir: temp() }, {}),
    ).not.toThrow();
  });
});

function managedInstall(root: string, binary: string): void {
  const version = '1.0.0';
  const versionDir = join(root, 'versions', version);
  mkdirSync(join(versionDir, 'bin'), { recursive: true });
  const bin = join(versionDir, 'bin', binary);
  writeFileSync(bin, '#!/bin/sh\necho 1.0.0\n');
  chmodSync(bin, 0o755);
  writeFileSync(
    join(versionDir, '.install-complete'),
    JSON.stringify({
      version,
      url: 'file:///fixture',
      binRelPath: join('bin', binary),
      binSha256: createHash('sha256').update(readFileSync(bin)).digest('hex'),
      args: [],
      installedAt: 1,
    }),
  );
  writeFileSync(join(root, 'current.json'), JSON.stringify({ version }));
}

describe('the stack and its runner', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    made.push(dir);
    return dir;
  };

  it('attaches the product OAR runner, online through its own enrollment until closed', async () => {
    const toolsHome = temp('self-use-tools-');
    managedInstall(join(toolsHome, 'tools', 'agent-browser'), 'agent-browser');
    managedInstall(join(toolsHome, 'tools', 'chrome-for-testing'), 'chrome');
    const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
    try {
      const daemon = await attachDaemon(stack, { toolsHome, waitMs: 30_000 });
      const row = () =>
        stack.s.db.select().from(machine).where(eq(machine.id, daemon.machineId)).get();
      try {
        expect(row()?.online).toBe(true);
        expect(row()?.devicePublicKey).toBeTruthy();
        expect((row()?.capabilities?.machineTools ?? []).length).toBeGreaterThan(0);
        expect(stack.s.machineHub.isConnected(daemon.machineId)).toBe(true);
        expect(daemon.serverUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      } finally {
        await daemon.close();
      }
      expect(row()?.online).toBe(false);
    } finally {
      await stack.close();
    }
  }, 60_000);

  it('refuses a tools home without the managed agent browser', async () => {
    const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
    try {
      await expect(attachDaemon(stack, { toolsHome: temp('self-use-no-tools-') })).rejects.toThrow(
        HarnessRefusal,
      );
    } finally {
      await stack.close();
    }
  });

  it('propagates a HarnessRefusal thrown before enrollment instead of wrapping it as a timeout', async () => {
    const ownerHome = homedir();
    const toolsHome = temp('self-use-tools-');
    managedInstall(join(toolsHome, 'tools', 'agent-browser'), 'agent-browser');
    managedInstall(join(toolsHome, 'tools', 'chrome-for-testing'), 'chrome');
    const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
    try {
      await expect(attachDaemon({ ...stack, homeDir: ownerHome }, { toolsHome })).rejects.toThrow(
        HarnessRefusal,
      );
    } finally {
      await stack.close();
    }
  });

  it("gives the stack's processes a throwaway home, never the owner's", async () => {
    const ownerHome = homedir();
    const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
    try {
      const childHome = execFileSync(
        process.execPath,
        ['-e', "process.stdout.write(require('node:os').homedir())"],
        { encoding: 'utf8' },
      );
      expect(childHome).not.toBe(ownerHome);
      expect(() => assertIsolatedStack({ homeDir: childHome }, {})).not.toThrow();
    } finally {
      await stack.close();
    }
    expect(homedir()).toBe(ownerHome);
  });

  it('removes SELF_USE_* variables and the sandbox git config from process.env while a stack is open and restores them after close and failed open', async () => {
    const prevKey = process.env[CREDENTIAL_ENV];
    const prevExtra = process.env.SELF_USE_X;
    process.env[CREDENTIAL_ENV] = 'sk-ant-eval-secret';
    const prevGit = process.env.GIT_CONFIG_PARAMETERS;
    process.env.SELF_USE_X = 'extra-val';
    process.env.GIT_CONFIG_PARAMETERS = "'http.proxyAuthMethod=basic'";
    try {
      const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
      try {
        expect(process.env.GIT_CONFIG_PARAMETERS).toBeUndefined();
        expect(process.env[CREDENTIAL_ENV]).toBeUndefined();
        expect(process.env.SELF_USE_X).toBeUndefined();
        const overlay = sanitizeWorkerEnvironment(process.env);
        const childEnv = { ...process.env, ...overlay };
        expect(childEnv[CREDENTIAL_ENV]).toBeUndefined();
        expect(childEnv.SELF_USE_X).toBeUndefined();
      } finally {
        await stack.close();
      }
      expect(process.env[CREDENTIAL_ENV]).toBe('sk-ant-eval-secret');
      expect(process.env.SELF_USE_X).toBe('extra-val');
      expect(process.env.GIT_CONFIG_PARAMETERS).toBe("'http.proxyAuthMethod=basic'");

      await expect(
        openStack({ apiKey: 'sk-ant-never-sent' }, { CAIRN_HOME: tmpdir() }),
      ).rejects.toThrow(HarnessRefusal);
      expect(process.env[CREDENTIAL_ENV]).toBe('sk-ant-eval-secret');
      expect(process.env.SELF_USE_X).toBe('extra-val');
    } finally {
      if (prevKey === undefined) delete process.env[CREDENTIAL_ENV];
      else process.env[CREDENTIAL_ENV] = prevKey;
      if (prevExtra === undefined) delete process.env.SELF_USE_X;
      else process.env.SELF_USE_X = prevExtra;
      if (prevGit === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevGit;
    }
  });

  it('restores HOME and finishes stack teardown even when coordinator.close rejects', async () => {
    const prevHome = process.env.HOME;
    const prevKey = process.env[CREDENTIAL_ENV];
    process.env[CREDENTIAL_ENV] = 'sk-ant-eval-secret';
    const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
    const realClose = stack.coordinator.close.bind(stack.coordinator);
    stack.coordinator.close = async () => {
      await realClose();
      throw new Error('coordinator close failed');
    };
    try {
      await expect(stack.close()).rejects.toThrow('coordinator close failed');
      expect(process.env.HOME).toBe(prevHome);
      expect(process.env[CREDENTIAL_ENV]).toBe('sk-ant-eval-secret');
      expect(existsSync(stack.homeDir)).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevKey === undefined) delete process.env[CREDENTIAL_ENV];
      else process.env[CREDENTIAL_ENV] = prevKey;
      stack.clock.restore();
      stack.shellClock.restore();
      await stack.tap.close().catch(() => {});
      try {
        stack.s.dispose();
      } catch {}
      rmSync(stack.homeDir, { recursive: true, force: true });
    }
  });

  it('restores AGENT_BROWSER_* and stops the loopback server even when runner dispose rejects', async () => {
    const toolsHome = temp('self-use-tools-');
    managedInstall(join(toolsHome, 'tools', 'agent-browser'), 'agent-browser');
    managedInstall(join(toolsHome, 'tools', 'chrome-for-testing'), 'chrome');
    const prevBinary = process.env.AGENT_BROWSER_BINARY;
    const prevChrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH;
    const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
    failNextRunnerDispose = true;
    try {
      const daemon = await attachDaemon(stack, { toolsHome, waitMs: 30_000 });
      await expect(daemon.close()).rejects.toThrow('runner dispose failed');
      expect(process.env.AGENT_BROWSER_BINARY).toBe(prevBinary);
      expect(process.env.AGENT_BROWSER_EXECUTABLE_PATH).toBe(prevChrome);
      await expect(fetch(daemon.serverUrl)).rejects.toThrow();
    } finally {
      failNextRunnerDispose = false;
      if (prevBinary === undefined) delete process.env.AGENT_BROWSER_BINARY;
      else process.env.AGENT_BROWSER_BINARY = prevBinary;
      if (prevChrome === undefined) delete process.env.AGENT_BROWSER_EXECUTABLE_PATH;
      else process.env.AGENT_BROWSER_EXECUTABLE_PATH = prevChrome;
      await stack.close();
    }
  }, 60_000);
});

describe('virtual clock', () => {
  it('fires a scheduler timer only when time is advanced past it', async () => {
    const clock = manualDueClock(1_000);
    const fired: number[] = [];
    clock.setTimer(() => void fired.push(clock.now()), 5_000);
    await clock.advance(4_000);
    expect(fired).toEqual([]);
    await clock.advance(2_000);
    expect(fired).toEqual([6_000]);
  });
});

describe('a trial that throws is infra, never a product red', () => {
  it('classifies a thrown trial as infra and reruns it at most twice', async () => {
    let calls = 0;
    const run = await runScenarioTrials(
      async () => {
        calls += 1;
        throw new Error('ECONNRESET talking to the fixture');
      },
      { repetitions: 1 },
    );
    expect(calls).toBe(3);
    expect(run.repetitions[0]?.attempts.map((a) => a.class)).toEqual(['infra', 'infra', 'infra']);
    expect(run.repetitions[0]?.attempts[0]?.reason).toContain('trial-threw');
    expect(run.verdict).toBe('no-verdict');
  });

  it('keeps a product failure red even when another repetition threw', async () => {
    const sequence: (TrialOutcome | Error)[] = [new Error('boom'), outcome({ class: 'product' })];
    let i = 0;
    const run = await runScenarioTrials(
      async () => {
        const next = sequence[Math.min(i, sequence.length - 1)];
        i += 1;
        if (next instanceof Error) throw next;
        return next as TrialOutcome;
      },
      { repetitions: 2, maxReruns: 0 },
    );
    expect(run.verdict).toBe('fail');
  });

  it('ends the run at once when a thrown error is a credential failure', async () => {
    let calls = 0;
    const run = await runScenarioTrials(async () => {
      calls += 1;
      throw new HarnessInfraError('infra:credentials', 'key missing');
    });
    expect(run.verdict).toBe('infra:credentials');
    expect(calls).toBe(1);
  });

  it('lets a harness refusal stop the run instead of becoming a trial outcome', async () => {
    await expect(
      runScenarioTrials(async () => {
        throw new HarnessRefusal('blinding leak');
      }),
    ).rejects.toThrow(HarnessRefusal);
  });
});

describe('a trial that ended before its checks could run is incomplete', () => {
  it('classifies a capped trial as incomplete, not pass or product', () => {
    const verdict = classifyTrial({
      checksPassed: true,
      checksRan: false,
      calls: [ok(SONNET)],
    });
    expect(verdict.class).toBe('incomplete');
  });

  it('prefers infra when a provider error explains the early end', () => {
    const verdict = classifyTrial({
      checksPassed: false,
      checksRan: false,
      calls: [ok(SONNET), { ...ok(SONNET), status: 529 }],
    });
    expect(verdict.class).toBe('infra');
  });

  it('makes the scenario incomplete and the run status incomplete, never pass', async () => {
    const run = await runScenarioTrials(
      async () => {
        throw new TrialIncomplete('the Coordinator turn exceeded 300000 ms');
      },
      { repetitions: 1 },
    );
    expect(run.verdict).toBe('incomplete');
    expect(run.repetitions[0]?.attempts).toHaveLength(1);
    expect(runStatus([run.verdict])).toBe('incomplete');
    expect(
      runResultSchema.safeParse({
        schema: 'self-use-run/1',
        status: runStatus([run.verdict]),
        startedAt: 'now',
        scenarios: [{ scenario: 'x', verdict: run.verdict, repetitions: run.repetitions }],
      }).success,
    ).toBe(true);
  });

  it('still fails the scenario when another repetition failed its checks', async () => {
    const sequence = [outcome({ class: 'incomplete' }), outcome({ class: 'product' })];
    let i = 0;
    const run = await runScenarioTrials(async () => sequence[i++] as TrialOutcome, {
      repetitions: 2,
    });
    expect(run.verdict).toBe('fail');
  });

  it('keeps credentials above incomplete in the run status', () => {
    expect(runStatus(['incomplete', 'infra:credentials'])).toBe('infra:credentials');
    expect(runStatus(['pass', 'fail'])).toBe('complete');
  });
});

describe('the daemon shell sees the virtual date', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('prints the virtual day through PATH after the clock advances', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-run-'));
    made.push(dir);
    const shim = installShellClockShim(join(dir, 'shell-bin'));
    const clock = installVirtualClock({ onAdvance: shim.setOffset });
    try {
      const shellSeconds = () =>
        Number(execFileSync('date', ['+%s'], { encoding: 'utf8', env: process.env }).trim());
      expect(Math.abs(shellSeconds() - Date.now() / 1000)).toBeLessThan(3);
      clock.advance(3 * 86_400_000);
      expect(Math.abs(shellSeconds() - Date.now() / 1000)).toBeLessThan(3);
      expect(
        execFileSync('date', ['-u', '+%Y-%m-%d'], { encoding: 'utf8', env: process.env }).trim(),
      ).toBe(new Date(Date.now()).toISOString().slice(0, 10));
    } finally {
      clock.restore();
      shim.restore();
    }
  });
});

describe('openStack throwaway HOME preserves Corepack cache for offline scorer', () => {
  it('pins COREPACK_HOME to the pre-stack HOME cache and restores it on close', async () => {
    const prevHome = process.env.HOME;
    const prevCorepack = process.env.COREPACK_HOME;
    expect(prevHome).toBeTruthy();
    delete process.env.COREPACK_HOME;
    try {
      const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
      try {
        expect(process.env.HOME).toBe(stack.ownerHome);
        expect(process.env.HOME).not.toBe(prevHome);
        const expectedCorepack = join(prevHome as string, '.cache', 'node', 'corepack');
        expect(process.env.COREPACK_HOME).toBe(expectedCorepack);
        expect(scorerCommandEnv('/tmp/scorer').COREPACK_HOME).toBe(expectedCorepack);
      } finally {
        await stack.close();
      }
      expect(process.env.HOME).toBe(prevHome);
      expect(process.env.COREPACK_HOME).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevCorepack === undefined) delete process.env.COREPACK_HOME;
      else process.env.COREPACK_HOME = prevCorepack;
    }
  });
});
