export type McpPackage =
  | { kind: 'npm'; name: string }
  | { kind: 'pypi'; name: string }
  | { kind: 'github'; owner: string }
  | { kind: 'program'; name: string };

const SCRIPT_RUNNERS = new Set(['node', 'nodejs', 'python', 'python3', 'deno', 'bun']);

const NOT_A_PACKAGE = new Set([
  'ssh',
  'mosh',
  'autossh',
  'git',
  'java',
  'go',
  'cargo',
  'ruby',
  'php',
  'perl',
  'npm',
  'sudo',
  'env',
  'uv',
]);

const NPX_VALUE_FLAGS = new Set([
  '-p',
  '--package',
  '-c',
  '--call',
  '--registry',
  '--cache',
  '--userconfig',
  '--node-options',
]);

const UVX_VALUE_FLAGS = new Set([
  '--from',
  '--with',
  '--with-requirements',
  '--python',
  '-p',
  '--index',
  '--index-url',
  '--default-index',
  '--extra-index-url',
  '--find-links',
  '-f',
]);

const DOCKER_VALUE_FLAGS = new Set([
  '-e',
  '--env',
  '--env-file',
  '-v',
  '--volume',
  '--mount',
  '--name',
  '--network',
  '--net',
  '-p',
  '--publish',
  '-w',
  '--workdir',
  '-u',
  '--user',
  '--entrypoint',
  '--platform',
  '--pull',
  '-l',
  '--label',
  '--add-host',
  '--cpus',
  '-m',
  '--memory',
  '-h',
  '--hostname',
]);

const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_URL_RE = /github\.com[/:]([A-Za-z0-9-]{1,39})\/[A-Za-z0-9._-]+/i;

export function githubOwnerOf(ref: string): string | null {
  const shorthand = /^github:([A-Za-z0-9-]{1,39})\/[A-Za-z0-9._-]+/i.exec(ref);
  const owner = shorthand?.[1] ?? GITHUB_URL_RE.exec(ref)?.[1] ?? null;
  return owner !== null && GITHUB_OWNER_RE.test(owner) ? owner : null;
}

function programName(command: string): string {
  const base = command.split(/[\\/]/).pop() ?? command;
  return base.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

function flagValue(args: readonly string[], index: number): { name: string; value: string | null } {
  const arg = args[index] ?? '';
  const eq = arg.indexOf('=');
  if (arg.startsWith('--') && eq > 0) return { name: arg.slice(0, eq), value: arg.slice(eq + 1) };
  return { name: arg, value: null };
}

function firstPositional(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  explicit: readonly string[],
): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--') return args[i + 1] ?? null;
    if (!arg.startsWith('-')) return arg;
    const { name, value } = flagValue(args, i);
    if (explicit.includes(name)) return value ?? args[i + 1] ?? null;
    if (value === null && valueFlags.has(name)) i += 1;
  }
  return null;
}

function explicitFlag(args: readonly string[], flags: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const { name, value } = flagValue(args, i);
    if (flags.includes(name)) return value ?? args[i + 1] ?? null;
  }
  return null;
}

function npmPackageOf(spec: string): McpPackage | null {
  const owner = githubOwnerOf(spec);
  if (owner !== null) return { kind: 'github', owner };
  if (/^(?:[a-z+]+:|\.|\/|~)/i.test(spec)) return null;
  if (/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(spec)) {
    const shortOwner = spec.split('/')[0] ?? '';
    return GITHUB_OWNER_RE.test(shortOwner) ? { kind: 'github', owner: shortOwner } : null;
  }
  const at = spec.indexOf('@', 1);
  const name = at > 0 ? spec.slice(0, at) : spec;
  return /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(name)
    ? { kind: 'npm', name: name.toLowerCase() }
    : null;
}

function pypiPackageOf(spec: string): McpPackage | null {
  const owner = githubOwnerOf(spec);
  if (owner !== null) return { kind: 'github', owner };
  if (/^(?:[a-z+]+:|\.|\/|~)/i.test(spec)) return null;
  const name = spec.split(/[[=<>~!@; ]/)[0] ?? '';
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
    ? { kind: 'pypi', name: name.toLowerCase() }
    : null;
}

function npxPackage(args: readonly string[]): McpPackage | null {
  const spec =
    explicitFlag(args, ['-p', '--package']) ?? firstPositional(args, NPX_VALUE_FLAGS, []);
  return spec === null ? null : npmPackageOf(spec);
}

function uvxPackage(args: readonly string[]): McpPackage | null {
  const spec = explicitFlag(args, ['--from']) ?? firstPositional(args, UVX_VALUE_FLAGS, []);
  return spec === null ? null : pypiPackageOf(spec);
}

function dockerPackage(args: readonly string[]): McpPackage | null {
  const run = args.indexOf('run');
  if (run < 0) return null;
  const image = firstPositional(args.slice(run + 1), DOCKER_VALUE_FLAGS, []);
  const owner =
    image === null ? null : (/^ghcr\.io\/([A-Za-z0-9-]{1,39})\//i.exec(image)?.[1] ?? null);
  return owner !== null && GITHUB_OWNER_RE.test(owner) ? { kind: 'github', owner } : null;
}

function scriptRunnerPackage(args: readonly string[]): McpPackage | null {
  const module = explicitFlag(args, ['-m']);
  if (module !== null) return pypiPackageOf(module.replace(/_/g, '-'));
  return null;
}

function urlInArgs(args: readonly string[]): McpPackage | null {
  for (const arg of args) {
    const owner = githubOwnerOf(arg);
    if (owner !== null) return { kind: 'github', owner };
  }
  return null;
}

export function mcpPackageOf(command: string, args: readonly string[]): McpPackage | null {
  const program = programName(command.trim());
  if (program === '') return null;
  switch (program) {
    case 'npx':
    case 'bunx':
      return npxPackage(args);
    case 'pnpm':
    case 'yarn':
      return args[0] === 'dlx' ? npxPackage(args.slice(1)) : null;
    case 'uvx':
      return uvxPackage(args);
    case 'docker':
    case 'podman':
      return dockerPackage(args);
    default:
      break;
  }
  if (program === 'uv') {
    return args[0] === 'tool' && args[1] === 'run' ? uvxPackage(args.slice(2)) : null;
  }
  if (SCRIPT_RUNNERS.has(program)) return scriptRunnerPackage(args) ?? urlInArgs(args);
  const fromUrl = urlInArgs(args);
  if (fromUrl !== null) return fromUrl;
  if (NOT_A_PACKAGE.has(program)) return null;
  return /^[a-z0-9][a-z0-9._-]*$/.test(program) ? { kind: 'program', name: program } : null;
}

export function mcpPackageKey(pkg: McpPackage): string {
  return pkg.kind === 'github' ? `github:${pkg.owner.toLowerCase()}` : `${pkg.kind}:${pkg.name}`;
}
