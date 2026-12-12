#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

import { enrollVerifyMachine } from './enroll-machine.mjs';
import { requireStack } from './stack-record.mjs';

const SCRIPT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const stack = requireStack({ scriptRoot: SCRIPT_REPO });
const REPO = stack.root;
const RUN_DIR = stack.runDir;
const EXPECT_OLD = process.argv.includes('--expect=old');
const SERVER = stack.api;
const WEB = stack.web;
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const EVIDENCE =
  process.env.VERIFY_EVIDENCE_DIR ??
  join(SCRIPT_REPO, '.claude/verify-evidence/' + ts + '-chief-catchup' + (EXPECT_OLD ? '-before' : ''));
mkdirSync(EVIDENCE, { recursive: true });

const checks = [];
function check(name, ok, detail) {
  if (typeof ok !== 'boolean') {
    throw new TypeError('check(' + JSON.stringify(name) + ') 的 ok 位须为 boolean，收到 ' + typeof ok);
  }
  checks.push({ name, ok, detail: detail ?? null });
  process.stdout.write((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + detail : '') + '\n');
}
const artifacts = [];
async function shot(page, name, opts) {
  const target = opts?.clip ? page.locator(opts.clip) : page;
  await target.screenshot({ path: join(EVIDENCE, name) });
  artifacts.push(name);
  process.stdout.write('shot  ' + name + '\n');
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('GET ' + url + ' → ' + res.status);
  return res.json();
}
async function sendJson(url, body, method, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  const res = await fetch(url, {
    method: method ?? 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= end) return null;
    await sleep(60);
  }
}

const DB_PATH = join(stack.homeDir ?? join(RUN_DIR, 'home'), 'server', 'server.db');

function seedEnabledClaudeSubscription(teamId) {
  const requireServer = createRequire(join(REPO, 'apps', 'server', 'package.json'));
  const Database = requireServer('better-sqlite3');
  const db = new Database(DB_PATH);
  const existing = db
    .prepare('SELECT id FROM claude_subscription WHERE teamId = ? AND enabledAt IS NOT NULL')
    .get(teamId);
  if (existing === undefined) {
    const now = Date.now();
    db.prepare(
      'INSERT INTO claude_subscription (id, teamId, label, accountName, tokenCipher, expiresAt, enabledAt, quotaWindows, models, lastCheck, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'verifyclaudefake',
      teamId,
      'Verify Claude',
      'verify',
      'not-a-real-cipher',
      null,
      now,
      null,
      JSON.stringify([{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }]),
      null,
      now,
    );
  }
  db.close();
}

async function openSse(url) {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'text/event-stream' } });
  if (!res.ok) throw new Error('SSE ' + url + ' → ' + res.status);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buf = '';
  let closed = false;
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data:')) {
            try {
              frames.push(JSON.parse(line.slice(5).trim()));
            } catch {

            }
          }
        }
        idx = buf.indexOf('\n\n');
      }
    }
  })().catch(() => {});
  return {
    frames,
    deltas: () => frames.filter((f) => f.type === 'text_delta').map((f) => f.text),
    close: () => {
      closed = true;
      ctrl.abort();
      void pump;
    },
    isClosed: () => closed,
  };
}

const teams = await getJson(SERVER + '/api/teams');
const teamId = teams[0]?.id;
if (!teamId) throw new Error('无 team——先重 launch（全新库 seed）');

seedEnabledClaudeSubscription(teamId);

const enrolled = await enrollVerifyMachine(SERVER, {
  teamId,
  name: 'catchup-probe-machine',
  cliVersion: '0.1.0',
  claudeCode: {
    installed: true,
    hostname: 'catchup-probe-host',
    models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
  },
  capabilities: { mcpServers: [], skills: [], runnerProtocolVersion: 3 },
});
const machineToken = enrolled.token;

const agent = await sendJson(SERVER + '/api/teams/' + teamId + '/routing-rules/coordinator', {
  provider: 'claude-code',
  modelId: 'claude-sonnet-5-5',
  machineId: enrolled.machineId,
}, 'PATCH');
if (![200, 201].includes(agent.status)) throw new Error('agent → ' + agent.status);
const AGENT_ID = agent.body?.id ?? agent.body?.agentId ?? agent.body?.record?.id;
if (!AGENT_ID) throw new Error('agent 无 id：' + JSON.stringify(agent.body));

const thread = await sendJson(SERVER + '/api/teams/' + teamId + '/chief/threads', {
  content: '请核对补发链路，先说明思路再给结论。',
  clientMessageId: 'catchup-probe-' + Date.now(),
});
if (thread.status !== 201) throw new Error('chief threads → ' + thread.status);
const threadId = thread.body?.thread?.id;
if (!threadId) throw new Error('thread 无 id：' + JSON.stringify(thread.body));

const claim = await sendJson(SERVER + '/api/machine/tasks/claim', {}, 'POST', machineToken);
const claimed = claim.body?.step?.step ?? claim.body?.step;
if (!claimed?.id) throw new Error('claim 失败：' + JSON.stringify(claim.body));
const stepId = claimed.id;

async function delta(text) {
  const res = await sendJson(
    SERVER + '/api/machine/tool/' + stepId,
    { kind: 'transcript_delta', text },
    'POST',
    machineToken,
  );
  if (res.status !== 200) throw new Error('delta → ' + res.status + ' ' + JSON.stringify(res.body));
  return res;
}
async function finishTurn(finalText) {
  const transcript = {
    stepId,
    messages: [{ id: 'probe-assistant-final', role: 'assistant', content: finalText, createdAt: Date.now() }],
  };
  const urls = await sendJson(
    SERVER + '/api/machine/upload-urls/' + stepId,
    { files: [{ name: 'transcript.json', size: JSON.stringify(transcript).length }] },
    'POST',
    machineToken,
  );
  const upload = urls.body?.uploads?.find((u) => u.name === 'transcript.json');
  if (!upload) throw new Error('upload-urls 无 transcript 槽：' + JSON.stringify(urls.body));
  const put = await fetch(upload.url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...(upload.headers ?? {}), authorization: 'Bearer ' + machineToken },
    body: JSON.stringify(transcript),
    signal: AbortSignal.timeout(8000),
  });
  if (!put.ok) throw new Error('PUT transcript → ' + put.status);
  const done = await sendJson(SERVER + '/api/machine/done/' + stepId, { status: 'success' }, 'POST', machineToken);
  if (done.status !== 200) throw new Error('done → ' + done.status);
}

const SEG_A = '第一步：读取仓库结构。';
const SEG_B = '第二步：核对补发语义。';
await delta(SEG_A);
await sleep(150);
await delta(SEG_B);
const PREFIX = SEG_A + SEG_B;

const STREAM_URL = SERVER + '/api/conversations/' + threadId + '/stream';

const s1 = await openSse(STREAM_URL);
await sleep(600);
const d1 = s1.deltas();
if (!EXPECT_OLD) {
  check(
    'A1 中场进场补发：首个 text_delta = 已流出前缀的精确拼接',
    d1.length === 1 && d1[0] === PREFIX,
    'deltas=' + JSON.stringify(d1),
  );
} else {
  check('O-A1 旧态零补发：订阅后无任何 text_delta', d1.length === 0, 'deltas=' + JSON.stringify(d1));
}

await delta('第三步：结论如下。');
await sleep(600);
const d2 = s1.deltas();
if (!EXPECT_OLD) {
  check(
    'A2 接缝不重不断：补发 + 实时增量 = 精确拼接',
    d2.join('') === PREFIX + '第三步：结论如下。' && d2.length === 2,
    JSON.stringify(d2),
  );
} else {
  check(
    'O-A2 旧态：实时增量照常（仅首帧丢失，非通道坏）',
    d2.length === 1 && d2[0] === '第三步：结论如下。',
    JSON.stringify(d2),
  );
}
s1.close();
await sleep(200);

const s2 = await openSse(STREAM_URL);
await sleep(600);
const d3 = s2.deltas();
if (!EXPECT_OLD) {
  check(
    'A3 断线重连：新流收到的快照 = 整段前缀（不重不丢）',
    d3.length === 1 && d3[0] === PREFIX + '第三步：结论如下。',
    'deltas=' + JSON.stringify(d3),
  );
} else {
  check('O-A3 旧态：重连同样零补发', d3.length === 0, 'deltas=' + JSON.stringify(d3));
}
s2.close();
await sleep(200);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 732 } });
await page.route('**/api.dicebear.com/**', (route) =>
  route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#888"/></svg>',
  }),
);

await page.goto(WEB + '/app?chief=' + threadId);
const drawer = page.locator('[data-testid="chief-stream"]');
await drawer.waitFor({ state: 'visible', timeout: 8000 });
await page.locator('[data-testid="chief-stream"] [data-testid="chief-msg"]').first().waitFor({ timeout: 8000 });
await drawer.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished))).catch(() => {});

const streamText = () => page.locator('[data-testid="chief-stream"]').innerText();
const tailText = async () => {
  const n = await page.locator('[data-testid="chief-stream"] [data-testid="chief-msg"]').count();
  if (n === 0) return '';
  return page.locator('[data-testid="chief-stream"] [data-testid="chief-msg"]').last().innerText();
};
const hasPrefix = await waitFor(async () => (await streamText()).includes(PREFIX), 5000, 'prefix');
if (!EXPECT_OLD) {
  check(
    'B1 中途进场：会话流不泄漏未封段原文（现行 Coordinator 面只显进行态）',
    hasPrefix === null,
  );
  await shot(page, '01-midturn-stream-prefix.png', { clip: '[data-testid="chief-stream"]' });
} else {
  check('O-B1 旧态：中途进场零文本（前缀丢失——发一条什么也没有）', hasPrefix === null);
  await shot(page, '01-before-midturn-no-text.png', { clip: '[data-testid="chief-stream"]' });
}

const frames = [];
async function grabFrame(tag) {
  const f = 'gif-' + String(frames.length).padStart(2, '0') + '-' + tag + '.png';
  await drawer.screenshot({ path: join(EVIDENCE, f) });
  frames.push(f);
}
await grabFrame('catchup');

const SEG_D = '第四步：追加验证断线重连。';
await delta(SEG_D);
const grew = await waitFor(async () => (await streamText()).includes(SEG_D), 5000, 'delta-d');
if (!EXPECT_OLD) {
  check('B2 继续流入场：未封段增量仍不直接落会话正文', grew === null);
} else {
  check('O-B2 旧态：进场后实时增量照常出现（通道本体健在）', grew !== null);
}
await sleep(250);
await grabFrame('delta-live');
await shot(page, '02-midturn-live-delta.png', { clip: '[data-testid="chief-stream"]' });

const SEG_E = '第五步：核对写盘顺序。';
const SEG_F = '第六步：核对越权面。';
const SEG_G = '第七步：收尾。';
for (const seg of [SEG_E, SEG_F, SEG_G]) {
  await delta(seg);
  await sleep(200);
  await grabFrame('stream');
}

const FINAL = PREFIX + '第三步：结论如下。' + SEG_D + SEG_E + SEG_F + SEG_G + ' 终稿：补发链路核对完成。';
await finishTurn(FINAL);
const converged = await waitFor(async () => (await streamText()).includes('终稿：补发链路核对完成。'), 6000, 'final');
check('C1 终局收敛：终稿行接管呈现', converged !== null);
await sleep(300);
await grabFrame('converged');
await shot(page, '03-converged-final.png', { clip: '[data-testid="chief-stream"]' });
const drawerText = await streamText();
const occurrences = drawerText.split(SEG_A).length - 1;
check('C2 不双份：已落库文本在会话流里只出现一次', occurrences === 1, 'occurrences=' + occurrences);
await browser.close();

const s3 = await openSse(STREAM_URL);
await sleep(900);
const d4 = s3.deltas();
check('D1 终局后缓冲清空：新流零 text_delta（下一回合从空开始）', d4.length === 0, 'deltas=' + JSON.stringify(d4));
s3.close();

const failed = checks.filter((c) => !c.ok);
writeFileSync(
  join(EVIDENCE, 'result.json'),
  JSON.stringify(
    {
      probe: 'chief-catchup',
      mode: EXPECT_OLD ? 'expect-old' : 'expect-new',
      ticket: '#740',
      stack: { server: SERVER, web: WEB, repo: REPO },
      threadId,
      machineStepId: stepId,
      prefix: PREFIX,
      gifFrames: frames,
      checks,
      artifacts,
    },
    null,
    2,
  ),
);
process.stdout.write('\n' + (checks.length - failed.length) + '/' + checks.length + ' PASS  evidence=' + EVIDENCE + '\n');
process.exit(failed.length > 0 ? 1 : 0);
