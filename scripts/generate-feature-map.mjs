#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_FEATURE_MAP_REL_PATH = '.claude/skills/verify-cairn/feature-map.json';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.turbo',
  '.next',
  '.cache',
]);

const CLI_NON_TOOL_NAMES = new Set([
  'help',
  'version',
  'start',
  'stop',
  'restart',
  'daemon',
  'serve',
  'default',
  'unknown',
  'error',
  'ok',
]);

const FEATURE_RULES = [
  {
    id: 'threads',
    name: 'Threads',
    category: 'core',
    webPatterns: [/^\/app$/, /^\/app\/project\/:id\/tasks$/i, /^\/threads?(?:\/|$)/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:threads?|tasks?|todos?)(?:\/|$)/i],
    surfacePatterns: [/thread/i, /task-/i],
    toolPatterns: [/(?:^|_)(?:thread|task|todo)s?(?:_|$)/i],
    fakeDeps: ['fake-model-server'],
  },
  {
    id: 'coordinator-chat',
    name: 'Coordinator Chat',
    category: 'core',
    webPatterns: [/^\/oar\/coordinator/i, /^\/app\/chief(?:\/|$)/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:chief|coordinator|chat|messages?)(?:\/|$)/i],
    surfacePatterns: [/chief/i, /coordinator/i, /chat/i, /message/i],
    toolPatterns: [/^(?:send_message|reply|post_message|coordinator_|report_)/i],
    fakeDeps: ['fake-model-server'],
  },
  {
    id: 'harness-dispatch',
    name: 'Harness Dispatch & Helpers',
    category: 'runtime',
    webPatterns: [/^\/oar\/sessions/i, /^\/app\/(?:dispatch|harness|agents?|runs?)(?:\/|$)/i],
    apiPatterns: [
      /^\/api\/(?:teams\/[^/]+\/)?(?:dispatch|harness|agents?|agent-profiles?|runs?|sessions?|runtimes?|oar|helpers?)(?:\/|$)/i,
    ],
    surfacePatterns: [/dispatch/i, /harness/i, /agent/i, /crew/i, /worker/i, /runtime/i, /helper/i],
    toolPatterns: [
      /(?:dispatch|spawn|delegate|cancel_run|stop_run|harness|helper|crew|agent|runtime|steer|ship|merge|followup)/i,
    ],
    runtimeOwner: true,
    fakeDeps: ['fake-model-server'],
  },
  {
    id: 'providers',
    name: 'Providers & Accounts',
    category: 'settings',
    webPatterns: [/providers/i],
    apiPatterns: [
      /^\/api\/(?:teams\/[^/]+\/)?(?:providers?|models?|accounts?|oauth|auth\/device)(?:\/|$)/i,
    ],
    surfacePatterns: [/provider/i, /model/i, /oauth/i],
    toolPatterns: [/provider|model|account/i],
    fakeDeps: ['fake-model-server', 'fake-oauth-server'],
  },
  {
    id: 'run-log',
    name: 'Run Log & Traces',
    category: 'observability',
    webPatterns: [/run/i, /log/i],
    apiPatterns: [
      /^\/api\/(?:teams\/[^/]+\/)?(?:run-log|logs?|events?|traces?|activity|stream)(?:\/|$)/i,
    ],
    surfacePatterns: [/run-log/i, /trace/i, /activity/i, /timeline/i],
    toolPatterns: [/(?:run_log|read_log|get_log|logs?|trace|inspect_run)/i],
    fakeDeps: ['fake-model-server'],
  },
  {
    id: 'message-workspace-files',
    name: 'Message Workspace Files & Diff',
    category: 'workspace',
    webPatterns: [/files?|workspace|artifacts?|diff/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:files?|workspace|artifacts?|fs|diff)(?:\/|$)/i],
    surfacePatterns: [/file/i, /workspace/i, /artifact/i, /diff/i, /preview/i, /deliverable/i],
    toolPatterns: [
      /(?:read_file|write_file|edit_file|list_files|search_files|workspace|artifact|glob|grep|patch_file)/i,
    ],
    fakeDeps: [],
  },
  {
    id: 'conversation-model',
    name: 'Conversation Model',
    category: 'core',
    webPatterns: [/conversations?|turns?/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:conversations?|turns?|streams?)(?:\/|$)/i],
    surfacePatterns: [/conversation/i, /history/i],
    toolPatterns: [/(?:conversation|summar)/i],
    fakeDeps: ['fake-model-server'],
  },
  {
    id: 'attachments',
    name: 'Attachments & Media',
    category: 'workspace',
    webPatterns: [/attachments?|uploads?|media/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:attachments?|uploads?|media|blobs?)(?:\/|$)/i],
    surfacePatterns: [/attachment/i, /upload/i, /media/i, /lightbox/i],
    toolPatterns: [/(?:attachment|upload|media)/i],
    fakeDeps: [],
  },
  {
    id: 'projects',
    name: 'Projects & Worktrees',
    category: 'workspace',
    webPatterns: [/^\/app\/project/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:projects?|repos?|worktrees?)(?:\/|$)/i],
    surfacePatterns: [/project/i, /repo/i, /worktree/i, /branch/i],
    toolPatterns: [/(?:project|repo|worktree)/i],
    fakeDeps: ['github-emulator'],
  },
  {
    id: 'secrets',
    name: 'Secrets & API Keys',
    category: 'settings',
    webPatterns: [/secrets?|keys?/i],
    apiPatterns: [
      /^\/api\/(?:teams\/[^/]+\/)?(?:secrets?|credentials?|env|keys?|api-keys?)(?:\/|$)/i,
    ],
    surfacePatterns: [/secret/i, /credential/i, /vault/i, /api-key/i],
    toolPatterns: [/secret/i],
    fakeDeps: [],
  },
  {
    id: 'machines',
    name: 'Machines & Runners',
    category: 'infrastructure',
    webPatterns: [/machines?/i],
    apiPatterns: [
      /^\/api\/(?:teams\/[^/]+\/)?(?:machines?|nodes?|daemons?|hosts?|peers?)(?:\/|$)/i,
    ],
    surfacePatterns: [/machine/i, /daemon/i, /runner/i, /host/i],
    toolPatterns: [/(?:machine|daemon|node)/i],
    fakeDeps: [],
  },
  {
    id: 'local-scripts-api',
    name: 'Local Scripts API',
    category: 'tools',
    webPatterns: [/scripts?|commands?/i],
    apiPatterns: [
      /^\/api\/(?:teams\/[^/]+\/)?(?:local|local-scripts?|scripts?|exec|commands?|shell)(?:\/|$)/i,
    ],
    surfacePatterns: [/script/i, /shell/i, /terminal/i],
    toolPatterns: [/(?:script|exec|shell|bash|run_command|command)/i],
    fakeDeps: [],
  },
  {
    id: 'agent-computer',
    name: 'Agent Computer & Desktop Takeover',
    category: 'infrastructure',
    webPatterns: [/computer|desktop/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:computer|desktop|cua|screen)(?:\/|$)/i],
    surfacePatterns: [/computer/i, /desktop/i, /screen/i],
    toolPatterns: [/computer|desktop|cua|screen/i],
    fakeDeps: [],
  },
  {
    id: 'memory',
    name: 'Memory',
    category: 'core',
    webPatterns: [/memory/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?memory(?:\/|$)/i],
    surfacePatterns: [/memory/i],
    toolPatterns: [/memory/i],
    fakeDeps: [],
  },
  {
    id: 'schedules',
    name: 'Schedules & Automations',
    category: 'tools',
    webPatterns: [/schedules?|automation/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:schedules?|automations?)(?:\/|$)/i],
    surfacePatterns: [/schedule/i, /automation/i],
    toolPatterns: [/schedule|automation/i],
    fakeDeps: [],
  },
  {
    id: 'skills',
    name: 'Skills',
    category: 'settings',
    webPatterns: [/skills?/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?skills?(?:\/|$)/i],
    surfacePatterns: [/skill/i],
    toolPatterns: [/skill/i],
    fakeDeps: [],
  },
  {
    id: 'mcp-servers',
    name: 'MCP Servers',
    category: 'tools',
    webPatterns: [/mcp/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?mcp(?:-servers?)?(?:\/|$)/i],
    surfacePatterns: [/mcp/i],
    toolPatterns: [/mcp/i],
    fakeDeps: [],
  },
  {
    id: 'im-connections',
    name: 'IM Connections',
    category: 'channels',
    webPatterns: [/im|wechat|channels?/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:im|wechat|channels?|webhook)(?:\/|$)/i],
    surfacePatterns: [/wechat/i, /channel/i],
    toolPatterns: [/im_|wechat/i],
    fakeDeps: ['fake-im-server'],
  },
  {
    id: 'mail-connector',
    name: 'Mail Connector',
    category: 'channels',
    webPatterns: [/mail/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?mail(?:\/|$)/i],
    surfacePatterns: [/mail/i],
    toolPatterns: [/mail/i],
    fakeDeps: ['fake-mailbox'],
  },
  {
    id: 'github',
    name: 'GitHub & Git Hosting',
    category: 'workspace',
    webPatterns: [/github/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:github|git)(?:\/|$)/i],
    surfacePatterns: [/github/i],
    toolPatterns: [/github|git|pr_/i],
    fakeDeps: ['github-emulator'],
  },
  {
    id: 'questions',
    name: 'Questions & Approvals (Needs You)',
    category: 'core',
    webPatterns: [/questions?|approvals?/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:questions?|approvals?|needs-you)(?:\/|$)/i],
    surfacePatterns: [/question/i, /approval/i, /needs-you/i],
    toolPatterns: [/ask_user|request_approval/i],
    fakeDeps: [],
  },
  {
    id: 'remote-access',
    name: 'Remote Access & Tailscale',
    category: 'infrastructure',
    webPatterns: [/remote|pair|authorize/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?(?:remote|tailscale|pair|enroll)(?:\/|$)/i],
    surfacePatterns: [/remote/i, /tailscale/i, /pair/i, /enroll/i],
    toolPatterns: [],
    fakeDeps: [],
  },
  {
    id: 'account-and-team',
    name: 'Account & Team Settings',
    category: 'settings',
    webPatterns: [/account|team|settings|usage/i],
    apiPatterns: [
      /^\/api\/(?:teams?|user|users?|auth|session|settings|preferences|notifications?|push|feedback|release|instance)(?:\/|$)/i,
    ],
    surfacePatterns: [
      /^apps\/web\/src\/settings\//i,
      /account/i,
      /team/i,
      /settings/i,
      /feedback/i,
    ],
    toolPatterns: [],
    fakeDeps: ['fake-oauth-server'],
  },
  {
    id: 'app-shell',
    name: 'App Shell & Tray',
    category: 'ui',
    webPatterns: [/^\/tray/i, /^\*$/],
    apiPatterns: [
      /^\/(?:api\/)?(?:health|healthz|ready|status|version|diagnostics|metrics|ping|tray)(?:\/|$)/i,
    ],
    surfacePatterns: [/tray/i, /banner/i, /sidebar/i, /shell/i],
    toolPatterns: [],
    fakeDeps: [],
  },
  {
    id: 'routing',
    name: 'Model Routing',
    category: 'settings',
    webPatterns: [/routing/i],
    apiPatterns: [/^\/api\/(?:teams\/[^/]+\/)?routing(?:\/|$)/i],
    surfacePatterns: [/routing/i],
    toolPatterns: [],
    fakeDeps: ['fake-model-server'],
  },
];

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function uniqueSorted(values) {
  return [...new Set(values.filter((v) => typeof v === 'string' && v.length > 0))].sort((a, b) =>
    a.localeCompare(b),
  );
}

function normalizeRoutePath(rawPath) {
  if (!rawPath) return '';
  let normalized = rawPath.trim();
  if (normalized !== '*' && !normalized.startsWith('/')) normalized = `/${normalized}`;
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized;
}

function readTextIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readJsonIfExists(filePath) {
  const raw = readTextIfExists(filePath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function walkFiles(baseDir, cwd, predicate) {
  if (!fs.existsSync(baseDir)) return [];
  const results = [];
  const stack = [baseDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) stack.push(path.join(current, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const absPath = path.join(current, entry.name);
      const relPath = toPosix(path.relative(cwd, absPath));
      if (!predicate || predicate(relPath)) results.push(relPath);
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

function stripComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractBalancedBlock(source, openIndex, openChar, closeChar) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  return source.slice(openIndex);
}

function extractConstBlock(source, symbolName) {
  const declRe = new RegExp(`\\b(?:const|let|var)\\s+${symbolName}\\b[^=]*=`, 'g');
  const blocks = [];
  let match = declRe.exec(source);
  while (match !== null) {
    let idx = match.index + match[0].length;
    while (idx < source.length && /\s/.test(source[idx])) idx += 1;
    const parenIdx = source.indexOf('(', idx);
    const bracketIdx = source.indexOf('[', idx);
    const braceIdx = source.indexOf('{', idx);
    if (source[idx] === '[') {
      blocks.push(extractBalancedBlock(source, idx, '[', ']'));
    } else if (source[idx] === '{') {
      blocks.push(extractBalancedBlock(source, idx, '{', '}'));
    } else if (parenIdx !== -1 && parenIdx - idx < 40) {
      blocks.push(extractBalancedBlock(source, parenIdx, '(', ')'));
    } else if (bracketIdx !== -1 && bracketIdx - idx < 40) {
      blocks.push(extractBalancedBlock(source, bracketIdx, '[', ']'));
    } else if (braceIdx !== -1 && braceIdx - idx < 40) {
      blocks.push(extractBalancedBlock(source, braceIdx, '{', '}'));
    }
    match = declRe.exec(source);
  }
  return blocks;
}

function extractStringLiterals(block) {
  const values = [];
  const re = /(['"`])([^'"`${}\r\n]+)\1/g;
  let match = re.exec(block);
  while (match !== null) {
    values.push(match[2]);
    match = re.exec(block);
  }
  return values;
}

function extractTestIds(source) {
  const ids = [];
  const re = /data-testid\s*=\s*(?:["']([^"'${}\r\n]+)["']|\{\s*['"`]([^'"`${}\r\n]+)['"`]\s*\})/g;
  let match = re.exec(source);
  while (match !== null) {
    ids.push(match[1] ?? match[2]);
    match = re.exec(source);
  }
  return uniqueSorted(ids);
}

export function scanWebRoutes(cwd) {
  const raw = readTextIfExists(path.join(cwd, 'apps/web/src/App.tsx'));
  if (!raw) return [];
  const source = stripComments(raw);
  const routes = new Set();

  for (const symbol of ['DIALOG_ROUTES', 'PAGE_ROUTES']) {
    for (const block of extractConstBlock(source, symbol)) {
      const propRe = /\bpath\s*:\s*(['"`])(\/[^'"`${}\r\n]*)\1/g;
      let m = propRe.exec(block);
      while (m !== null) {
        routes.add(normalizeRoutePath(m[2]));
        m = propRe.exec(block);
      }
      for (const lit of extractStringLiterals(block)) {
        if (lit.startsWith('/')) routes.add(normalizeRoutePath(lit));
      }
    }
  }
  const trayRe = /(['"`])(\/tray(?:\/[^'"`${}\r\n]*)?)\1/g;
  let m = trayRe.exec(source);
  while (m !== null) {
    routes.add(normalizeRoutePath(m[2]));
    m = trayRe.exec(source);
  }
  return uniqueSorted([...routes]);
}

export function scanUiSurfaces(cwd) {
  const files = walkFiles(path.join(cwd, 'apps/web/src'), cwd, (rel) => {
    if (/\.(?:test|spec|stories)\.tsx?$/i.test(rel)) return false;
    return (
      rel.endsWith('-panel.tsx') ||
      rel.endsWith('-dialog.tsx') ||
      /^apps\/web\/src\/settings\/.+\.tsx$/.test(rel)
    );
  });
  return files.map((rel) => {
    const raw = readTextIfExists(path.join(cwd, rel)) ?? '';
    return {
      file: rel,
      name: path.posix.basename(rel, '.tsx'),
      testIds: extractTestIds(stripComments(raw)),
    };
  });
}

export function scanServerRoutes(cwd) {
  const files = walkFiles(path.join(cwd, 'apps/server/src'), cwd, (rel) => {
    if (/\.(?:test|spec)\.ts$/i.test(rel)) return false;
    return (
      /^apps\/server\/src\/routes[^/]*\.ts$/.test(rel) ||
      /^apps\/server\/src\/routes\/.+\.ts$/.test(rel)
    );
  });
  const routes = [];
  const seen = new Set();
  const re = /\.(get|post|put|patch|delete)\(\s*(['"`])(\/[^'"`${}\r\n]*)\2/g;
  for (const rel of files) {
    const raw = readTextIfExists(path.join(cwd, rel));
    if (!raw) continue;
    const source = stripComments(raw);
    let m = re.exec(source);
    while (m !== null) {
      const method = m[1].toUpperCase();
      const routePath = normalizeRoutePath(m[3]);
      const signature = `${method} ${routePath}`;
      if (!seen.has(signature)) {
        seen.add(signature);
        routes.push({ method, path: routePath, signature, file: rel });
      }
      m = re.exec(source);
    }
  }
  return routes.sort((a, b) => a.signature.localeCompare(b.signature));
}

export function scanCoordinatorTools(cwd) {
  const rel = 'apps/server/src/services/oar-coordinator-mcp.ts';
  const raw = readTextIfExists(path.join(cwd, rel));
  if (!raw) return [];
  const source = stripComments(raw);
  const names = new Set();
  for (const block of extractConstBlock(source, 'COORDINATOR_CORE_TOOL_NAMES')) {
    for (const lit of extractStringLiterals(block)) {
      if (/^[a-z][a-z0-9_.-]{1,80}$/i.test(lit)) names.add(lit);
    }
  }
  const nameRe = /\bname\s*:\s*(['"`])([a-z][a-z0-9_.-]{1,80})\1/gi;
  let m = nameRe.exec(source);
  while (m !== null) {
    if (!CLI_NON_TOOL_NAMES.has(m[2])) names.add(m[2]);
    m = nameRe.exec(source);
  }
  return uniqueSorted([...names]).map((name) => ({ name, source: 'coordinator-mcp', file: rel }));
}

export function scanHostTools(cwd) {
  const candidates = ['apps/daemon/src/cli.ts', 'apps/daemon/src/runtime/oar/helper-crew.ts'];
  const found = new Map();
  for (const rel of candidates) {
    const raw = readTextIfExists(path.join(cwd, rel));
    if (!raw) continue;
    const source = stripComments(raw);
    const nameRe = /\bname\s*:\s*(['"`])([a-z][a-z0-9_.-]{1,80})\1/gi;
    let m = nameRe.exec(source);
    while (m !== null) {
      if (!CLI_NON_TOOL_NAMES.has(m[2]) && !found.has(m[2])) found.set(m[2], rel);
      m = nameRe.exec(source);
    }
  }
  return uniqueSorted([...found.keys()]).map((name) => ({
    name,
    source: 'host-tools',
    file: found.get(name),
  }));
}

export function scanRuntimes(cwd) {
  const found = new Map();
  const streamRel = 'packages/shared/src/records/stream.ts';
  const streamRaw = readTextIfExists(path.join(cwd, streamRel));
  if (streamRaw) {
    const source = stripComments(streamRaw);
    const idx = source.search(/\bharnessRuntimeSchema\b/);
    if (idx !== -1) {
      const slice = source.slice(idx);
      const enumMatch = /z\.enum\(\s*\[/.exec(slice);
      if (enumMatch) {
        const block = extractBalancedBlock(
          slice,
          enumMatch.index + enumMatch[0].length - 1,
          '[',
          ']',
        );
        for (const lit of extractStringLiterals(block)) {
          if (/^[a-z][a-z0-9_-]{1,32}$/i.test(lit)) found.set(lit, streamRel);
        }
      }
    }
  }
  const runtimesRel = 'packages/oar-runtime/src/runtimes.ts';
  const runtimesRaw = readTextIfExists(path.join(cwd, runtimesRel));
  if (runtimesRaw) {
    const source = stripComments(runtimesRaw);
    const idRe = /\b(?:id|runtime)\s*:\s*(['"`])([a-z][a-z0-9_-]{1,32})\1/gi;
    let m = idRe.exec(source);
    while (m !== null) {
      if (!found.has(m[2])) found.set(m[2], runtimesRel);
      m = idRe.exec(source);
    }
  }
  return uniqueSorted([...found.keys()]).map((id) => ({ id, file: found.get(id) }));
}

function classifyByPatterns(value, field, fallbackId) {
  for (const def of FEATURE_RULES) {
    const patterns = def[field] ?? [];
    if (patterns.some((re) => re.test(value))) return def.id;
  }
  return fallbackId;
}

function loadCoverageSources(cwd) {
  const journeys = readJsonIfExists(
    path.join(cwd, '.claude/skills/verify-cairn/packaged-journeys.json'),
  );
  const baseline = readJsonIfExists(
    path.join(cwd, '.claude/skills/verify-cairn/packaged-journey-baseline.json'),
  );
  const vpRegistry = readJsonIfExists(
    path.join(cwd, '.claude/skills/verify-cairn/vp-registry.json'),
  );
  const e2eFiles = walkFiles(path.join(cwd, 'apps/web/e2e'), cwd, (rel) =>
    rel.endsWith('.spec.ts'),
  ).map((rel) => ({ file: rel, content: readTextIfExists(path.join(cwd, rel)) ?? '' }));
  const evalFiles = walkFiles(path.join(cwd, 'eval'), cwd, (rel) =>
    /^eval\/(?:self-use\/.+\.ts|behavior\/cases\.json)$/.test(rel),
  ).map((rel) => ({ file: rel, content: readTextIfExists(path.join(cwd, rel)) ?? '' }));
  const journeyScripts = walkFiles(path.join(cwd, 'scripts/journeys'), cwd, (rel) =>
    rel.endsWith('.mjs'),
  ).map((rel) => ({ file: rel, content: readTextIfExists(path.join(cwd, rel)) ?? '' }));
  const unitTestFiles = [
    ...walkFiles(path.join(cwd, 'apps/server/test'), cwd, (rel) => rel.endsWith('.test.ts')),
    ...walkFiles(
      path.join(cwd, 'apps/web/test'),
      cwd,
      (rel) => rel.endsWith('.test.ts') || rel.endsWith('.test.tsx'),
    ),
    ...walkFiles(path.join(cwd, 'packages/shared/test'), cwd, (rel) => rel.endsWith('.test.ts')),
    ...walkFiles(path.join(cwd, 'scripts/ops'), cwd, (rel) => rel.endsWith('.test.mjs')),
  ].map((rel) => ({ file: rel, content: readTextIfExists(path.join(cwd, rel)) ?? '' }));

  return { journeys, baseline, vpRegistry, e2eFiles, evalFiles, journeyScripts, unitTestFiles };
}

export function extractInventory(cwd) {
  return {
    webRoutes: scanWebRoutes(cwd),
    uiSurfaces: scanUiSurfaces(cwd),
    serverRoutes: scanServerRoutes(cwd),
    coordinatorTools: scanCoordinatorTools(cwd),
    hostTools: scanHostTools(cwd),
    runtimes: scanRuntimes(cwd),
  };
}

export function generateFeatureMap(cwd) {
  const inventory = extractInventory(cwd);
  const coverage = loadCoverageSources(cwd);

  const ruleById = new Map(FEATURE_RULES.map((r) => [r.id, r]));
  const featureMap = new Map();

  const ensureRow = (id) => {
    if (!featureMap.has(id)) {
      const def = ruleById.get(id);
      featureMap.set(id, {
        id,
        name: def?.name ?? id,
        category: def?.category ?? 'core',
        status: 'shipped',
        reach: new Set(),
        routes: { web: new Set(), api: new Set() },
        tools: new Set(),
        runtimes: new Set(),
        checks: {
          e2e: new Set(),
          eval: new Set(),
          journeys: new Set(),
          vp: new Set(),
          unit: new Set(),
        },
        fakeDeps: new Set(def?.fakeDeps ?? []),
      });
    }
    return featureMap.get(id);
  };

  // Seed all baseline features + journey features so packaged-journey-gate stays 100% aligned
  const baselineIds = Array.isArray(coverage.baseline?.features) ? coverage.baseline.features : [];
  for (const id of baselineIds) {
    if (typeof id === 'string') ensureRow(id);
  }
  for (const def of FEATURE_RULES) ensureRow(def.id);

  // Extract journey driving anchors (getByTestId, data-testid, .goto) from scripts/journeys/<id>.mjs
  const journeyEntries =
    coverage.journeys &&
    typeof coverage.journeys.journeys === 'object' &&
    coverage.journeys.journeys !== null
      ? Object.entries(coverage.journeys.journeys)
      : [];
  for (const [journeyId, journey] of journeyEntries) {
    const scriptObj = coverage.journeyScripts.find((s) => s.file.endsWith(`/${journeyId}.mjs`));
    const scriptTestIds = [];
    const scriptRoutes = [];
    if (scriptObj) {
      const tidRe = /getByTestId\(\s*['"`]([\w-]+)['"`]|data-testid=\\?["']([\w-]+)["'\\]/g;
      let m = tidRe.exec(scriptObj.content);
      while (m !== null) {
        scriptTestIds.push(`testid:${m[1] ?? m[2]}`);
        m = tidRe.exec(scriptObj.content);
      }
      const gotoRe = /\.goto\([^;]*?['"`](\/[^'"`?#]+)['"`?#]/g;
      let gm = gotoRe.exec(scriptObj.content);
      while (gm !== null) {
        if (gm[1] !== '/app' && !/[:*$]/.test(gm[1])) scriptRoutes.push(gm[1]);
        gm = gotoRe.exec(scriptObj.content);
      }
    }
    for (const fid of journey?.features ?? []) {
      const row = ensureRow(fid);
      row.checks.journeys.add(journeyId);
      for (const tid of scriptTestIds) row.reach.add(tid);
      for (const r of scriptRoutes) row.routes.web.add(r);
    }
  }

  for (const route of inventory.webRoutes) {
    const fid = classifyByPatterns(route, 'webPatterns', 'app-shell');
    ensureRow(fid).routes.web.add(route);
  }
  for (const surface of inventory.uiSurfaces) {
    const fid = classifyByPatterns(surface.file, 'surfacePatterns', 'account-and-team');
    const row = ensureRow(fid);
    for (const tid of surface.testIds) row.reach.add(`testid:${tid}`);
  }
  for (const route of inventory.serverRoutes) {
    const fid = classifyByPatterns(route.path, 'apiPatterns', 'account-and-team');
    ensureRow(fid).routes.api.add(route.signature);
  }
  for (const tool of inventory.coordinatorTools) {
    const fid = classifyByPatterns(tool.name, 'toolPatterns', 'coordinator-chat');
    ensureRow(fid).tools.add(tool.name);
  }
  for (const tool of inventory.hostTools) {
    const fid = classifyByPatterns(tool.name, 'toolPatterns', 'harness-dispatch');
    ensureRow(fid).tools.add(tool.name);
  }
  for (const rt of inventory.runtimes) {
    ensureRow('harness-dispatch').runtimes.add(rt.id);
  }

  // Cross-reference VP registry
  const vpEntries = Array.isArray(coverage.vpRegistry)
    ? coverage.vpRegistry
    : Array.isArray(coverage.vpRegistry?.entries)
      ? coverage.vpRegistry.entries
      : coverage.vpRegistry && typeof coverage.vpRegistry === 'object'
        ? Object.entries(coverage.vpRegistry).map(([k, v]) => ({
            id: k,
            ...(typeof v === 'object' && v ? v : {}),
          }))
        : [];
  for (const entry of vpEntries) {
    const vpId = String(entry.id ?? '');
    const text = JSON.stringify(entry).toLowerCase();
    for (const [fid, row] of featureMap.entries()) {
      if (text.includes(fid.toLowerCase())) row.checks.vp.add(vpId);
    }
  }

  // Cross-reference E2E and Eval files
  for (const [, row] of featureMap.entries()) {
    const needles = [
      ...row.routes.web,
      ...[...row.reach].map((r) => r.replace(/^testid:/, '')),
      row.id,
    ].filter((n) => n.length >= 4 && n !== '/app');

    for (const spec of coverage.e2eFiles) {
      if (needles.some((n) => spec.content.includes(n))) row.checks.e2e.add(spec.file);
    }
    for (const ev of coverage.evalFiles) {
      if (needles.some((n) => ev.content.includes(n))) row.checks.eval.add(ev.file);
    }
    const unitNeedles = [
      ...needles,
      ...[...row.routes.api]
        .map((sig) =>
          sig
            .split(' ')
            .slice(1)
            .join(' ')
            .replace(/:[^/]+/g, ''),
        )
        .filter((r) => r.length >= 8),
      ...[...row.tools].filter((t) => t.length >= 5),
    ];
    for (const ut of coverage.unitTestFiles) {
      if (unitNeedles.some((n) => ut.content.includes(n))) row.checks.unit.add(ut.file);
    }
  }

  // Verified explicit test anchors for cross-cutting features whose tests do not repeat route strings verbatim (s175)
  const VERIFIED_FEATURE_TEST_ANCHORS = {
    'design-surface': [
      'apps/server/test/chief-drop-design-comment-ids.test.ts',
      'apps/server/test/oar-artifacts.test.ts',
      'apps/web/test/preview-open-link.test.ts',
      'apps/web/test/slide-deck.test.ts',
      'apps/web/test/srcdoc-csp.test.ts',
      'apps/web/e2e/artifact-slides.spec.ts',
      'apps/web/e2e/oar-preview-sandbox-gate4.spec.ts',
      'apps/web/e2e/design-scale.spec.ts',
    ],
    'git-hosting': [
      'apps/server/test/github-connection.test.ts',
      'apps/server/test/github-oauth.test.ts',
      'apps/server/test/project-github-no-local-path.test.ts',
      'apps/web/e2e/project-new-github.spec.ts',
    ],
    'machine-enrollment': [
      'apps/web/e2e/token-gate-enroll-poll.spec.ts',
      'apps/web/e2e/machine-tailnet-add.spec.ts',
    ],
    'mobile-web': [
      'apps/web/test/mobile-shell-polish.test.ts',
      'apps/web/e2e/mobile-narrow.spec.ts',
    ],
    'push-notifications': [
      'apps/server/test/push.test.ts',
      'apps/server/test/push-outcomes.test.ts',
      'apps/server/test/thread-push.test.ts',
      'apps/web/e2e/push-device-switch.spec.ts',
    ],
    'research-loop': [
      'apps/server/test/agent-turn-kernel.test.ts',
      'apps/server/test/report-turn.test.ts',
      'apps/server/test/info-report-artifact.test.ts',
      'apps/server/test/thread-report-line.test.ts',
      'apps/web/e2e/made-deliverables.spec.ts',
      'apps/web/e2e/chief-task-trunk.spec.ts',
    ],
    'server-status': [
      'apps/server/test/app.test.ts',
      'apps/server/test/provider-health.test.ts',
      'apps/web/e2e/providers-status-marks.spec.ts',
      'apps/web/e2e/live-server-reap.spec.ts',
    ],
    'tailnet-login': [
      'apps/server/test/cloudflare-access.test.ts',
      'apps/server/test/clerk-auth.test.ts',
      'apps/server/test/restart-and-proxy-auth.test.ts',
      'apps/web/e2e/machine-tailnet-add.spec.ts',
      'apps/web/e2e/remote-access-dialogs.spec.ts',
    ],
    'token-usage': ['apps/web/e2e/usage-page.spec.ts', 'apps/web/e2e/usage-popover-icons.spec.ts'],
  };
  for (const [fid, testFiles] of Object.entries(VERIFIED_FEATURE_TEST_ANCHORS)) {
    const row = featureMap.get(fid);
    if (!row) continue;
    for (const relTest of testFiles) {
      if (fs.existsSync(path.join(cwd, relTest))) {
        if (relTest.endsWith('.spec.ts')) {
          row.checks.e2e.add(relTest);
        } else {
          row.checks.unit.add(relTest);
        }
      }
    }
  }

  // Explicit scenario-to-feature mapping from eval/self-use/feature-map.ts (s170)
  const evalMapSrc = readTextIfExists(path.join(cwd, 'eval/self-use/feature-map.ts'));
  if (evalMapSrc) {
    const mapBlock = evalMapSrc.match(/EVAL_SCENARIO_FEATURE_MAP[^=]*=\s*\{([\s\S]*?)\};/);
    if (mapBlock) {
      const entryRe = /['"]?([a-z0-9-]+)['"]?\s*:\s*\[([^\]]*)\]/g;
      let em = entryRe.exec(mapBlock[1]);
      while (em !== null) {
        const scenario = em[1];
        const fids = [...em[2].matchAll(/['"]([a-z0-9-]+)['"]/g)].map((m) => m[1]);
        for (const fid of fids) {
          const row = featureMap.get(fid);
          if (row) row.checks.eval.add(`eval/self-use:${scenario}`);
        }
        em = entryRe.exec(mapBlock[1]);
      }
    }
  }

  const VERIFIED_FEATURE_CODE_ANCHORS = {
    'agent-computer': ['apps/server/src/services/oar-coordinator-mcp.ts'],
    appearance: ['apps/web/src/styles/shadcn.css', 'apps/web/src/settings/settings-page.tsx'],
    composer: ['apps/server/src/services/composer-drafts.ts'],
    'coordinator-context': [
      'apps/server/src/services/oar-coordinator-supervisor.ts',
      'apps/server/src/services/chief/prompts.ts',
    ],
    'coordinator-dispatch': [
      'apps/server/src/services/oar-coordinator-mcp.ts',
      'apps/server/src/services/oar-worker-dispatch.ts',
    ],
    'design-surface': [
      'apps/server/src/routes-artifacts.ts',
      'apps/server/src/services/artifact-versions.ts',
      'apps/server/src/services/chief/prompts.ts',
      'apps/web/src/board/artifact/artifact-host.tsx',
      'apps/web/src/board/artifact/artifact-panel.tsx',
      'apps/web/src/board/artifact/file-artifact.tsx',
      'apps/web/src/board/artifact/page-artifact.tsx',
      'apps/web/src/board/artifact/slide-deck.ts',
      'apps/web/src/board/design/srcdoc.ts',
    ],
    'first-run': [
      'apps/web/src/board/first-run-checklist-model.ts',
      'apps/web/src/pages/project-new-page.tsx',
    ],
    'git-hosting': ['apps/server/src/services/git.ts'],
    'machine-enrollment': ['apps/server/src/services/machine-enrollment.ts'],
    'mail-connector': ['apps/server/src/services/connector-broker.ts'],
    'merge-gate': [
      'apps/server/src/services/task-ship.ts',
      'scripts/ops/ship-cairn-task.mjs',
      'scripts/ops/integrate-slice.mjs',
    ],
    'mobile-web': ['apps/web/src/App.tsx', 'apps/web/src/styles/shadcn.css'],
    'needs-you': [
      'apps/server/src/services/owner-state.ts',
      'apps/server/src/services/todo-read.ts',
    ],
    'push-notifications': ['apps/server/src/services/push.ts', 'apps/server/src/routes-push.ts'],
    'quota-wait': [
      'apps/server/src/services/provider-state-machine.ts',
      'apps/server/src/services/oar-worker-dispatch.ts',
    ],
    'research-loop': [
      'apps/server/src/services/agent-turn-kernel.ts',
      'apps/server/src/services/report-turn.ts',
    ],
    routing: [
      'apps/server/src/services/routing-rules.ts',
      'apps/web/src/resources/routing-settings-page.tsx',
    ],
    search: ['apps/server/src/services/memory.ts', 'packages/oar-runtime/src/mcp-tool-economy.ts'],
    'selection-reply': [
      'apps/web/src/chief/selection-reply.tsx',
      'apps/web/src/chief/selection-reply-model.ts',
    ],
    'server-status': ['apps/server/src/app.ts'],
    sidebar: ['apps/web/src/App.tsx'],
    'steer-queue-stop': [
      'apps/server/src/services/oar-worker-dispatch.ts',
      'apps/server/src/routes-oar-streams.ts',
    ],
    'step-claim': [
      'apps/server/src/services/oar-worker-dispatch.ts',
      'apps/server/src/services/task-ship.ts',
    ],
    'tailnet-login': [
      'apps/server/src/lib/cloudflare-access.ts',
      'apps/server/src/lib/clerk-auth.ts',
    ],
    'token-usage': ['apps/server/src/services/oar-coordinator-supervisor.ts'],
  };

  const tauriTrayPath = path.join(cwd, 'apps/tauri/src-tauri/src/tray.rs');
  const desktopItemsSet = new Set();
  if (fs.existsSync(tauriTrayPath)) {
    const traySrc = fs.readFileSync(tauriTrayPath, 'utf8');
    for (const m of traySrc.matchAll(
      /\b(?:MenuItem|Submenu|CheckMenuItem|IconMenuItem)::with_id\s*\([^,]+,\s*"([^"]+)"/g,
    )) {
      desktopItemsSet.add(m[1]);
    }
    for (const m of traySrc.matchAll(
      /\b(?:MenuItemBuilder|SubmenuBuilder|CheckMenuItemBuilder|TrayIconBuilder)::with_id\s*\(\s*"([^"]+)"/g,
    )) {
      desktopItemsSet.add(m[1]);
    }
  }
  const appShellRow = featureMap.get('app-shell');
  if (appShellRow && desktopItemsSet.size > 0) {
    appShellRow.desktopItems = desktopItemsSet;
  }

  for (const [fid, anchorFiles] of Object.entries(VERIFIED_FEATURE_CODE_ANCHORS)) {
    const row = featureMap.get(fid);
    if (!row) continue;
    row.files = new Set(anchorFiles.filter((rel) => fs.existsSync(path.join(cwd, rel))));
  }

  const features = [...featureMap.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((row) => {
      const e2e = uniqueSorted([...row.checks.e2e]);
      const evals = uniqueSorted([...row.checks.eval]);
      const journeys = uniqueSorted([...row.checks.journeys]);
      const vp = uniqueSorted([...row.checks.vp]);
      const unit = uniqueSorted([...row.checks.unit]);
      const covered = e2e.length + evals.length + journeys.length + vp.length + unit.length > 0;
      const files = row.files ? uniqueSorted([...row.files]) : [];
      const desktopItems = row.desktopItems ? uniqueSorted([...row.desktopItems]) : [];
      return {
        id: row.id,
        name: row.name,
        category: row.category,
        status: row.status,
        ...(files.length > 0 ? { files } : {}),
        ...(desktopItems.length > 0 ? { desktopItems } : {}),
        reach: uniqueSorted([...row.reach]),
        routes: {
          web: uniqueSorted([...row.routes.web]),
          api: uniqueSorted([...row.routes.api]),
        },
        tools: uniqueSorted([...row.tools]),
        runtimes: uniqueSorted([...row.runtimes]),
        checks: { e2e, eval: evals, journeys, vp, unit },
        fakeDeps: uniqueSorted([...row.fakeDeps]),
        covered,
      };
    });

  const uncovered = features.filter((f) => !f.covered).map((f) => f.id);

  return {
    schemaVersion: 2,
    repo: 'xiechimon/cairn',
    generator: 'scripts/generate-feature-map.mjs',
    stats: {
      features: features.length,
      covered: features.length - uncovered.length,
      uncovered: uncovered.length,
      webRoutes: inventory.webRoutes.length,
      apiRoutes: inventory.serverRoutes.length,
      coordinatorTools: inventory.coordinatorTools.length,
      hostTools: inventory.hostTools.length,
      runtimes: inventory.runtimes.length,
    },
    uncovered,
    features,
  };
}

export function writeFeatureMap(cwd, outRelPath = DEFAULT_FEATURE_MAP_REL_PATH) {
  const map = generateFeatureMap(cwd);
  const serialized = `${JSON.stringify(map, null, 2)}\n`;
  const outPath = path.join(cwd, outRelPath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, serialized, 'utf8');
  if (outRelPath === DEFAULT_FEATURE_MAP_REL_PATH) {
    const agentsMirror = path.join(cwd, '.agents/skills/verify-cairn/feature-map.json');
    fs.mkdirSync(path.dirname(agentsMirror), { recursive: true });
    fs.writeFileSync(agentsMirror, serialized, 'utf8');
  }
  return { outPath, map };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cwd = process.cwd();
  const { outPath, map } = writeFeatureMap(cwd);
  console.log(
    JSON.stringify({
      ok: true,
      outPath: toPosix(path.relative(cwd, outPath)),
      stats: map.stats,
      uncovered: map.uncovered,
    }),
  );
}
