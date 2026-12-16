import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OAR_HARNESS_CONFIG_LOCATIONS, type OarHarnessMcpConfigLocation } from '@cairn/oar-runtime';
import type {
  HarnessRuntime,
  MachineConnectorAvailabilityReport,
  MachineDiscoveredMcp,
  MachineDiscoveredSkill,
  MachineSyncDesiredMcp,
  MachineSyncDesiredSkill,
} from '@cairn/shared';
import { parseSkillFrontmatter as parseSharedSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import {
  applyEdits,
  type FormattingOptions,
  type ParseError as JsoncParseError,
  modify as modifyJsonc,
  parse as parseJsonc,
} from 'jsonc-parser/lib/esm/main.js';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

export const CANONICAL_GLOBAL_SKILL_DIR = '~/.agents/skills';
const MAX_SKILL_FILE_BYTES = 262_144;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

export interface SkillFileEntry {
  path: string;
  content: string;
}

export interface ExtendedDiscoveredSkill extends MachineDiscoveredSkill {
  files?: SkillFileEntry[];
  updatedAt?: number;
}

export interface ExtendedDesiredSkill extends MachineSyncDesiredSkill {
  files?: readonly SkillFileEntry[];
  updatedAt?: number;
}

export interface ExtendedDesiredMcp extends MachineSyncDesiredMcp {
  originalName?: string | null;
  oauthProxied?: boolean;
}

interface SyncManifest {
  skillSlugs: string[];
  mcpNames: string[];
  skillHashes?: Record<string, string>;
}

type SymlinkFn = (target: string, path: string, type?: 'dir' | 'file' | 'junction') => void;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

function isSymlinkPermissionError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === 'EPERM' || code === 'EACCES';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function isValidSkillSlug(slug: string): boolean {
  if (!slug || slug === '.' || slug === '..') return false;
  if (slug.includes('/') || slug.includes('\\') || slug.includes('\0')) return false;
  return true;
}

function sanitizeRelativeSkillPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null;
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || WINDOWS_DRIVE_RE.test(normalized)) return null;
  const parts = normalized.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return parts.join('/');
}

function hashSkillFiles(files: readonly SkillFileEntry[]): string {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of sorted) {
    hash.update(file.path);
    hash.update('\0');
    hash.update(file.content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function isEmptyDir(dirPath: string): boolean {
  try {
    return readdirSync(dirPath).length === 0;
  } catch {
    return false;
  }
}

function removeStaleFilesInDir(dirPath: string, keepRelPaths: ReadonlySet<string>): void {
  const walk = (currentDir: string): boolean => {
    let entries: Dirent[];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return false;
    }
    let hasKept = false;
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const rel = relative(dirPath, fullPath).split(sep).join('/');
      if (entry.isDirectory()) {
        const subHasKept = walk(fullPath);
        if (!subHasKept) {
          rmSync(fullPath, { recursive: true, force: true });
        } else {
          hasKept = true;
        }
      } else if (entry.isSymbolicLink()) {
        unlinkSync(fullPath);
      } else if (keepRelPaths.has(rel)) {
        hasKept = true;
      } else {
        unlinkSync(fullPath);
      }
    }
    return hasKept;
  };
  walk(dirPath);
}

function ensureRealDirectory(targetDir: string): void {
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
    unlinkSync(targetDir);
    mkdirSync(targetDir, { recursive: true });
    return;
  }
  if (!st.isDirectory()) {
    throw new Error(`skill path exists and is not a directory: ${targetDir}`);
  }
}

function materializeSkillDirectory(
  targetDir: string,
  files: readonly SkillFileEntry[],
  warnings: string[],
  warningPrefix: string,
): SkillFileEntry[] {
  ensureRealDirectory(targetDir);
  const rootResolved = resolve(targetDir);
  const sanitizedFiles: SkillFileEntry[] = [];
  const keepRelPaths = new Set<string>();

  for (const file of files) {
    const safeRel = sanitizeRelativeSkillPath(file.path);
    if (!safeRel) {
      warnings.push(`${warningPrefix}: ignored unsafe skill file path "${file.path}"`);
      continue;
    }
    const destPath = resolve(rootResolved, safeRel);
    if (!destPath.startsWith(`${rootResolved}${sep}`)) {
      warnings.push(`${warningPrefix}: ignored escaping skill file path "${file.path}"`);
      continue;
    }
    writeFileIfChanged(destPath, file.content);
    keepRelPaths.add(safeRel);
    sanitizedFiles.push({ path: safeRel, content: file.content });
  }

  removeStaleFilesInDir(rootResolved, keepRelPaths);
  return sanitizedFiles;
}

function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function projectSkillToHarnessTarget(opts: {
  canonicalDir: string;
  targetPath: string;
  files: readonly SkillFileEntry[];
  wasManaged: boolean;
  symlinkFn: SymlinkFn;
  warnings: string[];
  warningPrefix: string;
}): void {
  const { canonicalDir, targetPath, files, wasManaged, symlinkFn, warnings, warningPrefix } = opts;
  const canonicalReal = safeRealpath(canonicalDir) ?? resolve(canonicalDir);

  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  if (st !== null) {
    if (st.isSymbolicLink()) {
      const targetReal = safeRealpath(targetPath);
      if (targetReal !== null && targetReal === canonicalReal) {
        return;
      }
      unlinkSync(targetPath);
    } else if (st.isDirectory()) {
      const canMigrate =
        wasManaged || isEmptyDir(targetPath) || existsSync(join(targetPath, 'SKILL.md'));
      if (!canMigrate) {
        throw new Error(`skill path exists and is not a Cairn-managed directory: ${targetPath}`);
      }
      rmSync(targetPath, { recursive: true, force: true });
    } else {
      throw new Error(`skill path exists and is not a directory: ${targetPath}`);
    }
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  try {
    symlinkFn(canonicalDir, targetPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (isSymlinkPermissionError(err)) {
      materializeSkillDirectory(targetPath, files, warnings, warningPrefix);
      return;
    }
    throw err;
  }
}

function removeProjectedOrCanonicalSkill(targetPath: string, allowDirectoryDelete: boolean): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    unlinkSync(targetPath);
    return;
  }
  if (st.isDirectory()) {
    if (allowDirectoryDelete) {
      rmSync(targetPath, { recursive: true, force: true });
    }
    return;
  }
}

function toStringRecord(val: unknown): Record<string, string> | undefined {
  if (!isPlainObject(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function getSkillDirsForHarness(
  harness: HarnessRuntime,
  loc: { skillDirs: readonly string[] },
): string[] {
  const dirs = [...loc.skillDirs];
  if (harness === 'antigravity' && !dirs.includes('~/.gemini/skills')) {
    dirs.push('~/.gemini/skills');
  }
  return dirs;
}

function getMcpConfigPathsForHarness(
  harness: HarnessRuntime,
  loc: { mcpConfigPaths: readonly OarHarnessMcpConfigLocation[] },
): OarHarnessMcpConfigLocation[] {
  const paths = [...loc.mcpConfigPaths];
  if (harness === 'opencode') {
    const extras: OarHarnessMcpConfigLocation[] = [
      { path: '~/.config/opencode/opencode.jsonc', format: 'opencode-json', scope: 'global' },
      { path: 'opencode.jsonc', format: 'opencode-json', scope: 'project' },
    ];
    for (const extra of extras) {
      if (!paths.some((p) => p.path === extra.path)) {
        const jsonPath = extra.path.replace(/\.jsonc$/, '.json');
        const idx = paths.findIndex((p) => p.path === jsonPath);
        if (idx >= 0) {
          paths.splice(idx, 0, extra);
        } else {
          paths.push(extra);
        }
      }
    }
  }
  return paths;
}

function isHarnessPresent(
  harness: HarnessRuntime,
  loc: {
    skillDirs: readonly string[];
    mcpConfigPaths: readonly OarHarnessMcpConfigLocation[];
  },
  homeDir: string,
  projectDir?: string,
): boolean {
  const configRoot = join(homeDir, '.config');
  for (const rawDir of getSkillDirsForHarness(harness, loc)) {
    const expanded = expandConfigPath(rawDir, homeDir, projectDir);
    if (!expanded) continue;
    if (existsSync(expanded)) return true;
    if (rawDir.startsWith('~/')) {
      const parent = dirname(expanded);
      if (parent !== homeDir && parent !== configRoot && existsSync(parent)) return true;
    }
  }
  for (const cfg of getMcpConfigPathsForHarness(harness, loc)) {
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

function resolveCliEntryPath(explicit?: string): string {
  if (explicit && explicit.trim() !== '') return explicit;
  const selfPath = fileURLToPath(import.meta.url);
  if (basename(selfPath) === 'cli.mjs') {
    return safeRealpath(selfPath) ?? selfPath;
  }
  const argv1 = process.argv[1];
  if (argv1) {
    const realArgv1 = safeRealpath(argv1) ?? resolve(argv1);
    if (basename(realArgv1) === 'cli.mjs' && existsSync(realArgv1)) {
      return realArgv1;
    }
  }
  const distCandidate = resolve(dirname(selfPath), '../dist/cli.mjs');
  return safeRealpath(distCandidate) ?? distCandidate;
}

function extractTomlMcpServerHeaderName(headerLine: string): string | null {
  const trimmed = headerLine.trim();
  if (!trimmed.startsWith('[')) return null;
  try {
    const probed = parseToml(`${trimmed}\n__cairn_probe = 1`);
    if (!isPlainObject(probed) || !isPlainObject(probed.mcp_servers)) return null;
    const keys = Object.keys(probed.mcp_servers);
    return keys.length === 1 ? (keys[0] ?? null) : null;
  } catch {
    return null;
  }
}

function updateMultilineDelimiterState(line: string, state: { quote: '"""' | "'''" | null }): void {
  let i = 0;
  while (i < line.length) {
    if (state.quote !== null) {
      if (state.quote === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(state.quote, i)) {
        state.quote = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (line[i] === '#') break;
    if (line.startsWith('"""', i)) {
      state.quote = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.quote = "'''";
      i += 3;
      continue;
    }
    if (line[i] === '"' || line[i] === "'") {
      const q = line[i];
      i += 1;
      while (i < line.length) {
        if (q === '"' && line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
}

function stripTomlMcpSections(existingText: string, removeNames: ReadonlySet<string>): string {
  if (existingText.trim() === '') return '';
  const keptLines: string[] = [];
  let skipSection = false;
  const multilineState: { quote: '"""' | "'''" | null } = { quote: null };

  for (const line of existingText.split(/\r?\n/)) {
    if (multilineState.quote === null) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) {
        const mcpServerName = extractTomlMcpServerHeaderName(trimmed);
        if (mcpServerName !== null) {
          skipSection = removeNames.has(mcpServerName);
        } else {
          skipSection = false;
        }
        if (!skipSection) keptLines.push(line);
        updateMultilineDelimiterState(line, multilineState);
        continue;
      }
    }
    if (!skipSection) keptLines.push(line);
    updateMultilineDelimiterState(line, multilineState);
  }

  return keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function serializeTomlMcpSection(name: string, entry: ExtendedDesiredMcp): string {
  const payload: Record<string, unknown> = {};
  if (entry.transport === 'stdio' && entry.command) {
    payload.command = entry.command;
    if (entry.args && entry.args.length > 0) {
      payload.args = [...entry.args];
    }
    payload.enabled = true;
    if (entry.env && Object.keys(entry.env).length > 0) {
      payload.env = { ...entry.env };
    }
  } else if (entry.url) {
    payload.url = entry.url;
    payload.enabled = true;
    if (entry.headers && Object.keys(entry.headers).length > 0) {
      payload.http_headers = { ...entry.headers };
    }
  }
  return stringifyToml({ mcp_servers: { [name]: payload } }).trimEnd();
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
      ...(isPlainObject(parsed.skillHashes)
        ? { skillHashes: toStringRecord(parsed.skillHashes) }
        : {}),
    };
  } catch {
    return { skillSlugs: [], mcpNames: [] };
  }
}

function writeManifest(homeDir: string, manifest: SyncManifest): void {
  const path = join(homeDir, '.cairn', 'cairn-sync-manifest.json');
  writeFileIfChanged(path, JSON.stringify(manifest, null, 2));
}

function collectSkillFiles(skillDir: string): {
  files: SkillFileEntry[];
  updatedAt: number;
  contentHash: string;
} {
  const rootReal = safeRealpath(skillDir) ?? resolve(skillDir);
  const files: SkillFileEntry[] = [];
  let maxMtimeMs = 0;

  try {
    maxMtimeMs = Math.max(maxMtimeMs, Math.floor(statSync(rootReal).mtimeMs));
  } catch {}

  const walk = (currentDir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const fullPath = join(currentDir, entry.name);
      const real = safeRealpath(fullPath);
      if (real === null) continue;
      if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) continue;
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(real);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(real);
        continue;
      }
      if (!st.isFile()) continue;
      if (st.size > MAX_SKILL_FILE_BYTES) continue;
      let buf: Buffer;
      try {
        buf = readFileSync(real);
      } catch {
        continue;
      }
      if (buf.length > MAX_SKILL_FILE_BYTES || buf.includes(0)) continue;
      const relPath = relative(rootReal, real).split(sep).join('/');
      if (!relPath) continue;
      files.push({ path: relPath, content: buf.toString('utf8') });
      maxMtimeMs = Math.max(maxMtimeMs, Math.floor(st.mtimeMs));
    }
  };

  walk(rootReal);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    updatedAt: maxMtimeMs,
    contentHash: hashSkillFiles(files),
  };
}

function scanSkillRootForDiscovery(opts: {
  dir: string;
  harness: string;
  scope: 'global' | 'project';
  managedSkills: ReadonlySet<string>;
  managedSkillHashes: Readonly<Record<string, string>> | undefined;
  seenSkills: Set<string>;
  skills: ExtendedDiscoveredSkill[];
}): void {
  let entries: string[] = [];
  try {
    entries = readdirSync(opts.dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!isValidSkillSlug(entry) || opts.seenSkills.has(entry)) continue;
    const skillDir = join(opts.dir, entry);
    const skillMd = join(skillDir, 'SKILL.md');
    let content: string;
    try {
      if (!existsSync(skillMd)) continue;
      const st = statSync(skillMd);
      if (!st.isFile() || st.size > MAX_SKILL_FILE_BYTES) continue;
      const buf = readFileSync(skillMd);
      if (buf.includes(0)) continue;
      content = buf.toString('utf8');
    } catch {
      continue;
    }

    const collected = collectSkillFiles(skillDir);
    if (opts.managedSkills.has(entry)) {
      const recordedHash = opts.managedSkillHashes?.[entry];
      if (!recordedHash || recordedHash === collected.contentHash) {
        continue;
      }
    }

    const fm = parseSharedSkillFrontmatter(content);
    const name = fm.name ?? entry;
    opts.seenSkills.add(entry);
    opts.skills.push({
      slug: entry,
      name,
      ...(fm.description ? { description: fm.description } : {}),
      harness: opts.harness,
      path: skillMd,
      content,
      scope: opts.scope,
      files: collected.files,
      updatedAt: collected.updatedAt,
    });
  }
}

export async function discoverLocalSkillsAndMcp(
  opts: { homeDir?: string; projectDir?: string; harnesses?: readonly HarnessRuntime[] } = {},
): Promise<{ skills: ExtendedDiscoveredSkill[]; mcpServers: MachineDiscoveredMcp[] }> {
  const homeDir = opts.homeDir ?? homedir();
  const harnesses =
    opts.harnesses ?? (Object.keys(OAR_HARNESS_CONFIG_LOCATIONS) as HarnessRuntime[]);
  const manifest = readManifest(homeDir);
  const managedSkills = new Set(manifest.skillSlugs);
  const managedMcp = new Set(manifest.mcpNames);

  const skills: ExtendedDiscoveredSkill[] = [];
  const seenSkills = new Set<string>();
  const mcpServers: MachineDiscoveredMcp[] = [];
  const seenMcp = new Set<string>();

  const canonicalSkillRoot = expandConfigPath(CANONICAL_GLOBAL_SKILL_DIR, homeDir);
  if (canonicalSkillRoot) {
    scanSkillRootForDiscovery({
      dir: canonicalSkillRoot,
      harness: 'shared',
      scope: 'global',
      managedSkills,
      managedSkillHashes: manifest.skillHashes,
      seenSkills,
      skills,
    });
  }

  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;

    for (const rawDir of getSkillDirsForHarness(harness, loc)) {
      const dir = expandConfigPath(rawDir, homeDir, opts.projectDir);
      if (!dir) continue;
      if (canonicalSkillRoot && resolve(dir) === resolve(canonicalSkillRoot)) continue;
      const scope = rawDir.startsWith('~/') ? 'global' : 'project';
      scanSkillRootForDiscovery({
        dir,
        harness,
        scope,
        managedSkills,
        managedSkillHashes: manifest.skillHashes,
        seenSkills,
        skills,
      });
    }

    for (const cfg of getMcpConfigPathsForHarness(harness, loc)) {
      const filePath = expandConfigPath(cfg.path, homeDir, opts.projectDir);
      if (!filePath) continue;
      let rawText = '';
      try {
        rawText = readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }
      if (cfg.format === 'toml-mcp_servers') {
        let parsedToml: Record<string, unknown>;
        try {
          parsedToml = parseToml(rawText) as Record<string, unknown>;
        } catch {
          continue;
        }
        const servers = parsedToml.mcp_servers;
        if (!isPlainObject(servers)) continue;
        for (const [name, rawVal] of Object.entries(servers)) {
          if (!isPlainObject(rawVal)) continue;
          if (rawVal.enabled === false) continue;
          if (managedMcp.has(name) || seenMcp.has(name)) continue;
          const cmd = typeof rawVal.command === 'string' ? rawVal.command : undefined;
          const url = typeof rawVal.url === 'string' ? rawVal.url : undefined;
          if (!cmd && !url) continue;
          const env = toStringRecord(rawVal.env);
          const headers = toStringRecord(rawVal.http_headers ?? rawVal.headers);
          seenMcp.add(name);
          mcpServers.push({
            name,
            transport: cmd ? 'stdio' : 'http',
            ...(cmd ? { command: cmd } : {}),
            ...(Array.isArray(rawVal.args) ? { args: rawVal.args.map(String) } : {}),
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

      if (cfg.format === 'opencode-json') {
        const errors: JsoncParseError[] = [];
        const parsedJsonc = parseJsonc(rawText, errors, { allowTrailingComma: true });
        if (errors.length > 0 || !isPlainObject(parsedJsonc)) continue;
        const serversObj = parsedJsonc.mcp;
        if (!isPlainObject(serversObj)) continue;
        for (const [name, rawEntry] of Object.entries(serversObj)) {
          if (managedMcp.has(name) || seenMcp.has(name)) continue;
          if (!isPlainObject(rawEntry)) continue;
          if (rawEntry.enabled === false) continue;
          const cmdArr = Array.isArray(rawEntry.command) ? rawEntry.command.map(String) : null;
          const url = typeof rawEntry.url === 'string' ? rawEntry.url : undefined;
          if (!cmdArr && !url) continue;
          const env = toStringRecord(rawEntry.environment ?? rawEntry.env);
          const headers = toStringRecord(rawEntry.headers);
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
        }
        continue;
      }

      let parsedJson: Record<string, unknown>;
      try {
        parsedJson = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        continue;
      }
      const serversObj = parsedJson.mcpServers;
      if (!isPlainObject(serversObj)) continue;
      for (const [name, rawEntry] of Object.entries(serversObj)) {
        if (managedMcp.has(name) || seenMcp.has(name)) continue;
        if (!isPlainObject(rawEntry)) continue;
        const cmd = typeof rawEntry.command === 'string' ? rawEntry.command : undefined;
        const url = typeof rawEntry.url === 'string' ? rawEntry.url : undefined;
        if (!cmd && !url) continue;
        const env = toStringRecord(rawEntry.env);
        const headers = toStringRecord(rawEntry.headers);
        seenMcp.add(name);
        mcpServers.push({
          name,
          transport: cmd ? 'stdio' : 'http',
          ...(cmd ? { command: cmd } : {}),
          ...(Array.isArray(rawEntry.args) ? { args: rawEntry.args.map(String) } : {}),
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

  return { skills, mcpServers };
}

function isAllowedOnMachine(machineIds: string[] | null | undefined, machineId: string): boolean {
  if (!machineIds || machineIds.length === 0) return true;
  return machineIds.includes(machineId);
}

function resolveEffectiveMcpEntry(
  mcp: ExtendedDesiredMcp,
  cliEntryPath: string,
): ExtendedDesiredMcp {
  if (mcp.oauthProxied === true) {
    return {
      ...mcp,
      transport: 'stdio',
      command: process.execPath,
      args: [cliEntryPath, 'mcp-proxy', mcp.slug],
      env: undefined,
      headers: undefined,
      url: null,
    };
  }
  return mcp;
}

function formatOpenCodeMcpEntry(m: ExtendedDesiredMcp): Record<string, unknown> {
  if (m.transport === 'stdio' && m.command) {
    return {
      type: 'local',
      command: [m.command, ...(m.args ?? [])],
      ...(m.env && Object.keys(m.env).length > 0 ? { environment: m.env } : {}),
      enabled: true,
    };
  }
  return {
    type: 'remote',
    url: m.url,
    ...(m.headers && Object.keys(m.headers).length > 0 ? { headers: m.headers } : {}),
    enabled: true,
  };
}

function formatJsonMcpServersEntry(
  harness: HarnessRuntime,
  m: ExtendedDesiredMcp,
): Record<string, unknown> {
  if (m.transport === 'stdio' && m.command) {
    return {
      command: m.command,
      args: m.args ?? [],
      ...(m.env && Object.keys(m.env).length > 0 ? { env: m.env } : {}),
    };
  }
  return {
    ...(harness === 'claude' ? { type: 'http' } : {}),
    url: m.url,
    ...(m.headers && Object.keys(m.headers).length > 0 ? { headers: m.headers } : {}),
  };
}

function updateOpenCodeJsoncFile(opts: {
  filePath: string;
  createIfMissing: boolean;
  staleNames: readonly string[];
  entries: ReadonlyArray<{ key: string; value: Record<string, unknown> }>;
}): void {
  const exists = existsSync(opts.filePath);
  if (!exists && !opts.createIfMissing) return;
  let text = exists ? readFileSync(opts.filePath, 'utf8') : '{\n}\n';
  const errors: JsoncParseError[] = [];
  const parsed = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isPlainObject(parsed)) {
    throw new Error(`invalid JSONC in ${opts.filePath}`);
  }
  const existingMcp = isPlainObject(parsed.mcp) ? parsed.mcp : {};
  const formattingOptions: FormattingOptions = {
    tabSize: 2,
    insertSpaces: true,
    eol: '\n',
  };
  let modified = false;

  for (const stale of opts.staleNames) {
    if (stale in existingMcp) {
      const edits = modifyJsonc(text, ['mcp', stale], undefined, { formattingOptions });
      if (edits.length > 0) {
        text = applyEdits(text, edits);
        modified = true;
      }
    }
  }
  for (const { key, value } of opts.entries) {
    const edits = modifyJsonc(text, ['mcp', key], value, { formattingOptions });
    if (edits.length > 0) {
      text = applyEdits(text, edits);
      modified = true;
    }
  }

  if (!exists || modified) {
    writeFileIfChanged(opts.filePath, text.endsWith('\n') ? text : `${text}\n`);
  }
}

export async function convergeSkillsAndMcp(opts: {
  homeDir?: string;
  projectDir?: string;
  machineId: string;
  skills: readonly ExtendedDesiredSkill[];
  mcpServers: readonly ExtendedDesiredMcp[];
  harnesses?: readonly HarnessRuntime[];
  cliEntryPath?: string;
  symlinkSync?: SymlinkFn;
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
  const prevManagedSkillSet = new Set(prevManifest.skillSlugs);
  const warnings: string[] = [];
  const symlinkFn: SymlinkFn =
    opts.symlinkSync ?? ((target, path, type) => symlinkSync(target, path, type));
  const cliEntryPath = resolveCliEntryPath(opts.cliEntryPath);

  const activeSkills = opts.skills.filter(
    (s) => s.enabled && isAllowedOnMachine(s.machineIds, opts.machineId),
  );
  const activeSkillSlugs = new Set(activeSkills.map((s) => s.slug));
  const staleSkillSlugs = prevManifest.skillSlugs.filter((slug) => !activeSkillSlugs.has(slug));

  const presentHarnesses = harnesses.filter((harness) => {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    return Boolean(loc && isHarnessPresent(harness, loc, homeDir, opts.projectDir));
  });

  const canonicalRoot = expandConfigPath(CANONICAL_GLOBAL_SKILL_DIR, homeDir);
  const materializedSkills = new Map<string, SkillFileEntry[]>();
  const skillHashes: Record<string, string> = {};

  if (canonicalRoot && (activeSkills.length > 0 || staleSkillSlugs.length > 0)) {
    for (const stale of staleSkillSlugs) {
      if (!isValidSkillSlug(stale)) continue;
      const staleCanonicalDir = join(canonicalRoot, stale);
      try {
        removeProjectedOrCanonicalSkill(staleCanonicalDir, true);
      } catch (err) {
        warnings.push(`canonical remove ${stale}: ${errorMessage(err)}`);
      }
    }

    for (const sk of activeSkills) {
      if (!isValidSkillSlug(sk.slug)) {
        warnings.push(`canonical skill ${sk.slug}: invalid skill slug`);
        continue;
      }
      const rawFiles: readonly SkillFileEntry[] =
        sk.files && sk.files.length > 0 ? sk.files : [{ path: 'SKILL.md', content: sk.content }];
      const canonicalSkillDir = join(canonicalRoot, sk.slug);
      try {
        const writtenFiles = materializeSkillDirectory(
          canonicalSkillDir,
          rawFiles,
          warnings,
          `canonical skill ${sk.slug}`,
        );
        materializedSkills.set(sk.slug, writtenFiles);
        skillHashes[sk.slug] = hashSkillFiles(writtenFiles);
      } catch (err) {
        warnings.push(`canonical skill ${sk.slug}: ${errorMessage(err)}`);
      }
    }

    const canonicalRootReal = safeRealpath(canonicalRoot) ?? resolve(canonicalRoot);
    for (const harness of presentHarnesses) {
      const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
      if (!loc) continue;
      for (const rawDir of getSkillDirsForHarness(harness, loc)) {
        if (!rawDir.startsWith('~/')) continue;
        const rootDir = expandConfigPath(rawDir, homeDir, opts.projectDir);
        if (!rootDir) continue;
        if (resolve(rootDir) === resolve(canonicalRoot)) continue;
        const rootDirReal = safeRealpath(rootDir);
        if (rootDirReal !== null && rootDirReal === canonicalRootReal) continue;

        for (const stale of staleSkillSlugs) {
          if (!isValidSkillSlug(stale)) continue;
          const stalePath = join(rootDir, stale);
          try {
            removeProjectedOrCanonicalSkill(stalePath, true);
          } catch (err) {
            warnings.push(`${harness} remove ${stale}: ${errorMessage(err)}`);
          }
        }

        for (const sk of activeSkills) {
          const filesForSkill = materializedSkills.get(sk.slug);
          if (!filesForSkill) continue;
          const canonicalSkillDir = join(canonicalRoot, sk.slug);
          const targetPath = join(rootDir, sk.slug);
          try {
            projectSkillToHarnessTarget({
              canonicalDir: canonicalSkillDir,
              targetPath,
              files: filesForSkill,
              wasManaged: prevManagedSkillSet.has(sk.slug),
              symlinkFn,
              warnings,
              warningPrefix: `${harness} skill ${sk.slug}`,
            });
          } catch (err) {
            warnings.push(`${harness} skill ${sk.slug}: ${errorMessage(err)}`);
          }
        }
      }
    }
  }

  const availability: MachineConnectorAvailabilityReport[] = [];
  const activeMcp: ExtendedDesiredMcp[] = [];
  for (const rawMcp of opts.mcpServers) {
    if (!rawMcp.enabled || !isAllowedOnMachine(rawMcp.machineIds, opts.machineId)) continue;
    const mcp = resolveEffectiveMcpEntry(rawMcp, cliEntryPath);
    if (rawMcp.oauthProxied === true) {
      availability.push({ connectorId: rawMcp.id, available: true, reason: null });
    } else if (mcp.transport === 'stdio') {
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

  const activeMcpAllKeys = new Set<string>();
  for (const m of activeMcp) {
    activeMcpAllKeys.add(m.slug);
    if (m.originalName && m.originalName.trim() !== '') {
      activeMcpAllKeys.add(m.originalName);
    }
  }
  const staleMcpNames = prevManifest.mcpNames.filter((n) => !activeMcpAllKeys.has(n));

  for (const harness of presentHarnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;
    const mcpConfigs = getMcpConfigPathsForHarness(harness, loc);

    if (harness === 'opencode') {
      for (const scope of ['global', 'project'] as const) {
        const scopedConfigs = mcpConfigs.filter((c) => c.scope === scope);
        if (scopedConfigs.length === 0) continue;
        const scopedMcp = activeMcp.filter((m) => m.scope === scope);
        if (scopedMcp.length === 0 && staleMcpNames.length === 0) continue;

        const jsoncCfg = scopedConfigs.find((c) => c.path.endsWith('.jsonc'));
        const jsonCfg = scopedConfigs.find((c) => c.path.endsWith('.json'));
        const jsoncPath = jsoncCfg
          ? expandConfigPath(jsoncCfg.path, homeDir, opts.projectDir)
          : null;
        const jsonPath = jsonCfg ? expandConfigPath(jsonCfg.path, homeDir, opts.projectDir) : null;
        const useJsonc = jsoncPath !== null && existsSync(jsoncPath);
        const primaryPath = useJsonc ? jsoncPath : jsonPath;
        const secondaryPath = useJsonc ? jsonPath : null;

        if (primaryPath) {
          try {
            updateOpenCodeJsoncFile({
              filePath: primaryPath,
              createIfMissing: scopedMcp.length > 0,
              staleNames: staleMcpNames,
              entries: scopedMcp.map((m) => ({
                key: m.slug,
                value: formatOpenCodeMcpEntry(m),
              })),
            });
          } catch (err) {
            warnings.push(`${harness} mcp ${primaryPath}: ${errorMessage(err)}`);
          }
        }
        if (secondaryPath && existsSync(secondaryPath) && staleMcpNames.length > 0) {
          try {
            updateOpenCodeJsoncFile({
              filePath: secondaryPath,
              createIfMissing: false,
              staleNames: staleMcpNames,
              entries: [],
            });
          } catch (err) {
            warnings.push(`${harness} mcp ${secondaryPath}: ${errorMessage(err)}`);
          }
        }
      }
      continue;
    }

    for (const cfg of mcpConfigs) {
      const filePath = expandConfigPath(cfg.path, homeDir, opts.projectDir);
      if (!filePath) continue;
      const scopedMcp = activeMcp.filter((m) => m.scope === cfg.scope);
      if (scopedMcp.length === 0 && staleMcpNames.length === 0) continue;

      try {
        if (cfg.format === 'toml-mcp_servers') {
          const existingText = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
          if (existingText.trim() !== '') {
            parseToml(existingText);
          }
          const codexKey = (m: ExtendedDesiredMcp): string =>
            m.originalName && m.originalName.trim() !== '' ? m.originalName : m.slug;
          const removeNames = new Set([
            ...prevManifest.mcpNames,
            ...scopedMcp.map(codexKey),
            ...scopedMcp.map((m) => m.slug),
          ]);
          const kept = stripTomlMcpSections(existingText, removeNames);
          const sections = scopedMcp.map((m) => serializeTomlMcpSection(codexKey(m), m));
          const combined = [kept, ...sections].filter(Boolean).join('\n\n');
          const nextText = combined ? `${combined}\n` : '';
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
        const currentMap = isPlainObject(parsed.mcpServers) ? { ...parsed.mcpServers } : {};
        for (const stale of staleMcpNames) {
          delete currentMap[stale];
        }
        for (const m of scopedMcp) {
          currentMap[m.slug] = formatJsonMcpServersEntry(harness, m);
        }
        parsed.mcpServers = currentMap;
        writeFileIfChanged(filePath, JSON.stringify(parsed, null, 2));
      } catch (err) {
        warnings.push(`${harness} mcp ${filePath}: ${errorMessage(err)}`);
      }
    }
  }

  writeManifest(homeDir, {
    skillSlugs: activeSkills.map((s) => s.slug),
    mcpNames: [...activeMcpAllKeys],
    skillHashes,
  });

  return {
    availability,
    syncedSkillsCount: activeSkills.length,
    syncedMcpCount: activeMcp.length,
    warnings,
  };
}

function fingerprintSkillRoot(rootDir: string, entries: string[]): void {
  if (!existsSync(rootDir)) return;
  let children: string[];
  try {
    children = readdirSync(rootDir);
  } catch {
    return;
  }
  for (const child of children) {
    if (child === '.git') continue;
    const childPath = join(rootDir, child);
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(childPath);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) {
      let target = '';
      try {
        target = readlinkSync(childPath);
      } catch {}
      entries.push(`sym:${childPath}->${target}:${Math.floor(lst.mtimeMs)}`);
    }
    const walk = (dirPath: string): void => {
      let dirents: Dirent[];
      try {
        dirents = readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (d.name === '.git') continue;
        const full = join(dirPath, d.name);
        let st: ReturnType<typeof statSync>;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          entries.push(`f:${full}:${st.size}:${Math.floor(st.mtimeMs)}`);
        }
      }
    };
    try {
      if (statSync(childPath).isDirectory()) walk(childPath);
    } catch {}
  }
}

export function computeLocalSkillsMcpFingerprint(
  opts: { homeDir?: string; projectDir?: string; harnesses?: readonly HarnessRuntime[] } = {},
): string {
  const homeDir = opts.homeDir ?? homedir();
  const harnesses =
    opts.harnesses ?? (Object.keys(OAR_HARNESS_CONFIG_LOCATIONS) as HarnessRuntime[]);
  const entries: string[] = [];
  const scannedDirs = new Set<string>();

  const canonicalRoot = expandConfigPath(CANONICAL_GLOBAL_SKILL_DIR, homeDir);
  if (canonicalRoot) {
    scannedDirs.add(resolve(canonicalRoot));
    fingerprintSkillRoot(canonicalRoot, entries);
  }

  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc || !isHarnessPresent(harness, loc, homeDir, opts.projectDir)) continue;

    for (const rawDir of getSkillDirsForHarness(harness, loc)) {
      if (!rawDir.startsWith('~/')) continue;
      const dir = expandConfigPath(rawDir, homeDir, opts.projectDir);
      if (!dir) continue;
      const resolved = resolve(dir);
      if (scannedDirs.has(resolved)) continue;
      scannedDirs.add(resolved);
      fingerprintSkillRoot(dir, entries);
    }

    for (const cfg of getMcpConfigPathsForHarness(harness, loc)) {
      const filePath = expandConfigPath(cfg.path, homeDir, opts.projectDir);
      if (!filePath) continue;
      const resolved = resolve(filePath);
      if (scannedDirs.has(resolved)) continue;
      scannedDirs.add(resolved);
      try {
        const st = statSync(filePath);
        entries.push(`mcp:${filePath}:${st.size}:${Math.floor(st.mtimeMs)}`);
      } catch {
        entries.push(`mcp:${filePath}:missing`);
      }
    }
  }

  entries.sort();
  const hash = createHash('sha256');
  for (const line of entries) {
    hash.update(line);
    hash.update('\n');
  }
  return hash.digest('hex');
}
