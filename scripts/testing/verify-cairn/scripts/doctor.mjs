#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { requireStack } from './stack-record.mjs';

const SCRIPT_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

const results = [];
const check = (ok, label, detail = '') => {
  results.push({ ok, label, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
};

let stack;
try {
  stack = requireStack({ scriptRoot: SCRIPT_ROOT });
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const API = stack.api;

check(
  groupAlive(stack.record.serverPid),
  `server 进程组存活(pid ${stack.record.serverPid})`,
  '挂了 → cleanup.mjs 后重 launch',
);
const getJson = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
  const body = await res.json();
  return { status: res.status, body };
};

try {
  const session = await getJson(`${API}/api/user/me`);
  check(
    session.status === 200 &&
      typeof session.body?.displayName === 'string' &&
      session.body.displayName.trim().length > 0,
    'GET /api/user/me returns a named owner',
    `status=${session.status} displayName=${session.body?.displayName}`,
  );

  const teams = await getJson(`${API}/api/teams`);
  check(
    teams.status === 200 && Array.isArray(teams.body) && teams.body.length >= 1,
    'GET /api/teams 200 且非空',
    `status=${teams.status} n=${teams.body?.length}`,
  );

  const projects = await getJson(`${API}/api/projects`);
  check(
    projects.status === 200 && Array.isArray(projects.body),
    'GET /api/projects 200',
    `status=${projects.status} n=${projects.body?.length}(全新库为 0,正常)`,
  );
} catch (err) {
  check(false, 'HTTP 探测失败', String(err?.message ?? err));
}

console.log(`worktree:${stack.root}(stack ${stack.record.stackId})`);
console.log(`home:${stack.homeDir}(用户真数据 ~/.cairn 不被本栈触碰)`);

const failed = results.filter((r) => !r.ok).length;
if (failed > 0) {
  console.error(`doctor:${failed} 项 FAIL`);
  process.exit(1);
}
console.log('doctor:all PASS');
