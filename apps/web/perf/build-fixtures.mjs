#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'fixtures');
const GAP_CAP_MS = 1500;
const BASE_EPOCH = 1_800_000_000_000;

const raw = process.argv[2];
if (raw === undefined) {
  console.error('usage: node build-fixtures.mjs <raw-dir> (holds cairn-all.json, a prod records pull)');
  process.exit(2);
}
const records = JSON.parse(readFileSync(resolve(raw, 'cairn-all.json'), 'utf8'));

const hashOf = (text) => createHash('sha256').update(text).digest();
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = LOWER.toUpperCase();
const mapChar = (ch) => {
  const code = ch.codePointAt(0);
  const h = hashOf(`c:${ch}`)[0];
  if (/[a-z]/.test(ch)) return LOWER[(code - 97 + 1 + (h % 24)) % 26];
  if (/[A-Z]/.test(ch)) return UPPER[(code - 65 + 1 + (h % 24)) % 26];
  if (/[0-9]/.test(ch)) return String((code - 48 + 1 + (h % 8)) % 10);
  if (code >= 0x4e00 && code <= 0x9fff) return String.fromCodePoint(0x4e00 + ((code * 31 + h * 17) % 2400));
  if (code > 0x7f && /\p{L}/u.test(ch)) return String.fromCodePoint(0x4e00 + ((code * 7 + h) % 2400));
  return ch;
};

const todoIds = new Map();
const todoTitles = new Map();
const todoIdOf = (id) => {
  if (!todoIds.has(id)) todoIds.set(id, `todo-${String(todoIds.size + 1).padStart(3, '0')}`);
  return todoIds.get(id);
};

const ID_SHAPED = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{21}(?![A-Za-z0-9_-])/g;
const scramble = (text) => {
  const lines = String(text).split('\n');
  return lines
    .map((line) => {
      if (/^\s*```/.test(line)) return line.replace(/^(\s*```)(.*)$/, (_, fence, info) => `${fence}${/^[a-z]{1,12}$/.test(info) ? info : ''}`);
      return [...line].map(mapChar).join('');
    })
    .join('\n')
    .replace(ID_SHAPED, 'synthetic_id_value_x');
};

const scrambleChips = (text) => {
  const chips = [];
  const parts = String(text).split(/(\[[^\]]*\]\(todo:[^)]+\))/);
  const out = parts
    .map((part) => {
      const chip = /^\[([^\]]*)\]\(todo:([^)]+)\)$/.exec(part);
      if (chip === null) return scramble(part);
      const id = todoIdOf(chip[2]);
      const title = scramble(chip[1]);
      todoTitles.set(id, title);
      chips.push(id);
      return `[${title}](todo:${id})`;
    })
    .join('');
  return out;
};

const scrambleJson = (value) => {
  if (typeof value === 'string') return scramble(value).slice(0, 400);
  if (Array.isArray(value)) return value.slice(0, 6).map(scrambleJson);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, scrambleJson(v)]));
  return value;
};

const cleanPrompt = (input) =>
  String(input)
    .replace(/^【[^】]*】\s*/gm, '')
    .replace(/^!\[[^\]]*\]\(attachment:[^)]*\)\s*$/gm, '')
    .trim();

function turnsOf(all) {
  const turns = [];
  let cur = null;
  for (const record of all) {
    if (record.kind === 'user' && record.payload.control === 'prompt') {
      if (cur !== null) turns.push(cur);
      cur = [];
    }
    if (cur === null) continue;
    cur.push(record);
    if (record.kind !== 'raw' && record.payload.event === 'turn_ended') {
      turns.push(cur);
      cur = null;
    }
  }
  if (cur !== null) turns.push(cur);
  return turns;
}

let rowSeq = 0;
const nextId = (prefix) => `${prefix}-${String(++rowSeq).padStart(5, '0')}`;

function convertTurn(turn, { turnNo, startAt = 0 }) {
  const events = [];
  const stepId = `step-${turnNo}`;
  let text = '';
  let thinkingOpen = false;
  let firstText = true;
  const openCalls = new Map();
  let clock = 0;
  let lastAt = turn[0].at;
  let started = false;
  const at = (record) => {
    const dt = Math.max(0, record.at - lastAt);
    lastAt = record.at;
    clock += Math.min(dt, GAP_CAP_MS);
    return clock;
  };
  const emit = (t, ev) => events.push({ t, ev });
  const flushText = (t) => {
    if (text.trim() === '') {
      text = '';
      return;
    }
    emit(t, {
      type: 'message',
      message: { id: nextId('a'), role: 'assistant', content: scrambleChips(text), createdAt: BASE_EPOCH + startAt + t },
    });
    text = '';
    firstText = true;
  };
  for (const record of turn) {
    const p = record.payload;
    const t = at(record);
    const wall = BASE_EPOCH + startAt + t;
    if (record.kind === 'user' && (p.control === 'prompt' || p.control === 'steer')) {
      if (/^\s*\[(worker_completion|wake:)/.test(cleanPrompt(p.input))) continue;
      flushText(t);
      emit(t, {
        type: 'message',
        message: { id: nextId('u'), role: 'user', content: scramble(cleanPrompt(p.input)), createdAt: wall },
      });
      continue;
    }
    if (record.kind === 'lifecycle' && p.event === 'control_accepted' && !started) {
      started = true;
      emit(t, { type: 'step', step: { id: stepId, status: 'claimed' } });
      emit(t, { type: 'activity', activity: { stepId, phase: 'starting', at: wall } });
      continue;
    }
    if (record.kind === 'thinking') {
      const chunk = p.content?.text ?? '';
      if (chunk === '') continue;
      if (!thinkingOpen) {
        thinkingOpen = true;
        emit(t, { type: 'activity', activity: { stepId, phase: 'thinking', at: wall } });
      }
      emit(t, { type: 'thinking_delta', text: scramble(chunk) });
      continue;
    }
    if (record.kind === 'assistant') {
      const chunk = p.text ?? '';
      if (chunk === '') continue;
      if (firstText) {
        firstText = false;
        thinkingOpen = false;
        emit(t, { type: 'activity', activity: { stepId, phase: 'responding', at: wall } });
      }
      text += chunk;
      const shown = scrambleChips(chunk);
      emit(t, { type: 'text_delta', text: shown });
      continue;
    }
    if (record.kind === 'tool' && p.stage === 'started') {
      flushText(t);
      openCalls.set(p.callId, { id: p.callId, name: p.tool, input: p.input, startedAt: wall });
      emit(t, { type: 'activity', activity: { stepId, phase: 'tool', tool: p.tool, at: wall } });
      continue;
    }
    if (record.kind === 'tool' && p.stage === 'ended') {
      const call = openCalls.get(p.callId);
      if (call === undefined) continue;
      openCalls.delete(p.callId);
      let args = {};
      try {
        args = scrambleJson(JSON.parse(call.input));
      } catch {
        args = { input: scramble(String(call.input ?? '')).slice(0, 200) };
      }
      const result = Array.isArray(p.content) ? p.content.map((c) => c.text ?? '').join('\n') : '';
      emit(t, {
        type: 'message',
        message: {
          id: nextId('t'),
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: {
              id: `c-${call.id.slice(-8)}`,
              name: call.name,
              arguments: args,
              result: { ok: true, text: scramble(result).slice(0, 300) },
              startedAt: call.startedAt,
              endedAt: wall,
            },
          },
          createdAt: wall,
        },
      });
      emit(t, { type: 'activity', activity: { stepId, phase: 'thinking', at: wall } });
      continue;
    }
    if (record.kind !== 'raw' && p.event === 'turn_ended') {
      flushText(t);
      emit(t, { type: 'step', step: { id: stepId, status: p.outcome === 'completed' ? 'done' : 'failed' } });
    }
  }
  return { events, durationMs: clock };
}

const turns = turnsOf(records);

function historyRows(upTo, count) {
  const rows = [];
  for (const turn of turns.slice(Math.max(0, upTo - count), upTo)) {
    const { events } = convertTurn(turn, { turnNo: rows.length, startAt: rows.length * 60_000 });
    for (const { ev } of events) if (ev.type === 'message') rows.push(ev.message);
  }
  return rows;
}

const SCENARIOS = [
  { id: 'tools-heavy', turn: 23, note: '44 tool calls, 5K chars of thinking, one 509-char reply' },
  { id: 'steer-midturn', turn: 11, note: 'user message inserted mid-turn, 12 tool calls, task chip' },
  { id: 'steer-chips', turn: 36, note: 'user message inserted mid-turn, 3 task chips, 4 tool calls' },
  { id: 'task-chips', turn: 38, note: '5 task chips in one reply, 6 tool calls' },
  { id: 'long-reply', turn: 40, note: 'longest real reply in the pull (566 chars with list and chip)' },
  { id: 'think-reply', turn: 4, note: 'long thinking stream then a reply with a chip' },
];

mkdirSync(OUT, { recursive: true });
const summary = [];
for (const spec of SCENARIOS) {
  rowSeq = 0;
  todoIds.clear();
  todoTitles.clear();
  const history = historyRows(spec.turn, 3);
  const { events, durationMs } = convertTurn(turns[spec.turn], { turnNo: spec.turn, startAt: 10 * 60_000 });
  const fixture = {
    id: spec.id,
    note: spec.note,
    source: 'prod Coordinator records, text letter-scrambled, ids renumbered, idle gaps capped at 1.5 s',
    records: turns[spec.turn].length,
    durationMs,
    history,
    timeline: events,
    todos: [...todoTitles].map(([id, title], i) => ({ id, title, seqNum: 100 + i })),
  };
  writeFileSync(join(OUT, `${spec.id}.json`), `${JSON.stringify(fixture)}\n`);
  summary.push(`${spec.id}: ${events.length} events, ${(durationMs / 1000).toFixed(1)}s, ${history.length} history rows`);
}

const LEAKS = /\/home\/|\/Users\/|sk-[A-Za-z0-9]{10}|ghp_|Bearer |[\w.]+@[\w-]+\.[a-z]{2,}|[0-9a-f]{32}/;
for (const name of readdirSync(OUT)) {
  const hit = LEAKS.exec(readFileSync(join(OUT, name), 'utf8'));
  if (hit !== null) throw new Error(`${name} contains ${hit[0]}`);
}
