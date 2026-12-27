#!/usr/bin/env node

import { assertLiveStack } from './stack-record.mjs';

const TERMINAL_TARGET_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63})?$/;

function baseOf(api) {
  return api.replace(/\/+$/, '');
}

async function fetchJson(url, { method = 'GET', timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, { method, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    const detail =
      typeof body === 'string' && body.trim() !== ''
        ? body.slice(0, 160)
        : JSON.stringify(body)?.slice(0, 160);
    throw new Error(`${method} ${url} -> ${res.status}${detail ? ` ${detail}` : ''}`);
  }
  return body;
}

function firstLine(err) {
  return String(err?.message ?? err).split('\n')[0];
}

export function validTerminalTarget(target) {
  return typeof target === 'string' && TERMINAL_TARGET_RE.test(target) && !target.includes('..');
}

export function bindingSnapshot(bindings) {
  const out = new Map();
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    if (typeof binding?.taskId !== 'string' || binding.taskId === '') continue;
    if (!validTerminalTarget(binding.terminalTarget)) continue;
    out.set(binding.taskId, binding.terminalTarget);
  }
  return out;
}

export function spawnedHcTargets(before, after) {
  const prior = before instanceof Map ? before : bindingSnapshot(before);
  const now = after instanceof Map ? after : bindingSnapshot(after);
  const targets = [];
  for (const [taskId, target] of now) {
    if (prior.get(taskId) !== target) targets.push(target);
  }
  return [...new Set(targets)];
}

export function terminalTargetsOwnedByRun({ bindings, terminals, teamId, targets }) {
  const wanted = targets === undefined ? null : new Set(targets);
  const terminalByAddress = new Map();
  for (const terminal of Array.isArray(terminals) ? terminals : []) {
    if (typeof terminal?.address === 'string') terminalByAddress.set(terminal.address, terminal);
  }
  const targetUses = new Map();
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    if (!validTerminalTarget(binding?.terminalTarget)) continue;
    targetUses.set(binding.terminalTarget, (targetUses.get(binding.terminalTarget) ?? 0) + 1);
  }
  const owned = [];
  const skipped = [];
  const missing = [];
  const notLive = [];
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    const target = binding?.terminalTarget;
    if (wanted !== null && !wanted.has(target)) continue;
    const reject = (reason) => skipped.push({ target: String(target ?? '(missing)'), reason });
    if (!validTerminalTarget(target)) {
      reject('invalid-target');
      continue;
    }
    if (targetUses.get(target) !== 1) {
      reject('ambiguous-target');
      continue;
    }
    if (binding.teamId !== teamId || typeof binding.taskId !== 'string' || binding.taskId === '') {
      reject('binding-team-mismatch');
      continue;
    }
    const terminal = terminalByAddress.get(target);
    if (terminal === undefined) {
      missing.push(target);
      continue;
    }
    if (terminal.state !== 'live') {
      notLive.push(target);
      continue;
    }
    if (
      terminal.labels?.cairn_team_id !== teamId ||
      terminal.labels?.cairn_task_id !== binding.taskId
    ) {
      reject('labels-mismatch');
      continue;
    }
    owned.push(target);
  }
  return { owned: [...new Set(owned)], skipped, missing, notLive };
}

function requireRecordedTeamId(teamId) {
  if (typeof teamId !== 'string' || teamId === '') {
    throw new Error(
      'hc terminal ownership needs the team id recorded at verify stack launch; refusing to infer it from whichever server answers',
    );
  }
  return teamId;
}

export async function hcBindingSnapshot({ api, teamId, fetchImpl = fetch } = {}) {
  const effectiveTeam = requireRecordedTeamId(teamId);
  const body = await fetchJson(
    `${baseOf(api)}/api/teams/${encodeURIComponent(effectiveTeam)}/hc/tasks`,
    { fetchImpl },
  );
  return { teamId: effectiveTeam, bindings: Array.isArray(body?.bindings) ? body.bindings : [] };
}

export async function reapHcTerminals({
  api,
  teamId,
  bindings,
  targets,
  fetchImpl = fetch,
  timeoutMs = 8000,
}) {
  const effectiveTeam = requireRecordedTeamId(teamId);
  if (targets !== undefined && targets.length === 0) {
    return {
      teamId: effectiveTeam,
      considered: 0,
      owned: [],
      reaped: 0,
      stillLive: [],
      unconfirmed: [],
      skipped: [],
      missing: [],
      notLive: [],
      failures: [],
    };
  }
  const effectiveBindings =
    bindings ?? (await hcBindingSnapshot({ api, teamId: effectiveTeam, fetchImpl })).bindings;
  const terminalsBody = await fetchJson(
    `${baseOf(api)}/api/teams/${encodeURIComponent(effectiveTeam)}/hc/terminals?all=1`,
    { fetchImpl, timeoutMs },
  );
  const match = terminalTargetsOwnedByRun({
    bindings: effectiveBindings,
    terminals: Array.isArray(terminalsBody?.terminals) ? terminalsBody.terminals : [],
    teamId: effectiveTeam,
    targets,
  });
  const deleted = await Promise.all(
    match.owned.map(async (target) => {
      try {
        await fetchJson(
          `${baseOf(api)}/api/teams/${encodeURIComponent(effectiveTeam)}/hc/terminals/${encodeURIComponent(target)}`,
          { method: 'DELETE', fetchImpl, timeoutMs },
        );
        return { target, ok: true };
      } catch (err) {
        return { target, ok: false, error: firstLine(err) };
      }
    }),
  );
  let afterTerminals = [];
  let confirmationFailed = false;
  if (match.owned.length > 0) {
    try {
      const after = await fetchJson(
        `${baseOf(api)}/api/teams/${encodeURIComponent(effectiveTeam)}/hc/terminals?all=1`,
        { fetchImpl, timeoutMs },
      );
      afterTerminals = Array.isArray(after?.terminals) ? after.terminals : [];
    } catch {
      confirmationFailed = true;
    }
  }
  const afterByAddress = new Map(afterTerminals.map((terminal) => [terminal.address, terminal]));
  const stillLive = confirmationFailed
    ? []
    : match.owned.filter((target) => afterByAddress.get(target)?.state === 'live');
  const unconfirmed = confirmationFailed ? match.owned : [];
  const confirmedClosed = confirmationFailed
    ? []
    : match.owned.filter((target) => afterByAddress.get(target)?.state !== 'live');
  const failures = deleted.filter((entry) => !entry.ok);
  return {
    teamId: effectiveTeam,
    considered: targets === undefined ? effectiveBindings.length : targets.length,
    owned: match.owned,
    reaped: confirmedClosed.length,
    stillLive,
    unconfirmed,
    skipped: match.skipped,
    missing: match.missing,
    notLive: match.notLive,
    failures,
  };
}

export async function reapRecordedStackHcTerminals({
  record,
  runDir,
  bindings,
  targets,
  fetchImpl = fetch,
  timeoutMs = 8000,
}) {
  if (!Number.isInteger(record?.serverPort) || record.serverPort <= 0) {
    throw new Error('verify stack record has no usable serverPort; refusing hc terminal reap');
  }
  if (typeof record?.stackId !== 'string' || record.stackId === '') {
    throw new Error('verify stack record has no stackId; refusing hc terminal reap');
  }
  const effectiveTeam = requireRecordedTeamId(record?.teamId);
  assertLiveStack(record, runDir);
  return reapHcTerminals({
    api: `http://127.0.0.1:${record.serverPort}`,
    teamId: effectiveTeam,
    bindings,
    targets,
    fetchImpl,
    timeoutMs,
  });
}
