import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { OAR_HARNESS_CONFIG_LOCATIONS } from '@cairn/oar-runtime';
import type {
  HarnessRuntime,
  MachineConnectorAvailabilityReport,
  MachineDiscoveredMcp,
  MachineDiscoveredSkill,
  MachineSyncDesiredMcp,
  MachineSyncDesiredSkill,
} from '@cairn/shared';

interface SyncManifest {
  skillSlugs: string[];
  mcpNames: string[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

function readExistingUtf8(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function writeFileIfChanged(filePath: string, content: string): void {
  if (readExistingUtf8(filePath) === content) return;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function removePathIfPresent(targetPath: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (!st.isDirectory()) {
    unlinkSync(targetPath);
    return;
  }
  rmSync(targetPath, { recursive: true, force: true });
}

function prepareSkillTargetDir(targetDir: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(targetDir);
  } catch (err) {
    if (isEnoent(err)) {
      mkdirSync(targetDir, { recursive: true });
      return;
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    let targetStat: ReturnType<typeof statSync>;
    try {
      targetStat = statSync(targetDir);
    } catch (err) {
      if (isEnoent(err)) {
        unlinkSync(targetDir);
        mkdirSync(targetDir);
        return;
      }
      throw err;
    }
    if (!targetStat.isDirectory()) {
      throw new Error(`skill path is a symlink to non-directory: ${targetDir}`);
    }
    return;
  }
  if (!st.isDirectory()) {
    throw new Error(`skill path exists and is not a directory: ${targetDir}`);
  }
}

function toStringRecord(val: unknown): Record<string, string> | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseTomlInlineTable(vRaw: string): Record<string, string> | null {
  if (!vRaw.startsWith('{') || !vRaw.endsWith('}')) return null;
  const inner = vRaw.slice(1, -1).trim();
  if (!inner) return {};
  const out: Record<string, string> = {};
  for (const part of inner.split(',')) {
    const m = part.trim().match(/^([a-zA-Z0-9_.-]+)\s*=\s*(.+)$/);
    if (!m) continue;
    const key = (m[1] ?? '').trim();
    const rawVal = (m[2] ?? '').trim();
    try {
      const parsed = JSON.parse(rawVal);
      if (typeof parsed === 'string') out[key] = parsed;
    } catch {
      out[key] = rawVal.replace(/^['"]|['"]$/g, '');
    }
  }
  return out;
}

function isHarnessPresent(
  loc: { skillDirs: readonly string[]; mcpConfigPaths: readonly { path: string }[] },
  homeDir: string,
  projectDir?: string,
): boolean {
  const configRoot = join(homeDir, '.config');
  for (const rawDir of loc.skillDirs) {
    const expanded = expandConfigPath(rawDir, homeDir, projectDir);
    if (!expanded) continue;
    if (existsSync(expanded)) return true;
    if (rawDir.startsWith('~/')) {
      const parent = dirname(expanded);
      if (parent !== homeDir && parent !== configRoot && existsSync(parent)) return true;
    }
  }
  for (const cfg of loc.mcpConfigPaths) {
    const expanded = expandConfigPath(cfg.path, homeDir, projectDir);
    if (!expanded) continue;
    if (existsSync(expanded)) return true;
    if (cfg.path.startsWith('~/')) {
      const parent = dirname(expanded);
      if (parent !== homeDir && parent !== configRoot && existsSync(parent)) return true;
    }
  }
  return false;
}

function expandConfigPath(raw: string, homeDir: string, projectDir?: string): string | null {
  if (raw.startsWith('~/')) {
    return join(homeDir, raw.slice(2));
  }
  if (!projectDir) return null;
  return resolve(projectDir, raw);
}

function parseSkillFrontmatter(
  content: string,
  fallbackName: string,
): { name: string; description?: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { name: fallbackName };
  let name = fallbackName;
  let description: string | undefined;
  const body = match[1] ?? '';
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (!m) continue;
    const key = (m[1] ?? '').trim();
    const val = (m[2] ?? '').trim().replace(/^['"]|['"]$/g, '');
    if (key === 'name' && val) name = val;
    if (key === 'description' && val) description = val;
  }
  return description ? { name, description } : { name };
}

function parseTomlMcpServers(raw: string): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  let currentName: string | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    const secMatch = trimmed.match(/^\[mcp_servers\.([^\]]+)\]$/);
    if (secMatch) {
      currentName = (secMatch[1] ?? '').trim().replace(/^['"]|['"]$/g, '');
      if (currentName) result[currentName] = result[currentName] ?? {};
      continue;
    }
    if (trimmed.startsWith('[')) {
      currentName = null;
      continue;
    }
    if (!currentName) continue;
    const kv = trimmed.match(/^([a-zA-Z0-9_]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const k = kv[1] ?? '';
    const vRaw = (kv[2] ?? '').trim();
    const target = result[currentName];
    if (!target) continue;
    if (!k) continue;
    const inlineTable = parseTomlInlineTable(vRaw);
    if (inlineTable !== null) {
      target[k] = inlineTable;
    } else {
      try {
        target[k] = JSON.parse(vRaw);
      } catch {
        target[k] = vRaw.replace(/^['"]|['"]$/g, '');
      }
    }
  }
  return result;
}

function serializeTomlMcpSection(name: string, entry: MachineSyncDesiredMcp): string {
  const lines = [`[mcp_servers.${JSON.stringify(name)}]`];
  if (entry.transport === 'stdio' && entry.command) {
    lines.push(`command = ${JSON.stringify(entry.command)}`);
    if (entry.args && entry.args.length > 0) {
      lines.push(`args = ${JSON.stringify(entry.args)}`);
    }
    if (entry.env && Object.keys(entry.env).length > 0) {
      const pairs = Object.entries(entry.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
      lines.push(`env = { ${pairs.join(', ')} }`);
    }
  } else if (entry.url) {
    lines.push(`url = ${JSON.stringify(entry.url)}`);
  }
  return lines.join('\n');
}

export function checkStdioCommandAvailable(command: string): {
  available: boolean;
  reason: string | null;
} {
  const trimmed = command.trim();
  if (!trimmed) return { available: false, reason: 'command_not_found' };
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    try {
      const st = statSync(trimmed);
      if (st.isFile()) return { available: true, reason: null };
    } catch {
      return { available: false, reason: 'command_not_found' };
    }
    return { available: false, reason: 'command_not_found' };
  }
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, trimmed);
    if (!existsSync(candidate)) continue;
    try {
      accessSync(candidate, constants.X_OK);
      return { available: true, reason: null };
    } catch {}
  }
  return { available: false, reason: 'command_not_found' };
}

function readManifest(homeDir: string): SyncManifest {
  const path = join(homeDir, '.cairn', 'cairn-sync-manifest.json');
  if (!existsSync(path)) return { skillSlugs: [], mcpNames: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SyncManifest>;
    return {
      skillSlugs: Array.isArray(parsed.skillSlugs) ? parsed.skillSlugs : [],
      mcpNames: Array.isArray(parsed.mcpNames) ? parsed.mcpNames : [],
    };
  } catch {
    return { skillSlugs: [], mcpNames: [] };
  }
}

function writeManifest(homeDir: string, manifest: SyncManifest): void {
  const path = join(homeDir, '.cairn', 'cairn-sync-manifest.json');
  writeFileIfChanged(path, JSON.stringify(manifest, null, 2));
}

export async function discoverLocalSkillsAndMcp(
  opts: { homeDir?: string; projectDir?: string; harnesses?: readonly HarnessRuntime[] } = {},
): Promise<{ skills: MachineDiscoveredSkill[]; mcpServers: MachineDiscoveredMcp[] }> {
  const homeDir = opts.homeDir ?? homedir();
  const harnesses =
    opts.harnesses ?? (Object.keys(OAR_HARNESS_CONFIG_LOCATIONS) as HarnessRuntime[]);
  const manifest = readManifest(homeDir);
  const managedSkills = new Set(manifest.skillSlugs);
  const managedMcp = new Set(manifest.mcpNames);

  const skills: MachineDiscoveredSkill[] = [];
  const seenSkills = new Set<string>();
  const mcpServers: MachineDiscoveredMcp[] = [];
  const seenMcp = new Set<string>();

  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;

    for (const rawDir of loc.skillDirs) {
      const dir = expandConfigPath(rawDir, homeDir, opts.projectDir);
      if (!dir) continue;
      const scope = rawDir.startsWith('~/') ? 'global' : 'project';
      let entries: string[] = [];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (managedSkills.has(entry) || seenSkills.has(entry)) continue;
        const skillMd = join(dir, entry, 'SKILL.md');
        let content: string;
        try {
          if (!existsSync(skillMd)) continue;
          content = readFileSync(skillMd, 'utf8');
        } catch {
          continue;
        }
        const meta = parseSkillFrontmatter(content, entry);
        seenSkills.add(entry);
        skills.push({
          slug: entry,
          name: meta.name,
          ...(meta.description ? { description: meta.description } : {}),
          harness,
          path: skillMd,
          content,
          scope,
        });
      }
    }

    for (const cfg of loc.mcpConfigPaths) {
      const filePath = expandConfigPath(cfg.path, homeDir, opts.projectDir);
      if (!filePath) continue;
      let rawText = '';
      try {
        rawText = readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }
      if (cfg.format === 'toml-mcp_servers') {
        const parsed = parseTomlMcpServers(rawText);
        for (const [name, val] of Object.entries(parsed)) {
          if (managedMcp.has(name) || seenMcp.has(name)) continue;
          const cmd = typeof val.command === 'string' ? val.command : undefined;
          const url = typeof val.url === 'string' ? val.url : undefined;
          if (!cmd && !url) continue;
          const env = toStringRecord(val.env);
          const headers = toStringRecord(val.headers);
          seenMcp.add(name);
          mcpServers.push({
            name,
            transport: cmd ? 'stdio' : 'http',
            ...(cmd ? { command: cmd } : {}),
            ...(Array.isArray(val.args) ? { args: val.args.map(String) } : {}),
            ...(url ? { url } : {}),
            ...(env ? { env } : {}),
            ...(headers ? { headers } : {}),
            harness,
            scope: cfg.scope,
            configPath: filePath,
          });
        }
        continue;
      }

      let parsedJson: Record<string, unknown>;
      try {
        parsedJson = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        continue;
      }
      const rootKey = cfg.format === 'opencode-json' ? 'mcp' : 'mcpServers';
      const serversObj = parsedJson[rootKey];
      if (!serversObj || typeof serversObj !== 'object') continue;
      for (const [name, rawEntry] of Object.entries(serversObj as Record<string, unknown>)) {
        if (managedMcp.has(name) || seenMcp.has(name)) continue;
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const entry = rawEntry as Record<string, unknown>;
        if (cfg.format === 'opencode-json') {
          const cmdArr = Array.isArray(entry.command) ? entry.command.map(String) : null;
          const url = typeof entry.url === 'string' ? entry.url : undefined;
          if (!cmdArr && !url) continue;
          const env = toStringRecord(entry.environment ?? entry.env);
          const headers = toStringRecord(entry.headers);
          seenMcp.add(name);
          mcpServers.push({
            name,
            transport: cmdArr ? 'stdio' : 'http',
            ...(cmdArr ? { command: cmdArr[0], args: cmdArr.slice(1) } : {}),
            ...(url ? { url } : {}),
            ...(env ? { env } : {}),
            ...(headers ? { headers } : {}),
            harness,
            scope: cfg.scope,
            configPath: filePath,
          });
        } else {
          const cmd = typeof entry.command === 'string' ? entry.command : undefined;
          const url = typeof entry.url === 'string' ? entry.url : undefined;
          if (!cmd && !url) continue;
          const env = toStringRecord(entry.env);
          const headers = toStringRecord(entry.headers);
          seenMcp.add(name);
          mcpServers.push({
            name,
            transport: cmd ? 'stdio' : 'http',
            ...(cmd ? { command: cmd } : {}),
            ...(Array.isArray(entry.args) ? { args: entry.args.map(String) } : {}),
            ...(url ? { url } : {}),
            ...(env ? { env } : {}),
            ...(headers ? { headers } : {}),
            harness,
            scope: cfg.scope,
            configPath: filePath,
          });
        }
      }
    }
  }

  return { skills, mcpServers };
}

function isAllowedOnMachine(machineIds: string[] | null | undefined, machineId: string): boolean {
  if (!machineIds || machineIds.length === 0) return true;
  return machineIds.includes(machineId);
}

export async function convergeSkillsAndMcp(opts: {
  homeDir?: string;
  projectDir?: string;
  machineId: string;
  skills: readonly MachineSyncDesiredSkill[];
  mcpServers: readonly MachineSyncDesiredMcp[];
  harnesses?: readonly HarnessRuntime[];
}): Promise<{
  availability: MachineConnectorAvailabilityReport[];
  syncedSkillsCount: number;
  syncedMcpCount: number;
  warnings: string[];
}> {
  const homeDir = opts.homeDir ?? homedir();
  const harnesses =
    opts.harnesses ?? (Object.keys(OAR_HARNESS_CONFIG_LOCATIONS) as HarnessRuntime[]);
  const prevManifest = readManifest(homeDir);
  const warnings: string[] = [];

  const activeSkills = opts.skills.filter(
    (s) => s.enabled && isAllowedOnMachine(s.machineIds, opts.machineId),
  );
  const activeSkillSlugs = new Set(activeSkills.map((s) => s.slug));
  const staleSkillSlugs = prevManifest.skillSlugs.filter((slug) => !activeSkillSlugs.has(slug));

  const presentHarnesses = harnesses.filter((harness) => {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    return Boolean(loc && isHarnessPresent(loc, homeDir, opts.projectDir));
  });

  if (activeSkills.length > 0 || staleSkillSlugs.length > 0) {
    for (const harness of presentHarnesses) {
      const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
      if (!loc) continue;
      for (const rawDir of loc.skillDirs) {
        if (!rawDir.startsWith('~/')) continue;
        const rootDir = expandConfigPath(rawDir, homeDir, opts.projectDir);
        if (!rootDir) continue;
        for (const stale of staleSkillSlugs) {
          const staleDir = join(rootDir, stale);
          try {
            removePathIfPresent(staleDir);
          } catch (err) {
            warnings.push(`${harness} remove ${stale}: ${errorMessage(err)}`);
          }
        }
        for (const sk of activeSkills) {
          const targetDir = join(rootDir, sk.slug);
          try {
            prepareSkillTargetDir(targetDir);
            writeFileIfChanged(join(targetDir, 'SKILL.md'), sk.content);
          } catch (err) {
            warnings.push(`${harness} skill ${sk.slug}: ${errorMessage(err)}`);
          }
        }
      }
    }
  }

  const availability: MachineConnectorAvailabilityReport[] = [];
  const activeMcp: MachineSyncDesiredMcp[] = [];
  for (const mcp of opts.mcpServers) {
    if (!mcp.enabled || !isAllowedOnMachine(mcp.machineIds, opts.machineId)) continue;
    if (mcp.transport === 'stdio') {
      const check = checkStdioCommandAvailable(mcp.command ?? '');
      availability.push({
        connectorId: mcp.id,
        available: check.available,
        reason: check.reason,
      });
      if (!check.available) continue;
    } else {
      availability.push({ connectorId: mcp.id, available: true, reason: null });
    }
    activeMcp.push(mcp);
  }

  const activeMcpNames = new Set(activeMcp.map((m) => m.slug));
  const staleMcpNames = prevManifest.mcpNames.filter((n) => !activeMcpNames.has(n));

  for (const harness of presentHarnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;
    for (const cfg of loc.mcpConfigPaths) {
      const filePath = expandConfigPath(cfg.path, homeDir, opts.projectDir);
      if (!filePath) continue;
      const scopedMcp = activeMcp.filter((m) => m.scope === cfg.scope);
      if (scopedMcp.length === 0 && staleMcpNames.length === 0) continue;

      try {
        if (cfg.format === 'toml-mcp_servers') {
          const existingText = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
          const managedNames = new Set([...prevManifest.mcpNames, ...scopedMcp.map((m) => m.slug)]);
          const keptLines: string[] = [];
          let skipSection = false;
          for (const line of existingText.split(/\r?\n/)) {
            const secMatch = line.trim().match(/^\[mcp_servers\.([^\]]+)\]$/);
            if (secMatch) {
              const name = (secMatch[1] ?? '').trim().replace(/^['"]|['"]$/g, '');
              skipSection = managedNames.has(name);
              if (!skipSection) keptLines.push(line);
              continue;
            }
            if (line.trim().startsWith('[')) skipSection = false;
            if (!skipSection) keptLines.push(line);
          }
          const sections = scopedMcp.map((m) => serializeTomlMcpSection(m.slug, m));
          const nextText = `${[keptLines.join('\n').trimEnd(), ...sections].filter(Boolean).join('\n\n')}\n`;
          writeFileIfChanged(filePath, nextText);
          continue;
        }

        let parsed: Record<string, unknown> = {};
        if (existsSync(filePath)) {
          try {
            parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
          } catch {
            continue;
          }
        }
        const rootKey = cfg.format === 'opencode-json' ? 'mcp' : 'mcpServers';
        const currentMap =
          parsed[rootKey] && typeof parsed[rootKey] === 'object'
            ? { ...(parsed[rootKey] as Record<string, unknown>) }
            : {};

        for (const stale of staleMcpNames) {
          delete currentMap[stale];
        }
        for (const m of scopedMcp) {
          if (cfg.format === 'opencode-json') {
            currentMap[m.slug] =
              m.transport === 'stdio' && m.command
                ? {
                    type: 'local',
                    command: [m.command, ...(m.args ?? [])],
                    ...(m.env ? { environment: m.env } : {}),
                    enabled: true,
                  }
                : {
                    type: 'remote',
                    url: m.url,
                    ...(m.headers ? { headers: m.headers } : {}),
                    enabled: true,
                  };
          } else {
            currentMap[m.slug] =
              m.transport === 'stdio' && m.command
                ? {
                    command: m.command,
                    args: m.args ?? [],
                    ...(m.env ? { env: m.env } : {}),
                  }
                : {
                    url: m.url,
                    ...(m.headers ? { headers: m.headers } : {}),
                  };
          }
        }
        parsed[rootKey] = currentMap;
        writeFileIfChanged(filePath, JSON.stringify(parsed, null, 2));
      } catch (err) {
        warnings.push(`${harness} mcp ${filePath}: ${errorMessage(err)}`);
      }
    }
  }

  writeManifest(homeDir, {
    skillSlugs: activeSkills.map((s) => s.slug),
    mcpNames: activeMcp.map((m) => m.slug),
  });

  return {
    availability,
    syncedSkillsCount: activeSkills.length,
    syncedMcpCount: activeMcp.length,
    warnings,
  };
}
