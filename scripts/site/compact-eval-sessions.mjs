#!/usr/bin/env node
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const argVal = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const srcDir = resolve(argVal('--src', 'site/public/eval-sessions'));
const destDir = resolve(argVal('--dest', 'site/public/eval-sessions'));
const maxBytes = Number(argVal('--max-bytes', String(440 * 1024)));

const ID_SHAPE =
  /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-7][0-9A-HJKMNP-TV-Z]{25}|[A-Za-z0-9_-]{21})$/i;
const CODE_SYMBOL_SHAPE = /^(?:[A-Z][a-z]{2,}){2,}$|^[a-z]{2,}(?:[A-Z][a-z]{2,})+$/;

const SENSITIVE_TEXT_RULES = [
  [/\/(?:home|Users)\/[A-Za-z0-9._-]+/g, '/workspace'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'owner@example.test'],
  [/\b(?:100|10|192|172|127)(?:\.\d{1,3}){3}\b/g, '192.0.2.10'],
  [/\b[A-Za-z0-9._-]+\.local\b/gi, 'eval-host'],
  [/\b[A-Za-z0-9-]+\.ts\.net\b/gi, 'eval-host'],
  [/[Ii]an[’']?s?\s+Mac\s+mini/gi, 'eval-runner-b'],
  [/\bxmon\b/gi, 'owner'],
  [/\bacct_[A-Za-z0-9]+\b/gi, 'acct-eval'],
  [/\btw-dev(?:-[a-z0-9]+)?\b/gi, 'eval-runner-a'],
  [/\bmacmini(?:-[a-z0-9]+)?\b/gi, 'eval-runner-b'],
  [/\bmacbook(?:\s+air)?\b/gi, 'eval-laptop'],
  [/\b(\d+(?:\.\d+)?)\s*%\s*(额度|quota|weekly|5-hour)/gi, '[redacted] $2'],
  [/(额度|quota|weekly|5-hour)([^\n;.!?%]{0,20})\b\d+(?:\.\d+)?\s*%/gi, '$1$2[redacted]'],
  [/\b(usage|limit|remaining)(\s*[:=]\s*)\d+(?:\.\d+)?\s*%/gi, '$1$2[redacted]'],
  [/\bresets?\s+at\s+\d{4}-\d{2}-\d{2}[^\s,;)]*/gi, 'resets at [redacted]'],
  [
    /\bresets?\s+in\s+\d+(?:\.\d+)?\s*(?:s|sec|seconds|m|min|minutes|h|hours|hrs|days)\b/gi,
    'resets in [redacted]',
  ],
  [/\bx-ratelimit-(?:remaining|limit|reset)\s*[:=]\s*\d+/gi, 'x-ratelimit=[redacted]'],
  [
    /\brate[- ]limit\s+(?:status\s*[:=]\s*\w+|(?:remaining|reset|used)\s*[:=]\s*\d+|exceeded|exhausted|reached)/gi,
    'rate-limit [redacted]',
  ],
  [/\b429\b/g, '[status]'],
  [/\b(?:PRRT|PRR|PRRC|IC|PR|I|D|DC)_kwDO[A-Za-z0-9_-]+\b/g, 'eval-node-id'],
  [
    /((?:team|project|machine|thread|build|trace|session)(?:[_ -]?id)?["'`\s]*[:=]["'`\s]*)([A-Za-z0-9_-]{21})\b/gi,
    '$1eval-ref',
  ],
];

function sanitizeString(value, idMap, counter) {
  let out = value;
  for (const [re, rep] of SENSITIVE_TEXT_RULES) {
    out = out.replace(re, rep);
  }
  // Replace bare UUIDs / ULIDs embedded in strings consistently
  out = out.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, (match) => {
    const key = match.toLowerCase();
    if (!idMap.has(key)) idMap.set(key, `eval-id-${++counter.n}`);
    return idMap.get(key);
  });
  return out;
}

function maybeMapId(val, keyName, idMap, counter) {
  if (typeof val !== 'string') return val;
  if (
    /(?:team|project|machine|thread|build|trace|session)(?:[_-]?id)?$/i.test(keyName) ||
    /(?:^|[_-])id$/i.test(keyName) ||
    /Id$/.test(keyName)
  ) {
    if (ID_SHAPE.test(val) && !CODE_SYMBOL_SHAPE.test(val)) {
      if (!idMap.has(val)) idMap.set(val, `ev-${++counter.n}`);
      return idMap.get(val);
    }
  }
  return val;
}

function sanitizeValue(node, keyName, idMap, counter, maxStrLen) {
  if (typeof node === 'string') {
    let s = maybeMapId(node, keyName, idMap, counter);
    s = sanitizeString(s, idMap, counter);
    if (maxStrLen > 0 && s.length > maxStrLen && !s.startsWith('/eval-sessions/attachments/')) {
      const head = Math.floor(maxStrLen * 0.65);
      const tail = Math.floor(maxStrLen * 0.25);
      s = `${s.slice(0, head)}\n...[truncated ${s.length - head - tail} chars]...\n${s.slice(-tail)}`;
    }
    return s;
  }
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeValue(item, keyName, idMap, counter, maxStrLen));
  }
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'raw' && maxStrLen > 0 && maxStrLen < 800) continue;
      if (k === 'set_secret' && typeof v === 'string') {
        out[k] = 'x';
        continue;
      }
      out[k] = sanitizeValue(v, k, idMap, counter, maxStrLen);
    }
    return out;
  }
  return node;
}

function trimStreams(snapshot, maxRecordsPerStream) {
  const copy = structuredClone(snapshot);
  if (Array.isArray(copy.coordinatorSessions)) {
    copy.coordinatorSessions = copy.coordinatorSessions.map((stream) =>
      Array.isArray(stream) ? trimRecordArray(stream, maxRecordsPerStream) : stream,
    );
  }
  if (copy.taskThreads && typeof copy.taskThreads === 'object') {
    for (const entry of Object.values(copy.taskThreads)) {
      if (entry && Array.isArray(entry.records)) {
        entry.records = trimRecordArray(entry.records, maxRecordsPerStream);
      }
    }
  }
  return copy;
}

function trimRecordArray(records, maxLen) {
  if (records.length <= maxLen) return records;
  const keepHead = Math.floor(maxLen * 0.35);
  const keepTail = maxLen - keepHead;
  // Prioritize non-raw / non-usage / non-thinking delta noise first
  const structural = records.filter((r) => {
    const kind = r?.kind;
    if (kind === 'raw' || kind === 'usage') return false;
    if (kind === 'assistant' && r?.payload?.delta && !r?.payload?.text) return false;
    return true;
  });
  const base = structural.length <= maxLen ? structural : structural;
  if (base.length <= maxLen) return base;
  return [...base.slice(0, keepHead), ...base.slice(-keepTail)];
}

function compactOne(rawSnapshot, caseId) {
  const idMap = new Map();
  const counter = { n: 0 };

  // Preserve attachmentId strings matching filenames in /eval-sessions/attachments/<caseId>/
  const preservedAttachmentIds = new Map();
  if (Array.isArray(rawSnapshot.attachments)) {
    for (const att of rawSnapshot.attachments) {
      if (att?.attachmentId && att?.url) {
        const idx = `att-${caseId.toLowerCase()}-${preservedAttachmentIds.size + 1}`;
        preservedAttachmentIds.set(att.attachmentId, idx);
      }
    }
  }

  const attempts = [
    { maxStrLen: 2400, maxRecs: 260 },
    { maxStrLen: 1200, maxRecs: 160 },
    { maxStrLen: 600, maxRecs: 100 },
    { maxStrLen: 360, maxRecs: 60 },
    { maxStrLen: 220, maxRecs: 36 },
  ];

  let chosen = null;
  let chosenBytes = 0;
  for (const { maxStrLen, maxRecs } of attempts) {
    const trimmed = trimStreams(rawSnapshot, maxRecs);
    const cleaned = sanitizeValue(trimmed, '', idMap, counter, maxStrLen);
    if (Array.isArray(rawSnapshot.attachments) && Array.isArray(cleaned.attachments)) {
      cleaned.attachments = rawSnapshot.attachments.map((att) => ({
        attachmentId: String(att.attachmentId),
        fileName: sanitizeString(String(att.fileName ?? ''), idMap, counter),
        mimeType: String(att.mimeType ?? 'image/png'),
        url: String(att.url ?? ''),
      }));
    }
    const serialized = JSON.stringify(cleaned);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    chosen = serialized;
    chosenBytes = bytes;
    if (bytes <= maxBytes) {
      return { serialized, bytes, maxStrLen, maxRecs };
    }
  }
  return {
    serialized: chosen,
    bytes: chosenBytes,
    maxStrLen: 220,
    maxRecs: 36,
    overLimit: chosenBytes > maxBytes,
  };
}

mkdirSync(destDir, { recursive: true });
const files = readdirSync(srcDir)
  .filter((f) => /^G\d{2}\.json$/.test(f))
  .sort();

const referencedAttachments = new Set();
const summaryCases = [];
let overAny = false;

for (const file of files) {
  const caseId = file.replace(/\.json$/, '');
  const raw = JSON.parse(readFileSync(join(srcDir, file), 'utf8'));
  const result = compactOne(raw, caseId);
  writeFileSync(join(destDir, file), result.serialized);
  const parsed = JSON.parse(result.serialized);
  if (Array.isArray(parsed.attachments)) {
    for (const att of parsed.attachments) {
      if (typeof att?.url === 'string' && att.url.startsWith('/eval-sessions/attachments/')) {
        referencedAttachments.add(att.url.slice('/eval-sessions/attachments/'.length));
      }
    }
  }
  const workers =
    parsed.taskThreads && typeof parsed.taskThreads === 'object'
      ? Object.keys(parsed.taskThreads).length
      : 0;
  summaryCases.push({
    caseId: parsed.caseId ?? caseId,
    id: parsed.caseId ?? caseId,
    title: parsed.title ?? caseId,
    status: parsed.status ?? 'unknown',
    model: parsed.model ?? 'codebuddy/hy4.1-flash',
    durationMs: parsed.durationMs ?? 0,
    messageCount: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
    workerThreadCount: workers,
    attachmentCount: Array.isArray(parsed.attachments) ? parsed.attachments.length : 0,
    toolCalls: Array.isArray(parsed.toolCalls) ? parsed.toolCalls : [],
    checks: parsed.checks && typeof parsed.checks === 'object' ? parsed.checks : {},
    gaps: Array.isArray(parsed.gaps) ? parsed.gaps : [],
  });
  console.log(
    `[compact-eval-sessions] ${file}: ${(result.bytes / 1024).toFixed(1)} KB (maxStr=${result.maxStrLen}, maxRecs=${result.maxRecs})${result.overLimit ? ' OVER LIMIT!' : ''}`,
  );
  if (result.overLimit) overAny = true;
}

// Copy only referenced attachments
for (const rel of referencedAttachments) {
  const srcAtt = join(srcDir, 'attachments', rel);
  if (!existsSync(srcAtt)) {
    console.warn(`[compact-eval-sessions] missing referenced attachment: ${srcAtt}`);
    continue;
  }
  const dstAtt = join(destDir, 'attachments', rel);
  mkdirSync(join(dstAtt, '..'), { recursive: true });
  copyFileSync(srcAtt, dstAtt);
  console.log(
    `[compact-eval-sessions] copied attachment ${rel} (${(statSync(dstAtt).size / 1024).toFixed(1)} KB)`,
  );
}

// Build clean index.json matching existing site schema
const srcIndexPath = join(srcDir, 'index.json');
const srcIndex = existsSync(srcIndexPath) ? JSON.parse(readFileSync(srcIndexPath, 'utf8')) : {};
const passed = summaryCases.filter((c) => /^pass$/i.test(String(c.status))).length;
const outIndex = {
  updatedAt: srcIndex.updatedAt ?? new Date().toISOString(),
  sha: srcIndex.sha ?? 'archive',
  model: srcIndex.model ?? 'codebuddy/hy4.1-flash',
  passCount: passed,
  passed,
  total: summaryCases.length,
  cases: summaryCases,
};
writeFileSync(join(destDir, 'index.json'), JSON.stringify(outIndex, null, 2));
console.log(`[compact-eval-sessions] index.json: ${passed}/${summaryCases.length} pass`);
if (overAny) process.exit(1);
