import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { latestGitReceipt } from '@cairn/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  oarSessionFollowup,
  project,
  session as sessionTable,
} from '../../apps/server/src/db/schema.js';
import { oarStreamStoreOf } from '../../apps/server/src/services/oar/oar-worker-dispatch-context.js';
import { req } from '../../apps/server/test/helpers.js';
import { COORDINATOR_MODEL_ENV } from '../self-use/classify.js';
import { renderOfflineSetupScript } from '../self-use/code-task.js';
import { attachDaemon, openStack, priceCalls } from '../self-use/harness.js';
import { assertWeeklyBudgetOpen } from '../self-use/run.js';

export function resolveBridgeApiKey(model: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromAnthropic = env.SELF_USE_ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim();
  const fromOpenCode = env.OPENCODE_API_KEY?.trim();
  const isOpenCode = model.startsWith('opencode') || /iceman|deepseek|free/i.test(model);

  if (!isOpenCode && fromAnthropic) return fromAnthropic;
  if (isOpenCode && fromOpenCode) return fromOpenCode;

  if (isOpenCode) {
    const dbPath = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
    if (existsSync(dbPath)) {
      try {
        const out = execFileSync(
          'sqlite3',
          [
            dbPath,
            "SELECT json_extract(value, '$.access') FROM credential WHERE integration_id = 'opencode' OR label LIKE '%opencode%' ORDER BY active DESC, time_updated DESC LIMIT 1;",
          ],
          { encoding: 'utf8', timeout: 5_000 },
        ).trim();
        if (out) return out;
      } catch {}
    }
  }

  if (fromAnthropic) return fromAnthropic;
  if (fromOpenCode) return fromOpenCode;
  throw new Error(
    `No API key found for model "${model}". Set SELF_USE_ANTHROPIC_API_KEY, OPENCODE_API_KEY, or sign in with OpenCode.`,
  );
}

function resolveWebDistDir(hostRepoRoot: string): string | undefined {
  const candidates = [
    process.env.CAIRN_BENCH_WEB_DIR?.trim(),
    join(hostRepoRoot, 'apps', 'web', 'dist'),
    join(homedir(), 'deploy-build', 'apps', 'web', 'dist'),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir;
  }
  return undefined;
}

interface PlaywrightLocator {
  waitFor(opts: { state: string; timeout: number }): Promise<void>;
  fill(value: string): Promise<void>;
  click(): Promise<void>;
  innerText(): Promise<string>;
  allInnerTexts(): Promise<string[]>;
  count(): Promise<number>;
  last(): PlaywrightLocator;
  scrollIntoViewIfNeeded(opts?: { timeout?: number }): Promise<void>;
}

interface PlaywrightPage {
  goto(url: string, opts: { waitUntil: string; timeout: number }): Promise<unknown>;
  getByTestId(id: string): PlaywrightLocator;
  locator(selector: string): PlaywrightLocator;
  screenshot(opts: { path: string; fullPage: boolean; timeout?: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  url(): string;
  video(): { path(): Promise<string> } | null;
}

interface PlaywrightContext {
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

interface PlaywrightBrowser {
  newContext(opts: Record<string, unknown>): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

interface PlaywrightChromium {
  launch(opts: { headless: boolean }): Promise<PlaywrightBrowser>;
}

function loadPlaywrightChromium(hostRepoRoot: string): PlaywrightChromium {
  const require = createRequire(import.meta.url);
  const candidates = [
    '@playwright/test',
    join(hostRepoRoot, 'node_modules', '@playwright', 'test'),
    join(homedir(), 'deploy-build', 'node_modules', '@playwright', 'test'),
  ];
  for (const id of candidates) {
    try {
      const mod = require(id) as { chromium?: PlaywrightChromium } | undefined;
      if (mod?.chromium) return mod.chromium;
    } catch {}
  }
  throw new Error('Could not resolve @playwright/test chromium for Cairn UI dispatch');
}

function gitOut(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15_000 }).trim();
}

const TERMINAL_OR_IDLE_WORKER =
  /^(completed|closed|done|failed|killed|stopped|succeeded|warm_idle|disposed)$/;

export interface ToolCallTrace {
  name: string;
  status: string;
  summary: string;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstNonEmptyString(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return null;
}

function summarizeToolArgs(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw.trim().slice(0, 160);
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  try {
    const json = JSON.stringify(raw);
    if (!json || json === '{}' || json === '[]' || json === '""') return '';
    return json.slice(0, 160);
  } catch {
    return '';
  }
}

function extractToolPayloadFields(p: Record<string, unknown>): {
  callId: string | null;
  name: string | null;
  status: string;
  summary: string;
} {
  const nestedContainers = ['toolCall', 'tool_call', 'call', 'toolResult', 'tool_result']
    .map((k) => asPlainObject(p[k]))
    .filter((v): v is Record<string, unknown> => v !== null);
  const toolObj = asPlainObject(p.tool);

  const callId =
    firstNonEmptyString(p, ['callId', 'call_id', 'toolCallId', 'tool_call_id', 'id']) ??
    nestedContainers
      .map((c) => firstNonEmptyString(c, ['callId', 'call_id', 'toolCallId', 'tool_call_id', 'id']))
      .find((v): v is string => v !== null) ??
    null;

  let name =
    firstNonEmptyString(p, ['name', 'toolName', 'tool_name']) ??
    (typeof p.tool === 'string' && p.tool.trim().length > 0 ? p.tool.trim() : null) ??
    firstNonEmptyString(toolObj, ['name', 'toolName', 'tool_name']) ??
    nestedContainers
      .map((c) => firstNonEmptyString(c, ['name', 'toolName', 'tool_name']))
      .find((v): v is string => v !== null) ??
    firstNonEmptyString(p, ['title']);

  if (name === 'tool') name = firstNonEmptyString(p, ['title']) ?? name;

  const rawResult = p.result === 'ok' || p.result === 'failed' ? p.result : null;
  const rawStatus =
    rawResult ??
    firstNonEmptyString(p, ['status', 'state', 'outcome', 'phase', 'stage']) ??
    nestedContainers
      .map((c) => firstNonEmptyString(c, ['status', 'state', 'outcome', 'phase', 'stage']))
      .find((v): v is string => v !== null);
  const isError =
    p.isError === true ||
    p.is_error === true ||
    rawResult === 'failed' ||
    nestedContainers.some((c) => c.isError === true || c.is_error === true);
  const status = rawStatus ?? (isError ? 'error' : 'ok');

  const rawSummaryCandidates = [
    p.input,
    p.args,
    p.arguments,
    p.command,
    p.path,
    p.filePath,
    p.file_path,
    p.query,
    p.pattern,
    p.url,
    ...nestedContainers.flatMap((c) => [
      c.input,
      c.args,
      c.arguments,
      c.command,
      c.path,
      c.query,
      c.title,
    ]),
    p.title,
  ];
  let summary = '';
  for (const cand of rawSummaryCandidates) {
    const s = summarizeToolArgs(cand);
    if (s.length > 0) {
      summary = s;
      break;
    }
  }
  return { callId, name, status, summary };
}

export function extractOarToolCalls(records: unknown[]): ToolCallTrace[] {
  const calls: ToolCallTrace[] = [];
  const byCallId = new Map<string, number>();

  for (const rec of records) {
    const r = asPlainObject(rec);
    if (!r) continue;
    const kind = String(r.kind ?? r.type ?? '');
    const payload = asPlainObject(r.payload);
    const isToolRecord =
      kind === 'tool' ||
      kind === 'tool_use' ||
      kind === 'tool_call' ||
      (payload !== null &&
        ['tool', 'tool_use', 'tool_call', 'tool_result'].includes(
          String(payload.kind ?? payload.type ?? ''),
        ));
    if (!isToolRecord) continue;

    const source = payload ?? r;
    const extracted = extractToolPayloadFields(source);
    const fallbackName =
      firstNonEmptyString(r, ['toolName', 'name', 'tool']) ??
      (payload ? firstNonEmptyString(payload, ['kind', 'type']) : null);
    const name = extracted.name ?? fallbackName ?? 'tool';
    const summary =
      extracted.summary || summarizeToolArgs(r.input ?? r.args ?? r.arguments ?? r.command ?? '');

    const existingIdx = extracted.callId !== null ? byCallId.get(extracted.callId) : undefined;
    const existing = existingIdx !== undefined ? calls[existingIdx] : undefined;
    if (existingIdx !== undefined && existing !== undefined) {
      const isNonTerminal = (s: string) =>
        s === 'started' || s === 'running' || s === 'progress' || s === 'pending';
      const nextStatus =
        !isNonTerminal(extracted.status) || isNonTerminal(existing.status)
          ? extracted.status
          : existing.status;
      calls[existingIdx] = {
        name: existing.name !== 'tool' ? existing.name : name,
        status: nextStatus,
        summary: existing.summary || summary,
      };
      continue;
    }

    if (extracted.callId !== null) {
      byCallId.set(extracted.callId, calls.length);
    }
    calls.push({ name, status: extracted.status, summary });
  }
  return calls.slice(0, 40);
}

export function extractCoordinatorToolCalls(
  messages: Array<{ role: string; content: unknown }>,
  coordinatorRecords: unknown[] = [],
): ToolCallTrace[] {
  const calls: ToolCallTrace[] = [...extractOarToolCalls(coordinatorRecords)];
  for (const m of messages) {
    const raw = m.content;
    const parts = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).parts)
        ? ((raw as Record<string, unknown>).parts as unknown[])
        : [];
    for (const part of parts) {
      const p = asPlainObject(part);
      if (!p) continue;
      const pType = String(p.type ?? '');
      if (
        pType === 'tool-call' ||
        pType === 'tool_use' ||
        pType === 'tool' ||
        pType === 'toolCall'
      ) {
        const extracted = extractToolPayloadFields(p);
        calls.push({
          name: extracted.name ?? 'tool',
          status: extracted.status,
          summary: extracted.summary,
        });
      }
    }
  }
  return calls.slice(0, 30);
}

export function extractCoordinatorFinalReply(
  messages: Array<{ role: string; content: unknown }>,
): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || (m.role !== 'assistant' && m.role !== 'robot')) continue;
    const raw = m.content;
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
    const parts = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).parts)
        ? ((raw as Record<string, unknown>).parts as unknown[])
        : [];
    const textChunks: string[] = [];
    for (const part of parts) {
      const p = asPlainObject(part);
      if (!p) continue;
      if (p.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0) {
        textChunks.push(p.text.trim());
      } else if (typeof p.markdown === 'string' && p.markdown.trim().length > 0) {
        textChunks.push(p.markdown.trim());
      }
    }
    const joined = textChunks.join('\n').trim();
    if (joined.length > 0) return joined;
  }
  return '';
}

async function settleWorkers(
  stack: Awaited<ReturnType<typeof openStack>>,
  deadlineMs: number,
  onWorkerActive?: () => Promise<void>,
): Promise<void> {
  let idleSeenAt: number | null = null;
  let capturedActive = false;
  while (Date.now() < deadlineMs) {
    const remMs = deadlineMs - Date.now();
    if (remMs <= 0) break;
    await Promise.race([stack.coordinator.idle(), new Promise<void>((r) => setTimeout(r, remMs))]);
    if (Date.now() >= deadlineMs) break;
    const workers = stack.s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.kind, 'worker'))
      .orderBy(asc(sessionTable.createdAt))
      .all();
    const activeWorkers = workers.some((w) => !TERMINAL_OR_IDLE_WORKER.test(w.status));
    if (workers.length > 0 && !capturedActive && onWorkerActive) {
      capturedActive = true;
      try {
        await onWorkerActive();
      } catch {}
    }
    const pendingInput =
      stack.s.db
        .select({ state: coordinatorInput.state })
        .from(coordinatorInput)
        .where(eq(coordinatorInput.state, 'pending'))
        .get() !== undefined;
    const inflightFollowup =
      stack.s.db
        .select({ id: oarSessionFollowup.id })
        .from(oarSessionFollowup)
        .where(inArray(oarSessionFollowup.state, ['queued_offline', 'relayed', 'resuming']))
        .get() !== undefined;

    if (!activeWorkers && !pendingInput && !inflightFollowup) {
      idleSeenAt ??= Date.now();
      if (Date.now() - idleSeenAt >= 1_500) return;
    } else {
      idleSeenAt = null;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

export async function runCairnBridge(opts: {
  cwd: string;
  prompt: string;
  model: string;
  timeoutSec: number;
  uiDispatch?: boolean;
  uiCaptureDir?: string;
}): Promise<Record<string, unknown>> {
  const cwd = resolve(opts.cwd);
  const apiKey = resolveBridgeApiKey(opts.model);
  const envCopy: NodeJS.ProcessEnv = {
    ...process.env,
    CAIRN_LOCAL_HEAVY: '1',
    npm_config_verify_deps_before_run: 'false',
    pnpm_config_verify_deps_before_run: 'false',
    pnpm_config_offline: 'true',
    npm_config_offline: 'true',
    [COORDINATOR_MODEL_ENV]: opts.model,
  };

  const headSha = gitOut(cwd, ['rev-parse', 'HEAD']);
  const branchName = gitOut(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const tempBranch =
    branchName === 'HEAD'
      ? `bench-base-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : null;
  const baseBranch = tempBranch ?? branchName;
  if (tempBranch !== null) {
    execFileSync('git', ['-C', cwd, 'checkout', '-B', tempBranch, headSha], {
      encoding: 'utf8',
      timeout: 10_000,
    });
  }

  const hostRepoRoot = resolve(import.meta.dirname, '..', '..');
  const setupHookPath = join(cwd, '.agents', 'setup');
  if (existsSync(setupHookPath) && existsSync(join(hostRepoRoot, 'node_modules'))) {
    writeFileSync(setupHookPath, renderOfflineSetupScript(hostRepoRoot), 'utf8');
    chmodSync(setupHookPath, 0o755);
    const npmrcPath = join(cwd, '.npmrc');
    const existingNpmrc = existsSync(npmrcPath) ? readFileSync(npmrcPath, 'utf8') : '';
    if (!/(^|\n)verify-deps-before-run\s*=/.test(existingNpmrc)) {
      const prefix = existingNpmrc.length > 0 && !existingNpmrc.endsWith('\n') ? '\n' : '';
      writeFileSync(npmrcPath, `${existingNpmrc}${prefix}verify-deps-before-run=false\n`, 'utf8');
    }
    execFileSync('git', ['-C', cwd, 'add', '.agents/setup', '.npmrc'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    execFileSync(
      'git',
      [
        '-C',
        cwd,
        '-c',
        'user.email=bench@cairn.local',
        '-c',
        'user.name=Cairn Bench',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'bench: offline setup',
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
  }

  const realHome = homedir();
  const realToolsHome = join(realHome, '.cairn');
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
    const defaultBrowsers = join(realHome, '.cache', 'ms-playwright');
    if (existsSync(defaultBrowsers)) {
      process.env.PLAYWRIGHT_BROWSERS_PATH = defaultBrowsers;
    }
  }
  const wantUiDispatch = Boolean(opts.uiDispatch || opts.uiCaptureDir);
  const webDir = wantUiDispatch ? resolveWebDistDir(hostRepoRoot) : undefined;
  if (wantUiDispatch && !webDir) {
    throw new Error('UI dispatch requested but apps/web/dist/index.html was not found');
  }
  const uiCaptureDir = opts.uiCaptureDir ? resolve(opts.uiCaptureDir) : undefined;
  if (uiCaptureDir) mkdirSync(uiCaptureDir, { recursive: true });

  const startedAt = Date.now();
  process.stderr.write(
    `[cairn-bridge] opening stack model=${opts.model} uiDispatch=${wantUiDispatch}\n`,
  );
  assertWeeklyBudgetOpen(envCopy);
  const stack = await openStack({ apiKey, ...(webDir ? { webDir } : {}) }, envCopy);
  let daemon: Awaited<ReturnType<typeof attachDaemon>> | undefined;
  let browser: PlaywrightBrowser | undefined;
  let browserContext: PlaywrightContext | undefined;
  let page: PlaywrightPage | undefined;
  const uiScreenshots: string[] = [];
  let uiVideoPath: string | null = null;
  let uiDispatched = false;
  let uiUrl: string | null = null;
  let uiReplyBubbleCount = 0;
  let uiCoordinatorReplyText = '';

  try {
    process.stderr.write(`[cairn-bridge] attaching daemon\n`);
    daemon = await attachDaemon(stack, { toolsHome: realToolsHome });
    process.stderr.write(
      `[cairn-bridge] daemon attached machineId=${daemon.machineId} serverUrl=${daemon.serverUrl}\n`,
    );
    const projRes = await req(stack.s.app, 'POST', '/api/projects', {
      name: 'cairn-bench',
      repoKind: 'local',
      localPath: cwd,
      localMachineId: daemon.machineId,
      baseBranch,
    });
    if (projRes.status >= 300) {
      throw new Error(`POST /api/projects failed (${projRes.status})`);
    }
    const projectRow = stack.s.db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.name, 'cairn-bench'))
      .get();
    if (!projectRow) throw new Error('project cairn-bench missing after create');

    process.stderr.write(`[cairn-bridge] asking coordinator\n`);
    const progressTimer = setInterval(() => {
      try {
        const ws = stack.s.db
          .select({ id: sessionTable.id, status: sessionTable.status, kind: sessionTable.kind })
          .from(sessionTable)
          .all();
        const msgs = stack.s.db.select({ role: chiefMessage.role }).from(chiefMessage).all();
        process.stderr.write(
          `[cairn-bridge] tick elapsed=${Math.round((Date.now() - startedAt) / 1000)}s msgs=${msgs.length} sessions=${JSON.stringify(ws.map((w) => `${w.kind}:${w.status}`))}\n`,
        );
      } catch {}
    }, 10_000);

    let threadId = '';
    try {
      if (wantUiDispatch) {
        const chromium = loadPlaywrightChromium(hostRepoRoot);
        browser = await chromium.launch({ headless: true });
        browserContext = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          timezoneId: 'Asia/Shanghai',
          ...(uiCaptureDir
            ? { recordVideo: { dir: uiCaptureDir, size: { width: 1440, height: 900 } } }
            : {}),
        });
        page = await browserContext.newPage();
        uiUrl = `${daemon.serverUrl}/app?project=${encodeURIComponent(projectRow.id)}`;
        await page.goto(uiUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        const input = page.getByTestId('chief-composer-input');
        await input.waitFor({ state: 'visible', timeout: 25_000 });
        const bodyText =
          (await page
            .locator('body')
            .innerText()
            .catch(() => '')) || '';
        if (/Sign in to Cairn|Connect a model source/i.test(bodyText)) {
          throw new Error(
            `Cairn UI not authenticated or missing model source: ${bodyText.slice(0, 200)}`,
          );
        }
        if (uiCaptureDir) {
          const shot1 = join(uiCaptureDir, '01-ui-before-dispatch.png');
          await page.screenshot({ path: shot1, fullPage: false });
          uiScreenshots.push(shot1);
        }
        const sendBtn = page.getByTestId('chief-composer-send');
        const msgCountBefore = stack.s.db
          .select({ id: chiefMessage.id })
          .from(chiefMessage)
          .all().length;
        await input.fill(opts.prompt);
        await sendBtn.click();
        const sendConfirmDeadline = Date.now() + 8_000;
        let promptStored = false;
        while (Date.now() < sendConfirmDeadline) {
          const msgsNow = stack.s.db.select({ role: chiefMessage.role }).from(chiefMessage).all();
          if (msgsNow.length > msgCountBefore && msgsNow.some((m) => m.role === 'user')) {
            promptStored = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        if (!promptStored) {
          await input.fill(opts.prompt);
          await sendBtn.click();
        }
        uiDispatched = true;
        process.stderr.write(`[cairn-bridge] dispatched prompt via real Cairn UI (${uiUrl})\n`);

        const threadDeadline = Date.now() + 20_000;
        while (Date.now() < threadDeadline) {
          const tRow = stack.s.db
            .select({ id: chiefThread.id })
            .from(chiefThread)
            .orderBy(asc(chiefThread.createdAt))
            .all()
            .at(-1);
          if (tRow) {
            threadId = tRow.id;
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        await Promise.race([
          stack.coordinator.idle(),
          new Promise<void>((r) => setTimeout(r, Math.max(5_000, opts.timeoutSec * 1000 - 30_000))),
        ]);
        if (uiCaptureDir) {
          await page.waitForTimeout(800);
          const shot2 = join(uiCaptureDir, '02-ui-dispatched.png');
          await page.screenshot({ path: shot2, fullPage: false });
          uiScreenshots.push(shot2);
        }
      } else {
        const sentRes = await req(stack.s.app, 'POST', `/api/teams/${stack.teamId}/chief/threads`, {
          content: opts.prompt,
          projectId: projectRow.id,
        });
        if (sentRes.status >= 300) {
          throw new Error(`POST chief/threads failed (${sentRes.status})`);
        }
        const sentJson = (await sentRes.json()) as { thread: { id: string } };
        threadId = sentJson.thread.id;
        await Promise.race([
          stack.coordinator.idle(),
          new Promise<void>((r) => setTimeout(r, Math.max(5_000, opts.timeoutSec * 1000 - 30_000))),
        ]);
      }
      process.stderr.write(`[cairn-bridge] coordinator replied thread=${threadId}\n`);
      const deadlineMs = startedAt + opts.timeoutSec * 1000;
      const settleDeadlineMs = Math.max(startedAt + 15_000, deadlineMs - 45_000);
      await settleWorkers(stack, settleDeadlineMs, async () => {
        if (page && uiCaptureDir) {
          await page.waitForTimeout(1_000);
          const shotActive = join(uiCaptureDir, '02b-ui-worker-running.png');
          await page.screenshot({ path: shotActive, fullPage: false });
          uiScreenshots.push(shotActive);
        }
      });
      const replyWaitDeadline = Math.min(
        Date.now() + 15_000,
        Math.max(Date.now() + 2_000, deadlineMs - 10_000),
      );
      while (Date.now() < replyWaitDeadline) {
        const remReplyMs = replyWaitDeadline - Date.now();
        if (remReplyMs <= 0) break;
        await Promise.race([
          stack.coordinator.idle(),
          new Promise<void>((r) => setTimeout(r, remReplyMs)),
        ]);
        const curMsgs = stack.s.db
          .select({ role: chiefMessage.role, content: chiefMessage.content })
          .from(chiefMessage)
          .orderBy(asc(chiefMessage.createdAt))
          .all();
        const latestReply = extractCoordinatorFinalReply(curMsgs);
        if (latestReply.length > 0) {
          if (!page) break;
          const replyLoc = page.locator('[data-testid="chief-reply"]');
          const cnt = await replyLoc.count().catch(() => 0);
          if (cnt > 0) {
            const texts = await replyLoc.allInnerTexts().catch(() => []);
            if (texts.some((t) => t.trim().length > 0)) break;
          }
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      if (page) {
        const replyLoc = page.locator('[data-testid="chief-reply"]');
        uiReplyBubbleCount = await replyLoc.count().catch(() => 0);
        if (uiReplyBubbleCount > 0) {
          try {
            await replyLoc.last().scrollIntoViewIfNeeded({ timeout: 2_000 });
          } catch {}
          const texts = await replyLoc.allInnerTexts().catch(() => []);
          uiCoordinatorReplyText =
            texts
              .map((t) => t.trim())
              .filter((t) => t.length > 0)
              .at(-1) ?? '';
        }
        process.stderr.write(
          `[cairn-bridge] ui-final url=${page.url()} replyBubbles=${uiReplyBubbleCount} replyPreview=${JSON.stringify(uiCoordinatorReplyText.slice(0, 120))}\n`,
        );
        if (uiCaptureDir) {
          await page.waitForTimeout(800);
          const shot3 = join(uiCaptureDir, '03-ui-completed.png');
          await page.screenshot({ path: shot3, fullPage: false, timeout: 5_000 });
          uiScreenshots.push(shot3);
        }
      }
      process.stderr.write(`[cairn-bridge] workers settled\n`);
    } finally {
      clearInterval(progressTimer);
      if (page && browserContext) {
        try {
          const video = page.video();
          await Promise.race([
            browserContext.close(),
            new Promise<void>((r) => setTimeout(r, 3_000)),
          ]);
          if (video && uiCaptureDir) {
            const rawVid = await Promise.race([
              video.path(),
              new Promise<string>((r) => setTimeout(() => r(''), 3_000)),
            ]);
            if (rawVid && existsSync(rawVid)) {
              const dstVid = join(uiCaptureDir, 'ui-dispatch.webm');
              copyFileSync(rawVid, dstVid);
              uiVideoPath = dstVid;
            }
          }
        } catch {}
      }
      if (browser) {
        try {
          await Promise.race([browser.close(), new Promise<void>((r) => setTimeout(r, 3_000))]);
        } catch {}
      }
    }

    const workers = stack.s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.kind, 'worker'))
      .orderBy(asc(sessionTable.createdAt))
      .all();
    const helpers = stack.s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.kind, 'helper'))
      .orderBy(asc(sessionTable.createdAt))
      .all();
    const coordMsgs = stack.s.db
      .select({ role: chiefMessage.role, content: chiefMessage.content })
      .from(chiefMessage)
      .orderBy(asc(chiefMessage.createdAt))
      .all();

    const toEpochMs = (value: unknown, fallback: number): number => {
      if (value instanceof Date) return value.getTime();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string') {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
      }
      return fallback;
    };
    const store = oarStreamStoreOf(stack.s.ctx);
    const workerTraces = workers.map((w) => {
      const records = store.readAll(w.id);
      const receipt = latestGitReceipt(records);
      const toolCalls = extractOarToolCalls(records);
      const wStart = toEpochMs(w.createdAt, startedAt);
      const wEnd = toEpochMs(w.updatedAt, Date.now());
      return {
        session_id: w.id,
        status: w.status,
        title: '',
        wall_clock_sec: Number((Math.max(0, wEnd - wStart) / 1000).toFixed(2)),
        tool_call_count: toolCalls.length,
        tool_calls: toolCalls,
        git_receipt: receipt,
      };
    });
    const helperTraces = helpers.map((h) => {
      const records = store.readAll(h.id);
      const toolCalls = extractOarToolCalls(records);
      const hStart = toEpochMs(h.createdAt, startedAt);
      const hEnd = toEpochMs(h.updatedAt, Date.now());
      return {
        session_id: h.id,
        parent_session_id: h.parentSessionId ?? null,
        status: h.status,
        wall_clock_sec: Number((Math.max(0, hEnd - hStart) / 1000).toFixed(2)),
        tool_call_count: toolCalls.length,
        tool_calls: toolCalls,
      };
    });

    const primaryWorker = workers.at(-1) ?? null;
    if (primaryWorker) {
      const records = store.readAll(primaryWorker.id);
      const receipt = latestGitReceipt(records);
      process.stderr.write(
        `[cairn-bridge] primaryWorker=${primaryWorker.id} status=${primaryWorker.status} receipt=${JSON.stringify(receipt)}\n`,
      );
      const currentHead = gitOut(cwd, ['rev-parse', 'HEAD']);
      if (receipt !== null && ((receipt.ahead ?? 0) > 0 || Boolean(receipt.headSha))) {
        const shipRes = await req(
          stack.s.app,
          'POST',
          `/api/oar/sessions/${primaryWorker.id}/ship`,
          {},
        );
        if (shipRes.status < 300) {
          const shipDeadline = Date.now() + 30_000;
          while (Date.now() < shipDeadline) {
            const row = stack.s.db
              .select({ ship: sessionTable.ship })
              .from(sessionTable)
              .where(eq(sessionTable.id, primaryWorker.id))
              .get();
            if (row?.ship?.state === 'shipped' || row?.ship?.state === 'failed') break;
            await new Promise((r) => setTimeout(r, 400));
          }
        }
      }
      if (gitOut(cwd, ['rev-parse', 'HEAD']) === currentHead) {
        const taskRef = `refs/heads/cairn/task-${primaryWorker.id}`;
        const workerDir = join(stack.homeDir, 'runner-home', 'workspaces', primaryWorker.id);
        try {
          if (existsSync(workerDir)) {
            try {
              const dirty = gitOut(workerDir, ['status', '--porcelain']);
              if (dirty.length > 0) {
                execFileSync('git', ['-C', workerDir, 'add', '-A'], {
                  encoding: 'utf8',
                  timeout: 10_000,
                });
                execFileSync(
                  'git',
                  [
                    '-C',
                    workerDir,
                    '-c',
                    'user.email=bench@cairn.local',
                    '-c',
                    'user.name=Cairn Bench',
                    '-c',
                    'commit.gpgsign=false',
                    'commit',
                    '-qm',
                    'bench: wip',
                  ],
                  { encoding: 'utf8', timeout: 10_000 },
                );
              }
            } catch {}
            try {
              execFileSync('git', ['-C', cwd, 'fetch', workerDir, 'HEAD'], {
                encoding: 'utf8',
                timeout: 15_000,
              });
            } catch {}
          }
          const targetSha =
            receipt?.headSha ||
            (() => {
              try {
                return gitOut(cwd, ['rev-parse', '--verify', '-q', 'FETCH_HEAD']);
              } catch {
                return gitOut(cwd, ['rev-parse', '--verify', '-q', taskRef]);
              }
            })();
          if (targetSha) {
            try {
              execFileSync('git', ['-C', cwd, 'merge', '--ff-only', targetSha], {
                encoding: 'utf8',
                timeout: 15_000,
              });
            } catch {
              execFileSync('git', ['-C', cwd, 'checkout', '-f', targetSha], {
                encoding: 'utf8',
                timeout: 15_000,
              });
            }
          }
        } catch {}
      }
    }

    const calls = await Promise.race([
      stack.tap.calls(),
      new Promise<Awaited<ReturnType<typeof stack.tap.calls>>>((r) =>
        setTimeout(() => r([]), 5_000),
      ),
    ]);
    const costUsd = priceCalls(calls);
    const inputTokens = calls.reduce((s, c) => s + (c.inputTokens ?? 0), 0);
    const outputTokens = calls.reduce((s, c) => s + (c.outputTokens ?? 0), 0);
    const cacheTokens = calls.reduce((s, c) => s + (c.cacheReadTokens ?? 0), 0);
    const failedWorkers = workers.filter((w) => w.status === 'failed').length;
    const coordinators = stack.s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.kind, 'coordinator'))
      .orderBy(asc(sessionTable.createdAt))
      .all();
    const coordRecords = coordinators.flatMap((c) => store.readAll(c.id));
    const coordToolCalls = extractCoordinatorToolCalls(coordMsgs, coordRecords);
    const coordinatorFinalReply = extractCoordinatorFinalReply(coordMsgs);
    const wallClockSec = Number(((Date.now() - startedAt) / 1000).toFixed(3));
    const executionChannel = uiDispatched ? '真实浏览器 UI' : 'Harbor Bridge';

    const delegationTreeLines = [
      `Coordinator(thread=${threadId || 'none'}, ui=${uiDispatched}, msgs=${coordMsgs.length}, toolCalls=${coordToolCalls.length})`,
      ...workerTraces.map((w) => {
        const childHelpers = helperTraces.filter((h) => h.parent_session_id === w.session_id);
        const hStr =
          childHelpers.length > 0
            ? ` -> Helpers[${childHelpers.map((h) => `${h.session_id}:${h.status}(${h.tool_call_count} tools)`).join(', ')}]`
            : '';
        return `  └─ Worker(${w.session_id}, status=${w.status}, wall=${w.wall_clock_sec}s, toolCalls=${w.tool_call_count})${hStr}`;
      }),
    ];

    return {
      ok: failedWorkers === 0,
      mode: uiDispatched ? 'cairn_ui_verify_stack' : 'cairn_verify_stack',
      execution_channel: executionChannel,
      project_id: projectRow.id,
      thread_id: threadId,
      ui_dispatched: uiDispatched,
      ui_url: uiUrl,
      ui_screenshots: uiScreenshots,
      ui_video: uiVideoPath,
      ui_reply_bubble_count: uiReplyBubbleCount,
      ui_coordinator_reply_text: uiCoordinatorReplyText,
      coordinator_final_reply: coordinatorFinalReply,
      worker_session_ids: workers.map((w) => w.id),
      helper_session_ids: helpers.map((h) => h.id),
      worker_count: workers.length,
      helper_count: helpers.length,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_tokens: cacheTokens,
      cost_usd: Number(costUsd.toFixed(6)),
      wall_clock_sec: wallClockSec,
      human_steps: 1,
      error: failedWorkers > 0 ? `${failedWorkers} worker(s) failed` : null,
      orchestration_trace: {
        project_id: projectRow.id,
        thread_id: threadId,
        ui_dispatched: uiDispatched,
        coordinator: {
          message_count: coordMsgs.length,
          tool_call_count: coordToolCalls.length,
          tool_calls: coordToolCalls,
          provider_calls: calls.length,
        },
        workers: workerTraces,
        helpers: helperTraces,
        delegation_tree: delegationTreeLines.join('\n'),
        total_cost_usd: Number(costUsd.toFixed(6)),
        total_wall_clock_sec: wallClockSec,
      },
    };
  } finally {
    await Promise.race([
      Promise.allSettled([daemon?.close(), stack.close()]),
      new Promise((r) => setTimeout(r, 4_000)),
    ]);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cwd: { type: 'string' },
      'prompt-file': { type: 'string' },
      model: { type: 'string', default: 'opencode-go/deepseek-v4.1-flash' },
      'timeout-sec': { type: 'string', default: '600' },
      'ui-dispatch': { type: 'boolean', default: false },
      'ui-capture-dir': { type: 'string' },
    },
    strict: true,
  });
  if (!values.cwd || !values['prompt-file']) {
    throw new Error('--cwd and --prompt-file are required');
  }
  const prompt = readFileSync(values['prompt-file'], 'utf8');
  const res = await runCairnBridge({
    cwd: values.cwd,
    prompt,
    model: values.model || 'opencode-go/deepseek-v4.1-flash',
    timeoutSec: Math.max(60, Number(values['timeout-sec']) || 600),
    uiDispatch: Boolean(values['ui-dispatch'] || process.env.CAIRN_BENCH_UI_DISPATCH === '1'),
    uiCaptureDir: values['ui-capture-dir'] || process.env.CAIRN_BENCH_UI_CAPTURE_DIR || undefined,
  });
  process.stdout.write(`${JSON.stringify(res)}\n`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exit(1);
  });
}
