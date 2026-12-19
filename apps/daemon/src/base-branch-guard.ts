import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inheritedGitConfigCount } from '@cairn/shared/git';
import { runGit } from './git.js';

const BASE_GUARD_DIR_CONFIG = 'cairn.baseGuardDir';
const BASE_GUARD_SESSION_CONFIG = 'cairn.baseGuardSession';

const PASS_THROUGH_HOOKS = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-auto-gc',
  'post-rewrite',
  'push-to-checkout',
  'sendemail-validate',
] as const;

const GUARDED_HOOKS = ['pre-push', 'reference-transaction'] as const;

const MIN_GIT_VERSION = [2, 31] as const;

export function baseGuardGitProblem(versionOutput: string): string | null {
  const match = /(\d+)\.(\d+)/.exec(versionOutput);
  const label = versionOutput.trim() || 'git not found';
  if (match === null) return `${label}: base-branch guard needs git 2.31 or newer`;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const [needMajor, needMinor] = MIN_GIT_VERSION;
  return major > needMajor || (major === needMajor && minor >= needMinor)
    ? null
    : `${label}: base-branch guard needs git 2.31 or newer`;
}

export const BASE_BRANCH_REFUSAL =
  'Cairn refused this: the base branch is only updated in the merge step, which the owner starts with 合并 or 交付, never in a work turn. Do not retry and do not look for another route to merge. Keep your commits on your task branch (push that branch if you need to), finish, and tell the owner the change is ready to merge.';

const HOOK_SCRIPT = `#!/bin/sh
hook=$(basename "$0")
case "$hook" in
  pre-push|reference-transaction|post-rewrite) input=$(cat); piped=1 ;;
  *) input=; piped=0 ;;
esac
guard_dir=$(git config --get ${BASE_GUARD_DIR_CONFIG})
session=$(git config --get ${BASE_GUARD_SESSION_CONFIG})
if [ -n "$guard_dir" ] && [ -n "$session" ] && [ -f "$guard_dir/$session/protect" ] && [ ! -e "$guard_dir/$session/ship" ]; then
  if [ "$hook" = pre-push ] || { [ "$hook" = reference-transaction ] && [ "$1" = prepared ]; }; then
    common=$(GIT_CONFIG_COUNT=0 git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
    tab=$(printf '\\t')
    while IFS="$tab" read -r repo base; do
      [ -n "$common" ] && [ "$repo" = "$common" ] || continue
      while read -r first second ref rest; do
        if [ "$ref" = "refs/heads/$base" ]; then
          printf '%s\\n' ${shellQuote(BASE_BRANCH_REFUSAL)} >&2
          exit 1
        fi
      done <<EOF
$input
EOF
    done < "$guard_dir/$session/protect"
  fi
fi
original=$(GIT_CONFIG_COUNT=0 git rev-parse --git-path hooks 2>/dev/null)
if [ -n "$original" ] && [ -x "$original/$hook" ] && [ ! "$original/$hook" -ef "$0" ]; then
  if [ "$piped" = 1 ]; then
    printf '%s\\n' "$input" | "$original/$hook" "$@"
  else
    "$original/$hook" "$@"
  fi
  exit $?
fi
exit 0
`;

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function toGitPath(path: string): string {
  return path.replaceAll('\\', '/');
}

function hooksDir(home: string): string {
  return join(home, 'git-guard', 'hooks');
}

function sessionDir(home: string, sessionId: string): string {
  return join(home, 'git-guard', 'sessions', sessionId);
}

export function installBaseBranchGuardHooks(home: string): void {
  const dir = hooksDir(home);
  mkdirSync(dir, { recursive: true });
  for (const name of [...GUARDED_HOOKS, ...PASS_THROUGH_HOOKS]) {
    const file = join(dir, name);
    const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
    if (current !== HOOK_SCRIPT) writeFileSync(file, HOOK_SCRIPT, { mode: 0o755 });
    chmodSync(file, 0o755);
  }
}

export async function protectBaseBranch(input: {
  home: string;
  sessionId: string;
  repoDirs: readonly string[];
  baseBranch: string;
}): Promise<number> {
  const lines: string[] = [];
  for (const dir of input.repoDirs) {
    const common = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: dir,
    });
    if (common.code !== 0) continue;
    lines.push(`${common.stdout.trim()}\t${input.baseBranch}`);
  }
  const dir = sessionDir(input.home, input.sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'protect'), `${lines.join('\n')}\n`);
  return lines.length;
}

export function grantShipTurn(home: string, sessionId: string): void {
  const dir = sessionDir(home, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ship'), '');
}

export function revokeShipTurn(home: string, sessionId: string): void {
  rmSync(join(sessionDir(home, sessionId), 'ship'), { force: true });
}

export function clearBaseBranchGuard(home: string, sessionId: string): void {
  rmSync(sessionDir(home, sessionId), { recursive: true, force: true });
}

export function baseBranchGuardEnv(input: {
  home: string;
  sessionId: string;
  parentEnv: NodeJS.ProcessEnv;
}): Record<string, string> {
  const next = inheritedGitConfigCount(input.parentEnv);
  const entries: Array<[string, string]> = [
    ['core.hooksPath', toGitPath(hooksDir(input.home))],
    [BASE_GUARD_DIR_CONFIG, toGitPath(join(input.home, 'git-guard', 'sessions'))],
    [BASE_GUARD_SESSION_CONFIG, input.sessionId],
  ];
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(next + entries.length) };
  entries.forEach(([key, value], offset) => {
    env[`GIT_CONFIG_KEY_${next + offset}`] = key;
    env[`GIT_CONFIG_VALUE_${next + offset}`] = value;
  });
  return env;
}
