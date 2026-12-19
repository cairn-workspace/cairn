#!/usr/bin/env node

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { spawnOwned } from '../../../../scripts/testing/owned-process.mjs';

import { enrollVerifyMachine, writeDaemonMachineJson } from './enroll-machine.mjs';
import { requireStack } from './stack-record.mjs';

const SCRIPT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const stack = requireStack({ scriptRoot: SCRIPT_REPO });
const REPO = stack.root;
const RUN_DIR = stack.runDir;
const ports = stack.record;
const SERVER = stack.api;
const WEB = stack.web;
const DB = process.env.DB ?? join(RUN_DIR, 'home', 'server', 'server.db');
const STUB_VERSION = process.env.STUB_VERSION ?? '9.9.9-probe';
const MACHINE_NAME = 'probe-1050';
const EVIDENCE =
  process.env.VERIFY_EVIDENCE_DIR ?? join(REPO, 'docs', 'verify', '1050');
mkdirSync(EVIDENCE, { recursive: true });

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}\n`);
}
function save(name, data) {
  writeFileSync(
    join(EVIDENCE, name),
    typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`,
  );
}
function finish() {
  const passed = checks.filter((c) => c.ok).length;
  save('result.json', { probe: 'drive-1050-claude-bin', server: SERVER, web: WEB, checks });
  process.stdout.write(`\n${passed}/${checks.length} checks passed → ${EVIDENCE}\n`);
  if (passed !== checks.length) process.exitCode = 1;
}

async function jfetch(method, path, opts = {}) {
  const res = await fetch(`${SERVER}${path}`, {
    method,
    ...(opts.body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(opts.body) }
      : {}),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

function openDb() {
  const require2 = createRequire(join(REPO, 'apps/server/package.json'));
  const Database = require2('better-sqlite3');
  return new Database(DB, { readonly: true });
}

function machineRow(name) {
  const db = openDb();
  try {
    const row = db
      .prepare('SELECT name, online, "claudeCodeReport" FROM machine WHERE name = ? AND "retiredAt" IS NULL')
      .get(name);
    if (!row) return null;
    return {
      name: row.name,
      online: row.online,
      report: row.claudeCodeReport ? JSON.parse(row.claudeCodeReport) : null,
    };
  } finally {
    db.close();
  }
}

function writeStubBin(dir) {
  const p = join(dir, 'claude');
  writeFileSync(
    p,
    [
      '#!/bin/sh',
      'case "$1" in',
      `  --version) echo "${STUB_VERSION} (Claude Code)" ;;`,
      `  auth) echo '{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}' ;;`,
      'esac',
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(p, 0o755);
  return p;
}

function spawnDaemon({ home, env }) {
  const out = [];
  writeDaemonMachineJson(home, {
    machineId: env.machineId,
    token: env.machineToken,
    teamId: env.teamId,
    serverUrl: SERVER,
  });
  const { child, stop } = spawnOwned(
    process.execPath,
    [
      join(REPO, 'apps/daemon/node_modules/tsx/dist/cli.mjs'),
      'src/cli.ts',
      'start',
      '-f',
      '--server',
      SERVER,
      '--name',
      MACHINE_NAME,
      '--team',
      env.teamId,
    ],
    {
      cwd: join(REPO, 'apps/daemon'),
      env: { ...env.env, CAIRN_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      name: 'verify-1050-daemon',
      graceMs: 6_000,
    },
  );
  child.stdout.on('data', (d) => out.push(String(d)));
  child.stderr.on('data', (d) => out.push(String(d)));
  return { child, out, stop };
}

async function waitForReport(name, predicate, timeoutMs = 30_000) {
  const started = Date.now();
  let last = null;
  for (;;) {
    last = machineRow(name);
    if (last?.report && predicate(last.report)) return last;
    if (Date.now() - started > timeoutMs) return last;
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

const PAGE = '/app/resources/providers?runtime=claude-code';
const HEAD = '[data-route="/app/resources/providers"] [data-testid="runtime-head"][data-runtime="claude-code"]';

const teamRes = await jfetch('GET', '/api/teams');
const teamId = teamRes.body?.[0]?.id ?? teamRes.body?.teams?.[0]?.id;
if (!teamId) {
  check('stack-ready', false, `GET /api/teams 取不到 teamId：${JSON.stringify(teamRes.body)}`);
  finish();
  process.exit(1);
}
check('stack-ready', true, `teamId=${teamId}`);

const enrolled = await enrollVerifyMachine(SERVER, { teamId, name: MACHINE_NAME, cliVersion: '0.1.0' });
check('machine-enroll', Boolean(enrolled.token && enrolled.machineId), `machineId=${enrolled.machineId}`);

const runsRoot = mkdtempSync(join(tmpdir(), 'cairn-1050-'));
const stubDir = join(runsRoot, 'bin');
mkdirSync(stubDir, { recursive: true });
const stubPath = writeStubBin(stubDir);

const baseEnv = { ...process.env, NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' };
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
  delete baseEnv[k];
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });

let handleA = null;
let handleB = null;
try {

  handleA = spawnDaemon({
    home: join(runsRoot, 'home-a'),
    env: { machineId: enrolled.machineId, machineToken: enrolled.token, teamId, env: { ...baseEnv, PATH: `${stubDir}:${baseEnv.PATH}` } },
  });
  const reportA = await waitForReport(MACHINE_NAME, (r) => r.bin?.version === STUB_VERSION);
  save('daemon-a.log', handleA.out.join(''));
  const logA = handleA.out.join('');
  check(
    'A1 daemon.log 报出探测结果',
    logA.includes(`claude binary: ${stubPath} (${STUB_VERSION})`),
    logA.split('\n').find((l) => l.includes('claude binary:')) ?? '无该行',
  );
  check(
    'A2 machine 行 bin 实测值',
    reportA?.report?.bin?.path === stubPath && reportA?.report?.bin?.version === STUB_VERSION,
    JSON.stringify(reportA?.report?.bin ?? null),
  );
  check(
    'A3 machine 行 auth 实测值',
    reportA?.report?.auth?.state === 'logged-in',
    JSON.stringify(reportA?.report?.auth ?? null),
  );

  const sourcesA = await jfetch('GET', `/api/teams/${teamId}/model-sources`);
  save('model-sources-a.json', sourcesA.body);
  const ccA = (sourcesA.body?.sources ?? []).find((s) => s.runtime === 'claude-code');
  check(
    'A4 model-sources 段带 bin/auth（server 透传）',
    ccA?.bin?.version === STUB_VERSION && ccA?.auth?.state === 'logged-in',
    JSON.stringify({ bin: ccA?.bin, auth: ccA?.auth }),
  );

  await page.goto(`${WEB}${PAGE}`);
  await page.waitForSelector(HEAD, { timeout: 30_000 });
  const headA = page.locator(HEAD);
  const textA = await headA.innerText();
  save('page-a.txt', textA);
  await headA.screenshot({ path: join(EVIDENCE, '01-installed-logged-in.png') });
  check(
    'A5 页面细字行报版本与路径',
    textA.includes(`claude ${STUB_VERSION} · ${stubPath}`),
    textA.replace(/\n/g, ' | '),
  );
  check(
    'A6 页面凭据态 = logged-in、无「未登录」角标',
    (await headA.getAttribute('data-auth')) === 'logged-in' && !textA.includes('未登录'),
    `data-auth=${await headA.getAttribute('data-auth')}`,
  );

  await handleA.stop();
  handleA = null;

  const enrolledB = await enrollVerifyMachine(SERVER, { teamId, name: MACHINE_NAME });
  handleB = spawnDaemon({
    home: join(runsRoot, 'home-b'),
    env: {
      machineId: enrolledB.machineId,
      machineToken: enrolledB.token,
      teamId,
      env: { ...baseEnv, CAIRN_CLAUDE_BIN: join(runsRoot, 'no-such-claude') },
    },
  });
  const reportB = await waitForReport(
    MACHINE_NAME,
    (r) => r.bin === null && r.auth !== undefined,
  );
  save('daemon-b.log', handleB.out.join(''));
  const logB = handleB.out.join('');
  check(
    'B1 daemon.log 报「PATH 上没有」',
    logB.includes('claude binary: not found on PATH'),
    logB.split('\n').find((l) => l.includes('claude binary:')) ?? '无该行',
  );
  check(
    'B2 machine 行 bin = null（探过了没有，不是空对象、不是键缺席）',
    reportB?.report !== null && 'bin' in (reportB?.report ?? {}) && reportB.report.bin === null,
    JSON.stringify(reportB?.report ?? null).slice(0, 160),
  );

  const sourcesB = await jfetch('GET', `/api/teams/${teamId}/model-sources`);
  save('model-sources-b.json', sourcesB.body);
  const ccB = (sourcesB.body?.sources ?? []).find((s) => s.runtime === 'claude-code');
  check(
    'B3 model-sources 段 bin = null（server 原样透传，不吞成缺席）',
    ccB !== undefined && 'bin' in ccB && ccB.bin === null,
    JSON.stringify(ccB?.bin ?? 'MISSING'),
  );

  await page.goto(`${WEB}${PAGE}`);
  await page.waitForSelector(HEAD, { timeout: 30_000 });
  const headB = page.locator(HEAD);
  const textB = await headB.innerText();
  save('page-b.txt', textB);
  await headB.screenshot({ path: join(EVIDENCE, '02-binary-missing.png') });

  check(
    'B4 页面回「未安装」（不再假报已安装）',
    textB.includes('未安装') && !textB.includes('已安装在'),
    textB.replace(/\n/g, ' | '),
  );
  check(
    'B5 页面无细字行、不写「未知」',
    (await headB.locator('[data-testid="runtime-bin"]').count()) === 0 && !textB.includes('未知'),
    textB.replace(/\n/g, ' | '),
  );
} finally {
  if (handleA) await handleA.stop();
  if (handleB) await handleB.stop();
  await browser.close();
  finish();
}
