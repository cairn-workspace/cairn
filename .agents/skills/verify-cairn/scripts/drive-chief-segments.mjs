#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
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
const SERVER = stack.api;
const WEB = stack.web;
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const EVIDENCE =
  process.env.VERIFY_EVIDENCE_DIR ?? join(SCRIPT_REPO, '.claude/verify-evidence/' + ts + '-chief-segments');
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
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  } catch (err) {
    throw new Error('GET ' + url + ' fetch failed: ' + (err?.name ?? err));
  }
  if (!res.ok) throw new Error('GET ' + url + ' → ' + res.status);
  return res.json();
}
async function sendJson(url, body, method, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  let res;
  try {
    res = await fetch(url, {
      method: method ?? 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    throw new Error((method ?? 'POST') + ' ' + url + ' fetch failed: ' + (err?.name ?? err));
  }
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
async function waitFor(fn, timeoutMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= end) return null;
    await sleep(80);
  }
}

const DB_PATH = join(stack.homeDir ?? join(RUN_DIR, 'home'), 'server', 'server.db');

async function apiRows(threadId) {
  const res = await sendJson(
    SERVER + '/api/conversations/' + threadId + '/messages',
    undefined,
    'GET',
  );
  const messages = res.body?.messages ?? [];
  return messages.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    createdAt: m.createdAt,
  }));
}

function openSqlite() {
  const requireServer = createRequire(join(REPO, 'apps', 'server', 'package.json'));
  const Database = requireServer('better-sqlite3');
  return new Database(DB_PATH);
}

function dbDump(threadId) {
  const db = openSqlite();
  const rows = db
    .prepare(
      'SELECT id, role, content, createdAt FROM chief_message WHERE threadId = ? ORDER BY createdAt, rowid',
    )
    .all(threadId);
  db.close();
  return rows;
}

function dbHasRow(threadId, id) {
  const db = openSqlite();
  const row = db
    .prepare('SELECT 1 AS present FROM chief_message WHERE threadId = ? AND id = ?')
    .get(threadId, id);
  db.close();
  return row !== undefined;
}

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

async function openSse(url, onFrame) {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'text/event-stream' } });
  if (!res.ok) throw new Error('SSE ' + url + ' → ' + res.status);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buf = '';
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
              const parsed = JSON.parse(line.slice(5).trim());
              frames.push(parsed);
              onFrame?.(parsed);
            } catch {

            }
          }
        }
        idx = buf.indexOf('\n\n');
      }
    }
  })().catch(() => {});
  return { frames, close: () => ctrl.abort(), pump };
}

const teams = await getJson(SERVER + '/api/teams');
const teamId = teams[0]?.id;
if (!teamId) throw new Error('无 team——先重 launch（全新库 seed）');

seedEnabledClaudeSubscription(teamId);

const enrolled = await enrollVerifyMachine(SERVER, {
  teamId,
  name: 'segments-probe-machine',
  cliVersion: '0.1.0',
  claudeCode: {
    installed: true,
    hostname: 'segments-probe-host',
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
const AGENT_ID = agent.body?.id ?? agent.body?.agentId ?? agent.body?.record?.id;
if (!AGENT_ID) throw new Error('agent 无 id：' + JSON.stringify(agent.body));

const thread = await sendJson(SERVER + '/api/teams/' + teamId + '/chief/threads', {
  content: '请依次核对三段，先说结论。',
  clientMessageId: 'segments-probe-' + Date.now(),
});
const threadId = thread.body?.thread?.id;
if (thread.status !== 201 || !threadId) throw new Error('chief threads → ' + thread.status);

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
  if (res.status !== 200) throw new Error('delta → ' + res.status);
}

async function segmentRow(row) {
  const res = await sendJson(
    SERVER + '/api/machine/tool/' + stepId,
    { kind: 'transcript_row', row },
    'POST',
    machineToken,
  );
  if (res.status !== 200)
    throw new Error('segment row → ' + res.status + ' ' + JSON.stringify(res.body));
}

async function toolRow(call) {
  const res = await sendJson(SERVER + '/api/machine/tool/' + stepId, call, 'POST', machineToken);
  if (res.status !== 200) throw new Error('tool row → ' + res.status);
}

let seq = 0;
const nextId = () => 'msg-' + stepId + '-' + ++seq;

const T0 = Date.now();
const at = (n) => T0 + n;

const RUN = String(Date.now() % 1000000);
const CALL_ID = 'call-1-' + RUN;
const FINAL_ID = 'probe-assistant-final-' + RUN;
const WRITE_PROBE_ID = 'probe-write-order-' + RUN;

async function finishTurn(finalText) {
  const transcript = {
    stepId,
    messages: [
      { id: FINAL_ID, role: 'assistant', content: finalText, createdAt: at(1020) },
    ],
  };
  const urls = await sendJson(
    SERVER + '/api/machine/upload-urls/' + stepId,
    { files: [{ name: 'transcript.json', size: JSON.stringify(transcript).length }] },
    'POST',
    machineToken,
  );
  const upload = urls.body?.uploads?.find((u) => u.name === 'transcript.json');
  if (!upload) throw new Error('upload-urls 无 transcript 槽');
  const put = await fetch(upload.url, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      ...(upload.headers ?? {}),
      authorization: 'Bearer ' + machineToken,
    },
    body: JSON.stringify(transcript),
    signal: AbortSignal.timeout(8000),
  });
  if (!put.ok) throw new Error('PUT transcript → ' + put.status);
  const done = await sendJson(
    SERVER + '/api/machine/done/' + stepId,
    { status: 'success' },
    'POST',
    machineToken,
  );
  if (done.status !== 200) throw new Error('done → ' + done.status);
}

async function writeOrderProbe(row) {
  const lockDb = openSqlite();
  let inTransaction = false;
  const out = {
    lockAcquired: false,
    serverBlockedWhileLocked: false,
    frameWhileLocked: false,
    rowWhileLocked: null,
    requestOk: false,
    requestError: null,
    frameAfterRelease: false,
    rowWhenFrameObserved: false,
  };
  try {
    for (let n = 0; n < 40 && !inTransaction; n++) {
      try {
        lockDb.exec('BEGIN IMMEDIATE');
        inTransaction = true;
      } catch (err) {
        if (!/locked/i.test(String(err?.message ?? err))) throw err;
        await sleep(50);
      }
    }
    out.lockAcquired = inTransaction;
    if (!inTransaction) return out;
    const request = segmentRow(row).then(
      () => ({ ok: true }),
      (err) => ({ ok: false, error: String(err?.message ?? err) }),
    );
    const holdUntil = Date.now() + 1600;
    while (Date.now() < holdUntil) {
      if (sse.frames.some((f) => f.type === 'message' && f.message?.id === row.id)) {
        out.frameWhileLocked = true;
      }
      try {
        await fetch(SERVER + '/api/user/me', { signal: AbortSignal.timeout(180) });
      } catch {
        out.serverBlockedWhileLocked = true;
      }
      await sleep(80);
    }
    out.rowWhileLocked = dbHasRow(threadId, row.id);
    lockDb.exec('ROLLBACK');
    inTransaction = false;
    const settled = await request;
    out.requestOk = settled.ok;
    out.requestError = settled.error ?? null;
    const frame = await waitFor(
      () => sse.frames.find((f) => f.type === 'message' && f.message?.id === row.id) ?? null,
      5000,
    );
    out.frameAfterRelease = frame !== null;
    out.rowWhenFrameObserved = frame !== null && dbHasRow(threadId, row.id);
    return out;
  } finally {
    if (inTransaction) {
      try {
        lockDb.exec('ROLLBACK');
      } catch {}
    }
    lockDb.close();
  }
}

const STREAM_URL = SERVER + '/api/conversations/' + threadId + '/stream';

const frameDbPresence = {};
const noteFrameDbPresence = (frame) => {
  if (frame?.type !== 'message' || typeof frame.message?.id !== 'string') return;
  const id = frame.message.id;
  if (frameDbPresence[id] !== undefined) return;
  try {
    frameDbPresence[id] = dbHasRow(threadId, id);
  } catch {
    frameDbPresence[id] = false;
  }
};
const sse = await openSse(STREAM_URL, noteFrameDbPresence);
await sleep(300);

await segmentRow({
  id: nextId(),
  role: 'assistant',
  content: [{ type: 'thinking', thinking: '先把三段的落点捋一遍。' }],
  createdAt: at(10),
});
await sleep(120);

await delta('第一步：读取仓库结构。');
await sleep(120);
await segmentRow({
  id: nextId(),
  role: 'assistant',
  content: [{ type: 'text', text: '第一步：读取仓库结构。' }],
  createdAt: at(20),
});
await sleep(120);

const writeProbe = await writeOrderProbe({
  id: WRITE_PROBE_ID,
  role: 'system',
  content: 'write-order probe',
  createdAt: at(30),
});
writeFileSync(join(EVIDENCE, 'write-order-probe.json'), JSON.stringify(writeProbe, null, 2) + '\n');
artifacts.push('write-order-probe.json');
check(
  'A3a 先落库再广播：写锁压住 chief_message 期间不得先出现 message 帧',
  writeProbe.lockAcquired &&
    writeProbe.serverBlockedWhileLocked &&
    !writeProbe.frameWhileLocked &&
    writeProbe.rowWhileLocked === false &&
    writeProbe.requestOk &&
    writeProbe.frameAfterRelease &&
    writeProbe.rowWhenFrameObserved,
  'probe=' + JSON.stringify(writeProbe),
);

await toolRow({ id: CALL_ID, name: 'todo_write', arguments: {}, startedAt: at(300) });
const toolLanded = await waitFor(
  async () => (await apiRows(threadId)).some((r) => r.id === CALL_ID),
  6000,
);
check('B0 工具行开始半落库（第五形之外的既有 live 工具行路径）', toolLanded === true, null);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 732 } });
try {
  await page.goto(WEB + '/app?chief=' + threadId, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="chief-stream"]', { timeout: 20000 });
  await waitFor(
    async () =>
      (await page.locator('[data-testid="chief-stream"]').innerText()).includes('第一步：读取仓库结构。'),
    8000,
  );
  const drawerText = await page.locator('[data-testid="chief-stream"]').innerText();
  writeFileSync(join(EVIDENCE, 'drawer-text.txt'), drawerText + '\n');
  artifacts.push('drawer-text.txt');
  check(
    'B1 会话流呈现已封正文段（thinking 与工具内部行不单独外露）',
    drawerText.includes('第一步：读取仓库结构。') &&
      !drawerText.includes('先把三段的落点捋一遍') &&
      !drawerText.includes('todo_write'),
    'streamText=' + JSON.stringify(drawerText.slice(0, 240)),
  );
  await shot(page, '01-chief-stream-inflight.png', { clip: '[data-testid="chief-stream"]' });
} finally {
  await browser.close();
}

await delta('第二步：核对补发语义。');
await sleep(400);

const late = await openSse(STREAM_URL);
await sleep(700);
const lateDeltas = late.frames.filter((f) => f.type === 'text_delta').map((f) => f.text);
check(
  'A4 D7 不变量：工具行落库后进场者仍拿到当前未封段的文本',
  lateDeltas.join('') === '第二步：核对补发语义。',
  'deltas=' + JSON.stringify(lateDeltas),
);
late.close();

await segmentRow({
  id: nextId(),
  role: 'assistant',
  content: [{ type: 'text', text: '第二步：核对补发语义。' }],
  createdAt: at(1000),
});
await toolRow({
  id: CALL_ID,
  name: 'todo_write',
  arguments: {},
  startedAt: at(300),
  endedAt: at(500),
  result: '{}',
  isError: false,
});
await sleep(300);

await delta('第三步：结论如下，三段全部核对通过。');
await segmentRow({
  id: nextId(),
  role: 'assistant',
  content: [{ type: 'text', text: '第三步：结论如下，三段全部核对通过。' }],
  createdAt: at(1010),
});

await finishTurn('三段已核对完毕，结论：全部通过。');
await sleep(800);
sse.close();

const rows = await apiRows(threadId);

let dump = [];
try {
  dump = dbDump(threadId);
} catch {
  dump = [];
}
writeFileSync(
  join(EVIDENCE, 'db-rows.json'),
  JSON.stringify({ viaApi: rows, viaSqlite: dump }, null, 2) + '\n',
);
artifacts.push('db-rows.json');
writeFileSync(
  join(EVIDENCE, 'frame-db-presence.json'),
  JSON.stringify(frameDbPresence, null, 2) + '\n',
);
artifacts.push('frame-db-presence.json');

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        typeof b === 'string'
          ? b
          : b !== null && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string'
            ? b.text
            : '',
      )
      .join('');
  }
  if (content !== null && typeof content === 'object' && content.type === 'text') {
    return typeof content.text === 'string' ? content.text : '';
  }
  return '';
}
function blockTypes(content) {
  let arr = content;
  if (typeof content === 'string') {
    try {
      arr = JSON.parse(content);
    } catch {
      return ['<string>'];
    }
  }
  return Array.isArray(arr)
    ? arr.map((b) => (b !== null && typeof b === 'object' ? b.type : '<scalar>'))
    : ['<scalar>'];
}
const isToolRow = (content) =>
  content !== null &&
  typeof content === 'object' &&
  !Array.isArray(content) &&
  content.kind === 'toolcall';

const idxOf = (pred) => rows.findIndex(pred);
const thinkIdx = idxOf((r) => blockTypes(r.content).includes('thinking'));
const seg1Idx = idxOf((r) => contentText(r.content).includes('读取仓库结构'));
const seg2Idx = idxOf((r) => contentText(r.content).includes('核对补发语义'));
const callIdx = idxOf((r) => isToolRow(r.content));
check(
  'A1 段序：思考段 → 正文段 → 工具行 → 下一段（封口点在工具到达那一刻）',
  thinkIdx >= 0 && seg1Idx > thinkIdx && callIdx > seg1Idx && seg2Idx > callIdx,
  'idx think/seg1/call/seg2 = ' + [thinkIdx, seg1Idx, callIdx, seg2Idx].join('/'),
);

const segRows = rows.filter((r) => {
  const t = blockTypes(r.content);
  return t.length === 1 && (t[0] === 'text' || t[0] === 'thinking');
});
check(
  'A2 落库形：段行 content = 单类型块数组（text / thinking 各成一行）',
  segRows.length === 4,
  '段行数=' + segRows.length + ' shapes=' + JSON.stringify(segRows.map((r) => blockTypes(r.content))),
);

const messageFrames = sse.frames.filter((f) => f.type === 'message');
const frameIds = messageFrames.map((f) => f.message.id);

const firstSeen = frameIds.filter((id, i) => frameIds.indexOf(id) === i);
const dbIds = rows.map((r) => r.id);

const dbOnlyFramed = dbIds.filter((id) => firstSeen.includes(id));
const missingAtFrame = firstSeen.filter((id) => frameDbPresence[id] !== true);
check(
  'A3b message 帧到达客户端时对应行已可从 SQLite 读出（帧到达时刻观测）',
  missingAtFrame.length === 0,
  'missingAtFrame=' + JSON.stringify(missingAtFrame) + ' presence=' + JSON.stringify(frameDbPresence),
);
check(
  'A3c 广播帧序 = DB 中的相对序（顺序一致性，不单独证明写库时刻）',
  frameIds.every((id) => dbIds.includes(id)) &&
    JSON.stringify(firstSeen) === JSON.stringify(dbOnlyFramed),
  'frames=' + JSON.stringify(firstSeen) + ' db=' + JSON.stringify(dbOnlyFramed),
);
const seg1Count = rows.filter(
  (r) => contentText(r.content).includes('读取仓库结构'),
).length;
check('A5 幂等：同一段文本恰一行（终稿同 id 覆盖不双份）', seg1Count === 1, 'count=' + seg1Count);

writeFileSync(
  join(EVIDENCE, 'stream-events.jsonl'),
  sse.frames.map((f) => JSON.stringify(f)).join('\n') + '\n',
);
artifacts.push('stream-events.jsonl');

const failed = checks.filter((c) => !c.ok).length;
writeFileSync(
  join(EVIDENCE, 'result.json'),
  JSON.stringify(
    {
      probe: 'chief-segments',
      ticket: '#955',
      stack: { server: SERVER, web: WEB, home: stack.homeDir ?? null },
      threadId,
      stepId,
      checks,
      artifacts,
    },
    null,
    2,
  ) + '\n',
);
process.stdout.write('\n' + (checks.length - failed) + '/' + checks.length + ' checks passed\n');
process.exit(failed === 0 ? 0 : 1);
