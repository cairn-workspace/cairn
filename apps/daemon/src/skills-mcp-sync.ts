import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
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
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accountDirFor,
  CANONICAL_GLOBAL_INSTRUCTIONS_PATH,
  CANONICAL_GLOBAL_SKILL_DIR,
  ensureAccountInheritedSurfaceLinks,
  HOME_GLOBAL_INSTRUCTIONS_PATH,
  OAR_HARNESS_CONFIG_LOCATIONS,
  type OarHarnessMcpConfigLocation,
} from '@cairn/oar-runtime';
import {
  type GlobalInstructionsSyncStatus,
  type HarnessRuntime,
  type MachineConnectorAvailabilityReport,
  type MachineDesiredGlobalInstructions,
  type MachineDiscoveredMcp,
  type MachineDiscoveredSkill,
  type MachineGlobalInstructionsReport,
  type MachineSyncDesiredMcp,
  type MachineSyncDesiredSkill,
  type MachineSyncSkillFile,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarRunnerAccountVendor,
} from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { parseSkillFrontmatter as parseSharedSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import {
  applyEdits,
  type FormattingOptions,
  type ParseError as JsoncParseError,
  modify as modifyJsonc,
  parse as parseJsonc,
} from 'jsonc-parser/lib/esm/main.js';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

export { CANONICAL_GLOBAL_SKILL_DIR };

const MAX_SKILL_FILE_BYTES = 262_144;
const MAX_GLOBAL_INSTRUCTIONS_BYTES = 512_000;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

export type SkillFileEntry = MachineSyncSkillFile;
export type ExtendedDiscoveredSkill = MachineDiscoveredSkill;
export type ExtendedDesiredSkill = MachineSyncDesiredSkill;
export type ExtendedDesiredMcp = MachineSyncDesiredMcp;

interface SyncManifest {
  skillSlugs: string[];
  mcpNames: string[];
  skillHashes?: Record<string, string>;
  globalInstructionsBaseHash?: string;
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

function writeFileIfChanged(filePath: string, content: string, mode?: number): void {
  if (readExistingUtf8(filePath) === content) {
    if (mode !== undefined) {
      try {
        chmodSync(filePath, mode);
      } catch {}
    }
    return;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
  if (mode !== undefined) {
    try {
      chmodSync(filePath, mode);
    } catch {}
  }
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
    if (file.executable === true) {
      hash.update('x\0');
    }
  }
  return hash.digest('hex');
}

function sha256Text(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function toDisplayPath(fullPath: string, homeDir: string): string {
  const resolved = resolve(fullPath);
  const homeResolved = resolve(homeDir);
  if (resolved === homeResolved) return '~';
  if (resolved.startsWith(`${homeResolved}${sep}`)) {
    return `~/${relative(homeResolved, resolved).split(sep).join('/')}`;
  }
  return fullPath;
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
    if (process.platform !== 'win32') {
      const wantExec = file.executable === true;
      try {
        const curExec = (statSync(destPath).mode & 0o111) !== 0;
        if (curExec !== wantExec) {
          chmodSync(destPath, wantExec ? 0o755 : 0o644);
        }
      } catch {}
    }
    keepRelPaths.add(safeRel);
    sanitizedFiles.push(
      file.executable === true
        ? { path: safeRel, content: file.content, executable: true }
        : { path: safeRel, content: file.content },
    );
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

function sameFsPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function probeSymlinkSupport(homeDir: string, symlinkFn: SymlinkFn): boolean {
  const probeDir = join(homeDir, '.cairn');
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const targetFile = join(probeDir, `.symlink-probe-target-${suffix}`);
  const linkFile = join(probeDir, `.symlink-probe-link-${suffix}`);
  try {
    mkdirSync(probeDir, { recursive: true });
    writeFileSync(targetFile, '', 'utf8');
    symlinkFn(targetFile, linkFile, 'file');
    return true;
  } catch (err) {
    if (isSymlinkPermissionError(err)) return false;
    return true;
  } finally {
    try {
      unlinkSync(linkFile);
    } catch {}
    try {
      unlinkSync(targetFile);
    } catch {}
  }
}

function holdsEveryFileOf(canonicalDir: string, userDir: string): boolean {
  const walk = (rel: string): boolean => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(userDir, rel), { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const entryRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!walk(entryRel)) return false;
        continue;
      }
      if (!entry.isFile()) return false;
      try {
        const mine = readFileSync(join(userDir, entryRel));
        const theirs = readFileSync(join(canonicalDir, entryRel));
        if (!mine.equals(theirs)) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  return walk('');
}

function projectSkillToHarnessTarget(opts: {
  canonicalDir: string;
  targetPath: string;
  files: readonly SkillFileEntry[];
  wasManaged: boolean;
  symlinkFn: SymlinkFn;
  canSymlink: boolean;
  warnings: string[];
  warningPrefix: string;
}): void {
  const {
    canonicalDir,
    targetPath,
    files,
    wasManaged,
    symlinkFn,
    canSymlink,
    warnings,
    warningPrefix,
  } = opts;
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
      if (canSymlink && targetReal !== null && sameFsPath(targetReal, canonicalReal)) {
        return;
      }
      unlinkSync(targetPath);
    } else if (st.isDirectory()) {
      const canMigrate =
        wasManaged || isEmptyDir(targetPath) || existsSync(join(targetPath, 'SKILL.md'));
      if (!canMigrate) {
        throw new Error(`skill path exists and is not a Cairn-managed directory: ${targetPath}`);
      }
      if (!canSymlink) {
        materializeSkillDirectory(targetPath, files, warnings, warningPrefix);
        return;
      }
      if (!isEmptyDir(targetPath) && !holdsEveryFileOf(canonicalDir, targetPath)) {
        warnings.push(`${warningPrefix}: 本机副本已并入 Cairn`);
      }
      rmSync(targetPath, { recursive: true, force: true });
    } else {
      throw new Error(`skill path exists and is not a directory: ${targetPath}`);
    }
  }

  if (!canSymlink) {
    materializeSkillDirectory(targetPath, files, warnings, warningPrefix);
    return;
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

export function removeSkillEntryInRoot(root: string, slug: string): void {
  const targetPath = resolve(root, slug);
  if (!isValidSkillSlug(slug) || !sameFsPath(dirname(targetPath), root)) {
    throw new Error(`refusing to remove skill path outside its skill root: ${targetPath}`);
  }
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
    rmSync(targetPath, { recursive: true, force: true });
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

function isHarnessPresent(
  loc: {
    skillDirs: readonly string[];
    mcpConfigPaths: readonly OarHarnessMcpConfigLocation[];
  },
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

function windowsCandidateSuffixes(command: string, env: NodeJS.ProcessEnv): string[] {
  const pathextRaw = env.PATHEXT ?? env.PathExt ?? '.COM;.EXE;.BAT;.CMD';
  const rawExts = pathextRaw
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const suffixes = new Set<string>(['']);
  for (const ext of rawExts) {
    const dotted = ext.startsWith('.') ? ext : `.${ext}`;
    suffixes.add(dotted);
    suffixes.add(dotted.toLowerCase());
    suffixes.add(dotted.toUpperCase());
  }
  const lower = command.toLowerCase();
  if (
    rawExts.some((ext) =>
      lower.endsWith(ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`),
    )
  ) {
    return ['', ...suffixes];
  }
  return [...suffixes];
}

function isWindowsExecutableFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function checkStdioCommandAvailable(
  command: string,
  opts?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv },
): {
  available: boolean;
  reason: string | null;
} {
  const trimmed = command.trim();
  if (!trimmed) return { available: false, reason: 'command_not_found' };
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    if (platform === 'win32') {
      for (const suffix of windowsCandidateSuffixes(trimmed, env)) {
        if (isWindowsExecutableFile(`${trimmed}${suffix}`)) {
          return { available: true, reason: null };
        }
      }
      return { available: false, reason: 'command_not_found' };
    }
    try {
      const st = statSync(trimmed);
      if (st.isFile()) return { available: true, reason: null };
    } catch {
      return { available: false, reason: 'command_not_found' };
    }
    return { available: false, reason: 'command_not_found' };
  }
  if (platform === 'win32') {
    const pathValue = env.PATH ?? env.Path ?? '';
    const pathDirs = pathValue.split(';').filter(Boolean);
    const suffixes = windowsCandidateSuffixes(trimmed, env);
    for (const dir of pathDirs) {
      for (const suffix of suffixes) {
        if (isWindowsExecutableFile(join(dir, `${trimmed}${suffix}`))) {
          return { available: true, reason: null };
        }
      }
    }
    return { available: false, reason: 'command_not_found' };
  }
  const pathDirs = (env.PATH ?? '').split(':').filter(Boolean);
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
      ...(typeof parsed.globalInstructionsBaseHash === 'string' &&
      parsed.globalInstructionsBaseHash.length > 0
        ? { globalInstructionsBaseHash: parsed.globalInstructionsBaseHash }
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
      const executable = process.platform !== 'win32' && (st.mode & 0o111) !== 0;
      files.push(
        executable
          ? { path: relPath, content: buf.toString('utf8'), executable: true }
          : { path: relPath, content: buf.toString('utf8') },
      );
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

function globalInstructionCandidates(
  homeDir: string,
  harnesses: readonly HarnessRuntime[],
): string[] {
  const rawList: string[] = [CANONICAL_GLOBAL_INSTRUCTIONS_PATH, HOME_GLOBAL_INSTRUCTIONS_PATH];
  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;
    for (const p of loc.globalInstructionPaths) {
      rawList.push(p);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawList) {
    const expanded = expandConfigPath(raw, homeDir);
    if (!expanded) continue;
    const key = resolve(expanded);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(expanded);
  }
  return out;
}

function discoverGlobalInstructionsReport(
  homeDir: string,
  harnesses: readonly HarnessRuntime[],
  baseHash: string | undefined,
): MachineGlobalInstructionsReport | null {
  for (const filePath of globalInstructionCandidates(homeDir, harnesses)) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(filePath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size === 0 || st.size > MAX_GLOBAL_INSTRUCTIONS_BYTES) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(filePath);
    } catch {
      continue;
    }
    if (buf.length === 0 || buf.length > MAX_GLOBAL_INSTRUCTIONS_BYTES || buf.includes(0)) {
      continue;
    }
    const content = buf.toString('utf8');
    if (content.length === 0) continue;
    return {
      contentHash: sha256Text(content),
      content,
      baseHash: baseHash ?? null,
      sourcePath: toDisplayPath(filePath, homeDir),
      updatedAt: Math.max(0, Math.floor(st.mtimeMs)),
    };
  }
  return null;
}

function backupGlobalInstructionFile(homeDir: string, sourceLabel: string, content: string): void {
  const backupDir = join(homeDir, '.cairn', 'backups', 'instructions');
  mkdirSync(backupDir, { recursive: true });
  const hash12 = sha256Text(content).slice(0, 12);
  const safeName = basename(sourceLabel).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'AGENTS.md';
  try {
    const existing = readdirSync(backupDir);
    if (existing.some((f) => f.endsWith(`-${safeName}-${hash12}.md`))) {
      return;
    }
  } catch {}
  const dest = join(backupDir, `${Date.now()}-${safeName}-${hash12}.md`);
  writeFileSync(dest, content, 'utf8');
}

function writeCanonicalInstructionFile(canonicalPath: string, content: string): void {
  try {
    if (lstatSync(canonicalPath).isSymbolicLink()) {
      unlinkSync(canonicalPath);
    }
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  writeFileIfChanged(canonicalPath, content);
}

function projectGlobalInstructionTarget(opts: {
  homeDir: string;
  canonicalPath: string;
  targetPath: string;
  content: string;
  symlinkFn: SymlinkFn;
  canSymlink: boolean;
}): void {
  const { homeDir, canonicalPath, targetPath, content, symlinkFn, canSymlink } = opts;
  if (sameFsPath(targetPath, canonicalPath)) return;
  const parentDir = dirname(targetPath);
  if (!existsSync(parentDir)) return;

  const canonicalReal = safeRealpath(canonicalPath) ?? resolve(canonicalPath);
  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  if (st !== null) {
    if (st.isSymbolicLink()) {
      const targetReal = safeRealpath(targetPath);
      if (canSymlink && targetReal !== null && sameFsPath(targetReal, canonicalReal)) return;
      const existingContent = readExistingUtf8(targetPath);
      if (existingContent && existingContent !== content) {
        backupGlobalInstructionFile(homeDir, targetPath, existingContent);
      }
      unlinkSync(targetPath);
    } else if (st.isFile()) {
      const existingContent = readExistingUtf8(targetPath);
      if (existingContent && existingContent !== content) {
        backupGlobalInstructionFile(homeDir, targetPath, existingContent);
      }
      if (!canSymlink) {
        writeFileIfChanged(targetPath, content);
        return;
      }
      unlinkSync(targetPath);
    } else {
      throw new Error(`instruction path exists and is not a file: ${targetPath}`);
    }
  }

  if (!canSymlink) {
    writeFileIfChanged(targetPath, content);
    return;
  }

  try {
    symlinkFn(canonicalPath, targetPath, 'file');
  } catch (err) {
    if (isSymlinkPermissionError(err)) {
      writeFileIfChanged(targetPath, content);
      return;
    }
    throw err;
  }
}

function convergeGlobalInstructions(opts: {
  homeDir: string;
  harnesses: readonly HarnessRuntime[];
  desired: MachineDesiredGlobalInstructions | null | undefined;
  prevBaseHash: string | undefined;
  symlinkFn: SymlinkFn;
  canSymlink: boolean;
  warnings: string[];
}): { status: GlobalInstructionsSyncStatus; nextBaseHash: string | undefined } {
  const { homeDir, harnesses, desired, prevBaseHash, symlinkFn, canSymlink, warnings } = opts;
  if (desired == null) {
    return { status: 'none', nextBaseHash: prevBaseHash };
  }
  const canonicalPath = expandConfigPath(CANONICAL_GLOBAL_INSTRUCTIONS_PATH, homeDir);
  if (!canonicalPath) {
    return { status: 'none', nextBaseHash: prevBaseHash };
  }

  const localGi = discoverGlobalInstructionsReport(homeDir, harnesses, prevBaseHash);
  if (localGi && localGi.contentHash !== desired.contentHash) {
    const localDirty = prevBaseHash === undefined || localGi.contentHash !== prevBaseHash;
    if (localDirty && desired.forceApply !== true) {
      warnings.push(
        `global instructions conflict: local changes at ${localGi.sourcePath ?? canonicalPath} differ from team canonical`,
      );
      return { status: 'conflict', nextBaseHash: prevBaseHash };
    }
    backupGlobalInstructionFile(homeDir, localGi.sourcePath ?? canonicalPath, localGi.content);
  }

  writeCanonicalInstructionFile(canonicalPath, desired.content);

  const projectionTargets: string[] = [];
  const homeTarget = expandConfigPath(HOME_GLOBAL_INSTRUCTIONS_PATH, homeDir);
  if (homeTarget) projectionTargets.push(homeTarget);
  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;
    for (const rawTarget of loc.globalInstructionPaths) {
      const expanded = expandConfigPath(rawTarget, homeDir);
      if (expanded) projectionTargets.push(expanded);
    }
  }
  const seenTargets = new Set<string>([resolve(canonicalPath)]);
  for (const targetPath of projectionTargets) {
    const resolved = resolve(targetPath);
    if (seenTargets.has(resolved)) continue;
    seenTargets.add(resolved);
    try {
      projectGlobalInstructionTarget({
        homeDir,
        canonicalPath,
        targetPath,
        content: desired.content,
        symlinkFn,
        canSymlink,
      });
    } catch (err) {
      warnings.push(
        `global instructions ${toDisplayPath(targetPath, homeDir)}: ${errorMessage(err)}`,
      );
    }
  }

  return { status: 'synced', nextBaseHash: desired.contentHash };
}

interface BrokenSymlinkEntry {
  absPath: string;
  displayPath: string;
}

function brokenSymlinkEntries(
  homeDir: string,
  harnesses: readonly HarnessRuntime[],
): BrokenSymlinkEntry[] {
  const byDisplay = new Map<string, string>();
  const skillRoots: string[] = [];
  const canonicalSkillRoot = expandConfigPath(CANONICAL_GLOBAL_SKILL_DIR, homeDir);
  if (canonicalSkillRoot) skillRoots.push(canonicalSkillRoot);
  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;
    for (const rawDir of loc.skillDirs) {
      if (!rawDir.startsWith('~/')) continue;
      const expanded = expandConfigPath(rawDir, homeDir);
      if (expanded) skillRoots.push(expanded);
    }
  }
  const visitedRoots = new Set<string>();
  for (const rootDir of skillRoots) {
    const key = resolve(rootDir);
    if (visitedRoots.has(key)) continue;
    visitedRoots.add(key);
    let children: string[];
    try {
      children = readdirSync(rootDir);
    } catch {
      continue;
    }
    for (const child of children) {
      const fullPath = join(rootDir, child);
      try {
        if (lstatSync(fullPath).isSymbolicLink() && !existsSync(fullPath)) {
          const display = toDisplayPath(fullPath, homeDir);
          if (!byDisplay.has(display)) byDisplay.set(display, fullPath);
        }
      } catch {}
    }
  }

  for (const candidate of globalInstructionCandidates(homeDir, harnesses)) {
    try {
      if (lstatSync(candidate).isSymbolicLink() && !existsSync(candidate)) {
        const display = toDisplayPath(candidate, homeDir);
        if (!byDisplay.has(display)) byDisplay.set(display, candidate);
      }
    } catch {}
  }

  return [...byDisplay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 100)
    .map(([displayPath, absPath]) => ({ absPath, displayPath }));
}

function scanBrokenSymlinks(homeDir: string, harnesses: readonly HarnessRuntime[]): string[] {
  return brokenSymlinkEntries(homeDir, harnesses).map((entry) => entry.displayPath);
}

function removeBrokenSymlinkPath(absPath: string): boolean {
  try {
    const st = lstatSync(absPath);
    if (!st.isSymbolicLink() || existsSync(absPath)) return false;
  } catch {
    return false;
  }
  try {
    unlinkSync(absPath);
    return true;
  } catch {
    try {
      rmSync(absPath, { force: true, recursive: true });
      return true;
    } catch {
      return false;
    }
  }
}

export function cleanBrokenSymlinks(
  opts: { homeDir?: string; harnesses?: readonly HarnessRuntime[] } = {},
): { removed: string[]; remaining: string[] } {
  const homeDir = opts.homeDir ?? homedir();
  const harnesses =
    opts.harnesses ?? (Object.keys(OAR_HARNESS_CONFIG_LOCATIONS) as HarnessRuntime[]);
  const entries = brokenSymlinkEntries(homeDir, harnesses);
  const removed: string[] = [];
  for (const entry of entries) {
    if (removeBrokenSymlinkPath(entry.absPath)) {
      removed.push(entry.displayPath);
    }
  }
  return {
    removed: removed.sort(),
    remaining: scanBrokenSymlinks(homeDir, harnesses),
  };
}

export async function discoverLocalSkillsAndMcp(
  opts: { homeDir?: string; projectDir?: string; harnesses?: readonly HarnessRuntime[] } = {},
): Promise<{
  skills: ExtendedDiscoveredSkill[];
  mcpServers: MachineDiscoveredMcp[];
  globalInstructions: MachineGlobalInstructionsReport | null;
}> {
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

    for (const rawDir of loc.skillDirs) {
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
        const mcpRoot = parsedJsonc.mcp;
        if (!isPlainObject(mcpRoot)) continue;
        const serverMaps: Array<Record<string, unknown>> = [];
        if (isPlainObject(mcpRoot.servers)) serverMaps.push(mcpRoot.servers);
        serverMaps.push(mcpRoot);
        for (const mapObj of serverMaps) {
          for (const [name, rawEntry] of Object.entries(mapObj)) {
            if (mapObj === mcpRoot && name === 'servers') continue;
            if (managedMcp.has(name) || seenMcp.has(name)) continue;
            if (!isPlainObject(rawEntry)) continue;
            if (rawEntry.disabled === true || rawEntry.enabled === false) continue;
            const cmdArr =
              Array.isArray(rawEntry.command) && rawEntry.command.length > 0
                ? rawEntry.command.map(String)
                : null;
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

  const globalInstructions = discoverGlobalInstructionsReport(
    homeDir,
    harnesses,
    manifest.globalInstructionsBaseHash,
  );

  return { skills, mcpServers, globalInstructions };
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
      command: nodeExecPath(),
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
    };
  }
  return {
    type: 'remote',
    url: m.url,
    ...(m.headers && Object.keys(m.headers).length > 0 ? { headers: m.headers } : {}),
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
  mode?: number;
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
  const existingServers = isPlainObject(existingMcp.servers) ? existingMcp.servers : {};
  const formattingOptions: FormattingOptions = {
    tabSize: 2,
    insertSpaces: true,
    eol: '\n',
  };
  let modified = false;

  const removeJsoncPath = (jsonPath: string[]) => {
    const edits = modifyJsonc(text, jsonPath, undefined, { formattingOptions });
    if (edits.length > 0) {
      text = applyEdits(text, edits);
      modified = true;
    }
  };

  for (const stale of opts.staleNames) {
    if (stale in existingServers) {
      removeJsoncPath(['mcp', 'servers', stale]);
    }
    if (stale !== 'servers' && stale in existingMcp) {
      removeJsoncPath(['mcp', stale]);
    }
  }
  for (const { key, value } of opts.entries) {
    const edits = modifyJsonc(text, ['mcp', 'servers', key], value, { formattingOptions });
    if (edits.length > 0) {
      text = applyEdits(text, edits);
      modified = true;
    }
    if (key !== 'servers' && key in existingMcp) {
      removeJsoncPath(['mcp', key]);
    }
  }

  if (!exists || modified) {
    writeFileIfChanged(opts.filePath, text.endsWith('\n') ? text : `${text}\n`, opts.mode);
  } else if (opts.mode !== undefined) {
    try {
      chmodSync(opts.filePath, opts.mode);
    } catch {}
  }
}

function updateOpenCodeMcpFiles(opts: {
  jsoncPath: string | null;
  jsonPath: string | null;
  scopedMcp: readonly ExtendedDesiredMcp[];
  staleMcpNames: readonly string[];
  warnings: string[];
  warningPrefix: string;
  mode?: number;
}): void {
  const useJsonc = opts.jsoncPath !== null && existsSync(opts.jsoncPath);
  const primaryPath = useJsonc ? opts.jsoncPath : opts.jsonPath;
  const secondaryPath = useJsonc ? opts.jsonPath : null;

  if (primaryPath) {
    try {
      updateOpenCodeJsoncFile({
        filePath: primaryPath,
        createIfMissing: opts.scopedMcp.length > 0,
        staleNames: opts.staleMcpNames,
        entries: opts.scopedMcp.map((m) => ({
          key: m.slug,
          value: formatOpenCodeMcpEntry(m),
        })),
        mode: opts.mode,
      });
    } catch (err) {
      opts.warnings.push(`${opts.warningPrefix} ${primaryPath}: ${errorMessage(err)}`);
    }
  }
  if (secondaryPath && existsSync(secondaryPath)) {
    const secondaryCleanupNames = [
      ...new Set([...opts.staleMcpNames, ...opts.scopedMcp.map((m) => m.slug)]),
    ];
    if (secondaryCleanupNames.length > 0) {
      try {
        updateOpenCodeJsoncFile({
          filePath: secondaryPath,
          createIfMissing: false,
          staleNames: secondaryCleanupNames,
          entries: [],
          mode: opts.mode,
        });
      } catch (err) {
        opts.warnings.push(`${opts.warningPrefix} ${secondaryPath}: ${errorMessage(err)}`);
      }
    }
  }
}

function updateTomlMcpServersFile(opts: {
  filePath: string;
  scopedMcp: readonly ExtendedDesiredMcp[];
  prevMcpNames: readonly string[];
  mode?: number;
}): void {
  const exists = existsSync(opts.filePath);
  if (!exists && opts.scopedMcp.length === 0) return;
  const existingText = exists ? readFileSync(opts.filePath, 'utf8') : '';
  if (existingText.trim() !== '') {
    parseToml(existingText);
  }
  const codexKey = (m: ExtendedDesiredMcp): string =>
    m.originalName && m.originalName.trim() !== '' ? m.originalName : m.slug;
  const removeNames = new Set([
    ...opts.prevMcpNames,
    ...opts.scopedMcp.map(codexKey),
    ...opts.scopedMcp.map((m) => m.slug),
  ]);
  const kept = stripTomlMcpSections(existingText, removeNames);
  const sections = opts.scopedMcp.map((m) => serializeTomlMcpSection(codexKey(m), m));
  const combined = [kept, ...sections].filter(Boolean).join('\n\n');
  const nextText = combined ? `${combined}\n` : '';
  writeFileIfChanged(opts.filePath, nextText, opts.mode);
}

function updateJsonMcpServersFile(opts: {
  filePath: string;
  harness: HarnessRuntime;
  scopedMcp: readonly ExtendedDesiredMcp[];
  staleMcpNames: readonly string[];
  mode?: number;
}): void {
  const exists = existsSync(opts.filePath);
  if (!exists && opts.scopedMcp.length === 0) return;
  let parsed: Record<string, unknown> = {};
  if (exists) {
    try {
      const raw: unknown = JSON.parse(readFileSync(opts.filePath, 'utf8'));
      if (!isPlainObject(raw)) return;
      parsed = raw;
    } catch {
      return;
    }
  }
  const currentMap = isPlainObject(parsed.mcpServers) ? { ...parsed.mcpServers } : {};
  for (const stale of opts.staleMcpNames) {
    delete currentMap[stale];
  }
  for (const m of opts.scopedMcp) {
    currentMap[m.slug] = formatJsonMcpServersEntry(opts.harness, m);
  }
  parsed.mcpServers = currentMap;
  writeFileIfChanged(opts.filePath, JSON.stringify(parsed, null, 2), opts.mode);
}

function listVendorAccountIds(cairnHomeDir: string, vendor: OarRunnerAccountVendor): string[] {
  const vendorRoot = join(cairnHomeDir, 'accounts', vendor);
  if (!existsSync(vendorRoot)) return [];
  let entries: Dirent[];
  try {
    entries = readdirSync(vendorRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name !== '_shared')
    .map((entry) => entry.name);
}

function convergeVendorAccountsSurface(opts: {
  homeDir: string;
  cairnHomeDir: string;
  activeMcp: readonly ExtendedDesiredMcp[];
  prevMcpNames: readonly string[];
  staleMcpNames: readonly string[];
  warnings: string[];
}): void {
  const globalMcp = opts.activeMcp.filter((m) => m.scope === 'global');
  const shouldSyncMcp = globalMcp.length > 0 || opts.staleMcpNames.length > 0;

  for (const vendor of OAR_RUNNER_ACCOUNT_VENDORS) {
    for (const accountId of listVendorAccountIds(opts.cairnHomeDir, vendor)) {
      try {
        ensureAccountInheritedSurfaceLinks(opts.cairnHomeDir, vendor, accountId, {
          hostHome: opts.homeDir,
        });
      } catch (err) {
        opts.warnings.push(`${vendor} account ${accountId} surface: ${errorMessage(err)}`);
      }
      if (!shouldSyncMcp) continue;
      const acctDir = accountDirFor(opts.cairnHomeDir, vendor, accountId);
      try {
        if (vendor === 'claude') {
          updateJsonMcpServersFile({
            filePath: join(acctDir, '.claude.json'),
            harness: 'claude',
            scopedMcp: globalMcp,
            staleMcpNames: opts.staleMcpNames,
            mode: 0o600,
          });
        } else if (vendor === 'codex') {
          updateTomlMcpServersFile({
            filePath: join(acctDir, 'config.toml'),
            scopedMcp: globalMcp,
            prevMcpNames: opts.prevMcpNames,
            mode: 0o600,
          });
        } else if (vendor === 'opencode') {
          const ocDir = join(acctDir, 'config', 'opencode');
          updateOpenCodeMcpFiles({
            jsoncPath: join(ocDir, 'opencode.jsonc'),
            jsonPath: join(ocDir, 'opencode.json'),
            scopedMcp: globalMcp,
            staleMcpNames: opts.staleMcpNames,
            warnings: opts.warnings,
            warningPrefix: `opencode account ${accountId} mcp`,
            mode: 0o600,
          });
        }
      } catch (err) {
        opts.warnings.push(`${vendor} account ${accountId} mcp: ${errorMessage(err)}`);
      }
    }
  }
}

export async function convergeSkillsAndMcp(opts: {
  homeDir?: string;
  cairnHomeDir?: string;
  projectDir?: string;
  machineId: string;
  skills: readonly ExtendedDesiredSkill[];
  mcpServers: readonly ExtendedDesiredMcp[];
  globalInstructions?: MachineDesiredGlobalInstructions | null;
  harnesses?: readonly HarnessRuntime[];
  cliEntryPath?: string;
  symlinkSync?: SymlinkFn;
}): Promise<{
  availability: MachineConnectorAvailabilityReport[];
  syncedSkillsCount: number;
  syncedMcpCount: number;
  globalInstructionsStatus: GlobalInstructionsSyncStatus;
  warnings: string[];
  brokenSymlinks: string[];
}> {
  const homeDir = opts.homeDir ?? homedir();
  const cairnHomeDir = opts.cairnHomeDir ?? join(homeDir, '.cairn');
  const harnesses =
    opts.harnesses ?? (Object.keys(OAR_HARNESS_CONFIG_LOCATIONS) as HarnessRuntime[]);
  const prevManifest = readManifest(homeDir);
  const prevManagedSkillSet = new Set(prevManifest.skillSlugs);
  const warnings: string[] = [];
  const symlinkFn: SymlinkFn =
    opts.symlinkSync ?? ((target, path, type) => symlinkSync(target, path, type));
  const canSymlink =
    process.platform === 'win32' || opts.symlinkSync !== undefined
      ? probeSymlinkSupport(homeDir, symlinkFn)
      : true;
  const cliEntryPath = resolveCliEntryPath(opts.cliEntryPath);

  const activeSkills = opts.skills.filter(
    (s) => s.enabled && isAllowedOnMachine(s.machineIds, opts.machineId),
  );
  const activeSkillSlugs = new Set(activeSkills.map((s) => s.slug));
  const staleSkillSlugs = prevManifest.skillSlugs.filter((slug) => !activeSkillSlugs.has(slug));

  const presentHarnesses = harnesses.filter((harness) => {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    return Boolean(loc && isHarnessPresent(loc, homeDir, opts.projectDir));
  });

  const canonicalRoot = expandConfigPath(CANONICAL_GLOBAL_SKILL_DIR, homeDir);
  const materializedSkills = new Map<string, SkillFileEntry[]>();
  const skillHashes: Record<string, string> = {};
  const failedRemovals = new Set<string>();

  if (canonicalRoot && (activeSkills.length > 0 || staleSkillSlugs.length > 0)) {
    for (const stale of staleSkillSlugs) {
      if (!isValidSkillSlug(stale)) continue;
      try {
        removeSkillEntryInRoot(canonicalRoot, stale);
      } catch (err) {
        failedRemovals.add(stale);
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
      for (const rawDir of loc.skillDirs) {
        if (!rawDir.startsWith('~/')) continue;
        const rootDir = expandConfigPath(rawDir, homeDir, opts.projectDir);
        if (!rootDir) continue;
        if (resolve(rootDir) === resolve(canonicalRoot)) continue;
        const rootDirReal = safeRealpath(rootDir);
        if (rootDirReal !== null && rootDirReal === canonicalRootReal) continue;

        for (const stale of staleSkillSlugs) {
          if (!isValidSkillSlug(stale)) continue;
          try {
            removeSkillEntryInRoot(rootDir, stale);
          } catch (err) {
            failedRemovals.add(stale);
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
              canSymlink,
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
    const mcpConfigs = loc.mcpConfigPaths;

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
        updateOpenCodeMcpFiles({
          jsoncPath,
          jsonPath,
          scopedMcp,
          staleMcpNames,
          warnings,
          warningPrefix: `${harness} mcp`,
        });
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
          updateTomlMcpServersFile({
            filePath,
            scopedMcp,
            prevMcpNames: prevManifest.mcpNames,
          });
          continue;
        }

        updateJsonMcpServersFile({
          filePath,
          harness,
          scopedMcp,
          staleMcpNames,
        });
      } catch (err) {
        warnings.push(`${harness} mcp ${filePath}: ${errorMessage(err)}`);
      }
    }
  }

  const giOutcome = convergeGlobalInstructions({
    homeDir,
    harnesses,
    desired: opts.globalInstructions,
    prevBaseHash: prevManifest.globalInstructionsBaseHash,
    symlinkFn,
    canSymlink,
    warnings,
  });

  convergeVendorAccountsSurface({
    homeDir,
    cairnHomeDir,
    activeMcp,
    prevMcpNames: prevManifest.mcpNames,
    staleMcpNames,
    warnings,
  });

  writeManifest(homeDir, {
    skillSlugs: [...activeSkills.map((s) => s.slug), ...failedRemovals],
    mcpNames: [...activeMcpAllKeys],
    skillHashes,
    ...(giOutcome.nextBaseHash !== undefined
      ? { globalInstructionsBaseHash: giOutcome.nextBaseHash }
      : {}),
  });

  const brokenSymlinks = scanBrokenSymlinks(homeDir, harnesses);

  return {
    availability,
    syncedSkillsCount: activeSkills.length,
    syncedMcpCount: activeMcp.length,
    globalInstructionsStatus: giOutcome.status,
    warnings,
    brokenSymlinks,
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
          const exec = process.platform !== 'win32' && (st.mode & 0o111) !== 0 ? 1 : 0;
          entries.push(`f:${full}:${st.size}:${Math.floor(st.mtimeMs)}:${exec}`);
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
    if (!loc || !isHarnessPresent(loc, homeDir, opts.projectDir)) continue;

    for (const rawDir of loc.skillDirs) {
      if (!rawDir.startsWith('~/')) continue;
      const dir = expandConfigPath(rawDir, homeDir, opts.projectDir);
      if (!dir) continue;
      const resolved = resolve(dir);
      if (scannedDirs.has(resolved)) continue;
      scannedDirs.add(resolved);
      fingerprintSkillRoot(dir, entries);
    }

    for (const cfg of loc.mcpConfigPaths) {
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

  for (const giPath of globalInstructionCandidates(homeDir, harnesses)) {
    try {
      const lst = lstatSync(giPath);
      const linkTarget = lst.isSymbolicLink() ? readlinkSync(giPath) : '';
      const st = statSync(giPath);
      entries.push(`gi:${giPath}:${linkTarget}:${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch {
      entries.push(`gi:${giPath}:missing`);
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
