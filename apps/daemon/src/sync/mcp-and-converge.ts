import { type Dirent, existsSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CANONICAL_GLOBAL_SKILL_DIR,
  CANONICAL_PROJECT_SKILL_DIR,
  ensureAccountInheritedSurfaceLinks,
  OAR_HARNESS_CONFIG_LOCATIONS,
} from '@cairn/oar-runtime';
import {
  builtinMcpConflictKind,
  type GlobalInstructionsSyncStatus,
  type HarnessRuntime,
  isRecord,
  type MachineDesiredGlobalInstructions,
  type MachineDiscoveredMcp,
  type MachineGlobalInstructionsReport,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarRunnerAccountVendor,
} from '@cairn/shared';
import {
  type ParseError as JsoncParseError,
  parse as parseJsonc,
} from 'jsonc-parser/lib/esm/main.js';
import { parse as parseToml } from 'smol-toml';
import {
  type ExtendedDesiredSkill,
  type ExtendedDiscoveredSkill,
  errorMessage,
  expandConfigPath,
  hashSkillFiles,
  isHarnessPresent,
  isValidSkillSlug,
  probeSymlinkSupport,
  readManifest,
  type SkillFileEntry,
  type SymlinkFn,
  safeRealpath,
  toStringRecord,
  writeManifest,
} from './fs-and-hash.js';
import {
  convergeGlobalInstructions,
  discoverGlobalInstructionsReport,
  scanBrokenSymlinks,
} from './instructions-and-cleanup.js';
import {
  materializeSkillDirectory,
  projectSkillToHarnessTarget,
  removeSkillEntryInRoot,
  scanSkillRootForDiscovery,
} from './skills-directory.js';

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

  const canonicalProjectSkillRoot = opts.projectDir
    ? expandConfigPath(CANONICAL_PROJECT_SKILL_DIR, homeDir, opts.projectDir)
    : null;
  if (canonicalProjectSkillRoot) {
    scanSkillRootForDiscovery({
      dir: canonicalProjectSkillRoot,
      harness: 'shared',
      scope: 'project',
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
      if (canonicalProjectSkillRoot && resolve(dir) === resolve(canonicalProjectSkillRoot))
        continue;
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
        if (!isRecord(servers)) continue;
        for (const [name, rawVal] of Object.entries(servers)) {
          if (!isRecord(rawVal)) continue;
          if (rawVal.enabled === false) continue;
          if (managedMcp.has(name) || seenMcp.has(name)) continue;
          const cmd = typeof rawVal.command === 'string' ? rawVal.command : undefined;
          const url = typeof rawVal.url === 'string' ? rawVal.url : undefined;
          if (!cmd && !url) continue;
          const args = Array.isArray(rawVal.args) ? rawVal.args.map(String) : undefined;
          if (builtinMcpConflictKind({ name, command: cmd, args }) === 'desktop_cua') continue;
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
        if (errors.length > 0 || !isRecord(parsedJsonc)) continue;
        const mcpRoot = parsedJsonc.mcp;
        if (!isRecord(mcpRoot)) continue;
        const serverMaps: Array<Record<string, unknown>> = [];
        if (isRecord(mcpRoot.servers)) serverMaps.push(mcpRoot.servers);
        serverMaps.push(mcpRoot);
        for (const mapObj of serverMaps) {
          for (const [name, rawEntry] of Object.entries(mapObj)) {
            if (mapObj === mcpRoot && name === 'servers') continue;
            if (managedMcp.has(name) || seenMcp.has(name)) continue;
            if (!isRecord(rawEntry)) continue;
            if (rawEntry.disabled === true || rawEntry.enabled === false) continue;
            const cmdArr =
              Array.isArray(rawEntry.command) && rawEntry.command.length > 0
                ? rawEntry.command.map(String)
                : null;
            const url = typeof rawEntry.url === 'string' ? rawEntry.url : undefined;
            if (!cmdArr && !url) continue;
            if (
              builtinMcpConflictKind({ name, command: cmdArr?.[0], args: cmdArr?.slice(1) }) ===
              'desktop_cua'
            )
              continue;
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
      if (!isRecord(serversObj)) continue;
      for (const [name, rawEntry] of Object.entries(serversObj)) {
        if (managedMcp.has(name) || seenMcp.has(name)) continue;
        if (!isRecord(rawEntry)) continue;
        const cmd = typeof rawEntry.command === 'string' ? rawEntry.command : undefined;
        const url = typeof rawEntry.url === 'string' ? rawEntry.url : undefined;
        if (!cmd && !url) continue;
        const args = Array.isArray(rawEntry.args) ? rawEntry.args.map(String) : undefined;
        if (builtinMcpConflictKind({ name, command: cmd, args }) === 'desktop_cua') continue;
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

export function isAllowedOnMachine(
  machineIds: string[] | null | undefined,
  machineId: string,
): boolean {
  if (!machineIds || machineIds.length === 0) return true;
  return machineIds.includes(machineId);
}

export function listVendorAccountIds(
  cairnHomeDir: string,
  vendor: OarRunnerAccountVendor,
): string[] {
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

export function linkVendorAccountsSurface(opts: {
  homeDir: string;
  cairnHomeDir: string;
  warnings: string[];
}): void {
  for (const vendor of OAR_RUNNER_ACCOUNT_VENDORS) {
    for (const accountId of listVendorAccountIds(opts.cairnHomeDir, vendor)) {
      try {
        ensureAccountInheritedSurfaceLinks(opts.cairnHomeDir, vendor, accountId, {
          hostHome: opts.homeDir,
        });
      } catch (err) {
        opts.warnings.push(`${vendor} account ${accountId} surface: ${errorMessage(err)}`);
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
  globalInstructions?: MachineDesiredGlobalInstructions | null;
  harnesses?: readonly HarnessRuntime[];
  symlinkSync?: SymlinkFn;
}): Promise<{
  syncedSkillsCount: number;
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

  const giOutcome = convergeGlobalInstructions({
    homeDir,
    harnesses,
    desired: opts.globalInstructions,
    prevBaseHash: prevManifest.globalInstructionsBaseHash,
    symlinkFn,
    canSymlink,
    warnings,
  });

  linkVendorAccountsSurface({ homeDir, cairnHomeDir, warnings });

  writeManifest(homeDir, {
    skillSlugs: [...activeSkills.map((s) => s.slug), ...failedRemovals],
    mcpNames: prevManifest.mcpNames,
    skillHashes,
    ...(giOutcome.nextBaseHash !== undefined
      ? { globalInstructionsBaseHash: giOutcome.nextBaseHash }
      : {}),
  });

  const brokenSymlinks = scanBrokenSymlinks(homeDir, harnesses);

  return {
    syncedSkillsCount: activeSkills.length,
    globalInstructionsStatus: giOutcome.status,
    warnings,
    brokenSymlinks,
  };
}
