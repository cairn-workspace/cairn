#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeDirectoryCategories,
  normalizeDirectoryCategory,
} from '../../packages/shared/src/tools/connector-directory.ts';

export { normalizeDirectoryCategories, normalizeDirectoryCategory };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

export const DUSKBOT_REMOTE_MCP_URL =
  'https://raw.githubusercontent.com/DuskBotAI/duskbot/main/server/connectors/remote-mcp.ts';
export const MCP_REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1/servers?limit=100';
export const COMPOSIO_TOOLKITS_URL =
  'https://raw.githubusercontent.com/ComposioHQ/composio/next/docs/public/data/toolkits.json';

const DEFAULT_OUT_REMOTE = path.join(
  REPO_ROOT,
  'packages/shared/src/tools/remote-mcp-directory.json',
);
const DEFAULT_OUT_README = path.join(REPO_ROOT, 'packages/shared/src/tools/connector-catalog.md');
const DEFAULT_OUT_COMPOSIO = path.join(REPO_ROOT, 'apps/nsh/src/lib/composio-toolkits.json');

export function directoryKey(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function parseDuskBotSection(source, sectionName) {
  const startPattern = new RegExp(`const\\s+${sectionName}\\s*(?::[^=]+)?=\\s*\\[`);
  const match = startPattern.exec(source);
  if (!match) return [];
  const startIdx = match.index + match[0].length;
  const endIdx = source.indexOf('\n];', startIdx);
  if (endIdx === -1) return [];
  const body = source.slice(startIdx, endIdx);
  const rows = [];
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('[') || line.startsWith('//')) continue;
    const clean = line.endsWith(',') ? line.slice(0, -1) : line;
    try {
      const tuple = JSON.parse(clean);
      if (Array.isArray(tuple) && tuple.length >= 6) {
        rows.push(tuple);
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return rows;
}

export function parseDuskBotRemoteMcp(source) {
  const oauthRows = parseDuskBotSection(source, 'OAUTH').map((row) => ({ row, auth: 'oauth' }));
  const openRows = parseDuskBotSection(source, 'OPEN').map((row) => ({ row, auth: 'none' }));
  const seen = new Set();
  const apps = [];

  for (const { row, auth } of [...oauthRows, ...openRows]) {
    const [id, name, url, domain, rawCategory, description] = row;
    const key = directoryKey(name || id);
    if (!id || !url || !key || seen.has(key)) continue;
    seen.add(key);

    const cleanDomain = String(domain ?? '').trim();
    const website = cleanDomain ? `https://${cleanDomain}` : new URL(url).origin;
    const categories = normalizeDirectoryCategories(
      String(rawCategory ?? '')
        .split(/[\s,/]+/)
        .filter(Boolean),
    );
    const logoUrl = cleanDomain
      ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(cleanDomain)}&sz=64`
      : null;

    apps.push({
      id: String(id).trim(),
      name: String(name).trim(),
      description: String(description ?? '').trim(),
      url: String(url).trim(),
      domain: cleanDomain,
      website,
      categories,
      auth,
      logoUrl,
    });
  }
  return apps;
}

function normalizeUrlForMatch(raw) {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return String(raw ?? '')
      .trim()
      .toLowerCase();
  }
}

export function enrichWithRegistry(apps, registryPayload) {
  const servers = Array.isArray(registryPayload?.servers) ? registryPayload.servers : [];
  if (servers.length === 0) return apps;

  const byUrl = new Map();
  for (const entry of servers) {
    const server = entry?.server;
    if (!server || !Array.isArray(server.remotes)) continue;
    for (const remote of server.remotes) {
      if (typeof remote?.url === 'string') {
        byUrl.set(normalizeUrlForMatch(remote.url), server);
      }
    }
  }

  return apps.map((app) => {
    const match = byUrl.get(normalizeUrlForMatch(app.url));
    if (!match) return app;
    const icon = Array.isArray(match.icons)
      ? match.icons.find((i) => typeof i?.src === 'string' && i.src.startsWith('https://'))
      : undefined;
    return {
      ...app,
      website:
        typeof match.websiteUrl === 'string' && match.websiteUrl.startsWith('https://')
          ? match.websiteUrl
          : app.website,
      logoUrl: icon ? icon.src : app.logoUrl,
    };
  });
}

export function parseComposioToolkits(rawText) {
  const sha256 = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex');
  const parsed = JSON.parse(rawText);
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.toolkits)
      ? parsed.toolkits
      : [];

  const seen = new Set();
  const toolkits = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const slug = String(item.slug ?? '')
      .trim()
      .toLowerCase();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const toolsCount =
      typeof item.toolCount === 'number'
        ? item.toolCount
        : typeof item.tools === 'number'
          ? item.tools
          : Array.isArray(item.tools)
            ? item.tools.length
            : 0;

    const triggerCount =
      typeof item.triggerCount === 'number'
        ? item.triggerCount
        : typeof item.triggers === 'number'
          ? item.triggers
          : Array.isArray(item.triggers)
            ? item.triggers.length
            : undefined;

    const auth = Array.isArray(item.authSchemes)
      ? item.authSchemes.filter((v) => typeof v === 'string' && v.length > 0)
      : Array.isArray(item.auth)
        ? item.auth.filter((v) => typeof v === 'string' && v.length > 0)
        : undefined;

    const managed = Array.isArray(item.composioManagedAuthSchemes)
      ? item.composioManagedAuthSchemes.filter((v) => typeof v === 'string' && v.length > 0)
      : Array.isArray(item.managed)
        ? item.managed.filter((v) => typeof v === 'string' && v.length > 0)
        : undefined;

    const entry = {
      slug,
      name: String(item.name ?? slug).trim(),
      description: String(item.description ?? '').trim(),
      category:
        String(item.category ?? 'other')
          .trim()
          .toLowerCase() || 'other',
      ...(typeof item.logo === 'string' && item.logo.trim() ? { logo: item.logo.trim() } : {}),
      ...(auth && auth.length > 0 ? { auth } : {}),
      ...(managed && managed.length > 0 ? { managed } : {}),
      tools: toolsCount,
      ...(typeof triggerCount === 'number' && triggerCount > 0 ? { triggers: triggerCount } : {}),
    };
    toolkits.push(entry);
  }

  return {
    source: COMPOSIO_TOOLKITS_URL,
    sha256,
    fetched: new Date().toISOString(),
    count: toolkits.length,
    toolkits,
  };
}

function renderReadme({ remoteCount, composioCount, composioSha256, fetched }) {
  return `# Connector Catalog Data

Generated by \`node scripts/lib/sync-connector-catalog.mjs\`. Do not edit manually.

## Sources

1. **Official Vendor Remote MCP Directory** (\`remote-mcp-directory.json\`)
   - Upstream: [DuskBot remote-mcp.ts](${DUSKBOT_REMOTE_MCP_URL}) (verified vendor OAuth 2.1 DCR & open Remote MCP servers)
   - Optional enrichment: [MCP Registry v0.1](${MCP_REGISTRY_URL})
   - Entries: ${remoteCount}
2. **Composio Public Toolkit Snapshot** (\`apps/nsh/src/lib/composio-toolkits.json\`)
   - Upstream: [ComposioHQ/composio docs/public/data/toolkits.json](${COMPOSIO_TOOLKITS_URL}) (MIT)
   - Entries: ${composioCount}
   - Upstream SHA-256: \`${composioSha256}\`

Last synced: ${fetched}
`;
}

async function fetchText(url, timeoutMs = 15000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return res.text();
}

function parseArgs(argv) {
  const args = {
    fromRemote: null,
    fromComposio: null,
    outRemote: DEFAULT_OUT_REMOTE,
    outReadme: DEFAULT_OUT_README,
    outComposio: DEFAULT_OUT_COMPOSIO,
    noRegistry: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--from-remote') args.fromRemote = argv[++i] ?? null;
    else if (flag === '--from-composio') args.fromComposio = argv[++i] ?? null;
    else if (flag === '--out-remote') args.outRemote = argv[++i] ?? args.outRemote;
    else if (flag === '--out-readme') args.outReadme = argv[++i] ?? args.outReadme;
    else if (flag === '--out-composio') args.outComposio = argv[++i] ?? args.outComposio;
    else if (flag === '--no-registry') args.noRegistry = true;
  }
  return args;
}

export async function runSync(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  const remoteSource = args.fromRemote
    ? fs.readFileSync(args.fromRemote, 'utf8')
    : await fetchText(DUSKBOT_REMOTE_MCP_URL);
  let remoteApps = parseDuskBotRemoteMcp(remoteSource);

  if (!args.fromRemote && !args.noRegistry) {
    try {
      const regText = await fetchText(MCP_REGISTRY_URL, 5000);
      remoteApps = enrichWithRegistry(remoteApps, JSON.parse(regText));
    } catch {
      // Registry enrichment is optional; continue with verified DuskBot entries
    }
  }

  const composioSource = args.fromComposio
    ? fs.readFileSync(args.fromComposio, 'utf8')
    : await fetchText(COMPOSIO_TOOLKITS_URL, 30000);
  const composioSnapshot = parseComposioToolkits(composioSource);

  fs.mkdirSync(path.dirname(args.outRemote), { recursive: true });
  fs.writeFileSync(args.outRemote, `${JSON.stringify(remoteApps, null, 2)}\n`, 'utf8');

  fs.mkdirSync(path.dirname(args.outReadme), { recursive: true });
  fs.writeFileSync(
    args.outReadme,
    renderReadme({
      remoteCount: remoteApps.length,
      composioCount: composioSnapshot.count,
      composioSha256: composioSnapshot.sha256,
      fetched: composioSnapshot.fetched,
    }),
    'utf8',
  );

  fs.mkdirSync(path.dirname(args.outComposio), { recursive: true });
  fs.writeFileSync(args.outComposio, `${JSON.stringify(composioSnapshot, null, 2)}\n`, 'utf8');

  return {
    remoteCount: remoteApps.length,
    composioCount: composioSnapshot.count,
    composioSha256: composioSnapshot.sha256,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runSync();
  console.log(
    `Synced ${result.remoteCount} remote MCP apps and ${result.composioCount} Composio toolkits (sha256: ${result.composioSha256.slice(0, 12)}…)`,
  );
}
