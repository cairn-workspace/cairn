import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  type BoundGitCredentials,
  type CommitIdentity,
  pushCheckRef,
  RETRY_PARKED_MARK,
} from '@cairn/shared';
import {
  commitEnv,
  GitPushHookError,
  gitCredentialEnv,
  inheritedGitConfigCount,
  isPushRejectedNoFastForward,
  machineGitEnv,
} from '@cairn/shared/git';
import { childEnv } from '../../machine/child-env.js';
import {
  CHECKOUT_TIMEOUT_MS,
  type GitRunResult,
  gitFailureMessage,
  META_TIMEOUT_MS,
  NET_TIMEOUT_MS,
  outputTail,
  runGit,
  runGitOk,
} from './exec.js';
import { gitInspectPrim } from './inspect.js';
import { gitWorktreePrim } from './worktree.js';

export async function landGitSquash(input: {
  dir: string;
  branch: string;
  currentBranch: string;
  base: string;
  commit: string;
  receipt: string;
}): Promise<'landed' | 'stale' | 'dirty'> {
  const { dir, branch, currentBranch, base, commit, receipt } = input;
  let headPin = '';
  if (currentBranch !== branch) {
    const tip = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (tip.code !== 0) return 'dirty';
    headPin = `verify HEAD ${tip.stdout.trim()}\n`;
  }
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['update-ref', '--no-deref', '--stdin'], {
      cwd: dir,
      env: childEnv(),
    });
    const decoder = new StringDecoder('utf8');
    let output = '';
    let preparing = false;
    let dirty = false;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (err) {
        console.warn('[git-publish] failed to kill timed-out git process', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }, META_TIMEOUT_MS);
    timer.unref();
    child.stdin.on('error', () => {});
    child.stderr.resume();
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(dirty ? 'dirty' : code === 0 ? 'landed' : 'stale');
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (output.length < 64 * 1024) {
        output += decoder.write(chunk);
      }
      if (preparing || !output.includes('prepare: ok\n')) return;
      preparing = true;
      void (async () => {
        try {
          if ((await gitInspectPrim.currentBranch(dir)) !== currentBranch)
            throw new Error('Checkout changed');
          const status = await runGitOk(['status', '--porcelain', '--untracked-files=all'], {
            cwd: dir,
            env: { GIT_OPTIONAL_LOCKS: '0' },
            timeoutMs: META_TIMEOUT_MS,
          });
          if (status !== '') throw new Error('Worktree changed');
          if (currentBranch === branch)
            await runGitOk(['read-tree', '-m', '-u', base, commit], {
              cwd: dir,
              timeoutMs: META_TIMEOUT_MS,
            });
          child.stdin.end('commit\n');
        } catch {
          dirty = true;
          child.stdin.end('abort\n');
        }
      })();
    });
    child.stdin.write(
      `start\n${headPin}update refs/heads/${branch} ${commit} ${base}\nupdate ${receipt} ${commit}\nprepare\n`,
    );
  });
}

export async function rebaseCommitterEnv(
  dir: string,
  branch: string,
  identity: CommitIdentity | null | undefined,
): Promise<NodeJS.ProcessEnv> {
  let chosen = identity ?? null;
  if (chosen === null) {
    const meta = await runGit(['show', '-s', '--format=%cn%x00%ce', `refs/heads/${branch}`], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const [name, email] = meta.stdout.split('\0');
    if (meta.code === 0 && name !== undefined && email !== undefined) {
      chosen = { name: name.trim(), email: email.trim() };
    }
  }
  return chosen === null ? {} : commitEnv(chosen);
}

export async function rebaseBranchOntoPublishedTip(
  dir: string,
  branch: string,
  remoteTip: string,
  env: NodeJS.ProcessEnv,
): Promise<{ head: string } | { error: string }> {
  const current = await runGit(['branch', '--show-current'], {
    cwd: dir,
    timeoutMs: META_TIMEOUT_MS,
  });
  const checkedOut = current.stdout.trim();
  if (current.code !== 0 || checkedOut !== branch) {
    return {
      error: `the checked-out branch is ${checkedOut === '' ? 'a detached commit' : checkedOut}, not ${branch}`,
    };
  }
  const branchRef = `refs/heads/${branch}`;
  let cut: string | null = null;
  for (const candidate of ['refs/remotes/origin/HEAD', remoteTip]) {
    const probe = await runGit(['merge-base', '--end-of-options', branchRef, candidate], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const sha = probe.stdout.trim();
    if (probe.code === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
      cut = sha;
      break;
    }
  }
  if (cut === null) return { error: `${branch} and the published tip share no history` };
  const rebase = await runGit(
    ['rebase', '--rebase-merges', '--autostash', '--onto', remoteTip, cut, branch],
    { cwd: dir, env, timeoutMs: CHECKOUT_TIMEOUT_MS },
  );
  if (rebase.code !== 0) {
    await runGit(['rebase', '--abort'], { cwd: dir, env, timeoutMs: META_TIMEOUT_MS });
    return { error: outputTail(rebase) };
  }
  const head = await runGit(['rev-parse', '--verify', '--end-of-options', branchRef], {
    cwd: dir,
    timeoutMs: META_TIMEOUT_MS,
  });
  const headSha = head.stdout.trim();
  if (head.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) {
    return { error: 'the rebased branch tip could not be read back' };
  }
  return { head: headSha };
}

export const gitPublishPrim = {
  async commit(
    dir: string,
    message: string,
    identity: CommitIdentity,
    hookBudgetMs: number,
  ): Promise<boolean> {
    const staged = await runGit(['diff', '--cached', '--quiet', '--exit-code'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (staged.code === 0) return false;
    if (staged.code !== 1) throw new Error(gitFailureMessage('diff', staged, META_TIMEOUT_MS));
    const r = await runGit(['commit', '-m', message], {
      cwd: dir,
      env: commitEnv(identity),
      timeoutMs: hookBudgetMs,
    });
    if (r.code === 0) return true;
    throw new Error(gitFailureMessage('commit', r, hookBudgetMs));
  },

  async push(
    dir: string,
    branch: string,
    cred: BoundGitCredentials | null,
    onAlreadyContained?: (local: string, remote: string) => void,
    identity?: CommitIdentity | null,
  ): Promise<void> {
    const env = cred ? gitCredentialEnv(cred) : machineGitEnv();
    const branchRef = `refs/heads/${branch}`;
    const branchHead = async (): Promise<string | null> => {
      const selected = await runGit(['rev-parse', '--verify', '--end-of-options', branchRef], {
        cwd: dir,
        timeoutMs: META_TIMEOUT_MS,
      });
      const oid = selected.stdout.trim();
      return selected.code === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) ? oid : null;
    };
    const local = await branchHead();
    const remoteAddress = async (): Promise<string | null> => {
      const address = await runGit(['remote', 'get-url', 'origin'], {
        cwd: dir,
        timeoutMs: META_TIMEOUT_MS,
      });
      return address.code === 0 ? address.stdout : null;
    };
    const fetchUrl = await remoteAddress();
    const configuredUrls = await runGit(['config', '--null', '--get-all', 'remote.origin.url'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const rawFetchUrls = configuredUrls.stdout.split('\0').filter((url) => url !== '');
    const rawFetchUrl =
      configuredUrls.code === 0 && rawFetchUrls.length === 1 ? rawFetchUrls[0] : null;
    const pushUrls = await runGit(['remote', 'get-url', '--push', '--all', 'origin'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const traceDir = mkdtempSync(join(tmpdir(), 'cairn-push-'));
    const traceFile = join(traceDir, 'trace.jsonl');
    const attemptPush = () =>
      runGit(['push', '--end-of-options', 'origin', `${branchRef}:${branchRef}`], {
        cwd: dir,
        env: { ...env, GIT_TRACE2_EVENT: traceFile },
        timeoutMs: NET_TIMEOUT_MS,
      });
    const attemptOutput = (r: GitRunResult) =>
      [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n');
    const attemptFailure = (r: GitRunResult) =>
      new Error(
        `git push failed (${r.code ?? `signal ${r.signal ?? 'unknown'}`}): ${attemptOutput(r)}`,
      );
    const traceShowsHookRejection = (): boolean => {
      const hooks = new Set<number>();
      for (const line of readFileSync(traceFile, 'utf8').split('\n')) {
        if (line === '') continue;
        const event = JSON.parse(line) as {
          event?: string;
          child_class?: string;
          hook_name?: string;
          child_id?: number;
          code?: number;
          sid?: string;
        };
        if (event.sid?.includes('/')) continue;
        if (
          event.event === 'child_start' &&
          event.child_class === 'hook' &&
          event.hook_name === 'pre-push' &&
          event.child_id !== undefined
        ) {
          hooks.add(event.child_id);
        }
        if (
          event.event === 'child_exit' &&
          event.child_id !== undefined &&
          hooks.has(event.child_id) &&
          event.code !== undefined &&
          event.code !== 0
        ) {
          return true;
        }
      }
      return false;
    };
    try {
      const result = await attemptPush();
      if (result.code === 0) {
        if (local !== null) await gitWorktreePrim.recordPublishedTip(dir, branch, local, branch);
        return;
      }
      const output = attemptOutput(result);
      if (traceShowsHookRejection()) throw new GitPushHookError(output);
      const rejection = attemptFailure(result);
      if (!isPushRejectedNoFastForward(output)) throw rejection;
      if (
        local === null ||
        (await branchHead()) !== local ||
        fetchUrl === null ||
        !/^[^\r\n]+\n$/.test(fetchUrl) ||
        rawFetchUrl == null ||
        /[\r\n]/.test(rawFetchUrl) ||
        pushUrls.code !== 0 ||
        pushUrls.stdout !== fetchUrl ||
        (await remoteAddress()) !== fetchUrl
      )
        throw rejection;
      const proofId = randomUUID();
      const proofRef = pushCheckRef(proofId);
      if (!/^[A-Za-z0-9/_.-]+$/.test(proofRef) || proofRef.startsWith('-')) throw rejection;
      const proofRemote = `cairn-proof-${proofId}`;
      const configIndex = inheritedGitConfigCount(env);
      let remote = '';
      try {
        const fetched = await runGit(
          [
            'fetch',
            '--quiet',
            '--no-write-fetch-head',
            '--refmap=',
            '--end-of-options',
            proofRemote,
            `${branchRef}:${proofRef}`,
          ],
          {
            cwd: dir,
            env: {
              ...env,
              GIT_CONFIG_COUNT: String(configIndex + 1),
              [`GIT_CONFIG_KEY_${configIndex}`]: `remote.${proofRemote}.url`,
              [`GIT_CONFIG_VALUE_${configIndex}`]: rawFetchUrl,
            },
            timeoutMs: NET_TIMEOUT_MS,
          },
        );
        if (fetched.code !== 0) throw rejection;
        const tip = await runGit(['rev-parse', '--verify', '--end-of-options', proofRef], {
          cwd: dir,
          timeoutMs: META_TIMEOUT_MS,
        });
        remote = tip.code === 0 ? tip.stdout.trim() : '';
      } finally {
        await runGitOk(['update-ref', '-d', proofRef], { cwd: dir, timeoutMs: META_TIMEOUT_MS });
      }
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(remote)) throw rejection;
      if ((await branchHead()) !== local || (await remoteAddress()) !== fetchUrl) throw rejection;
      if (
        (
          await runGit(['merge-base', '--is-ancestor', '--end-of-options', local, remote], {
            cwd: dir,
            timeoutMs: META_TIMEOUT_MS,
          })
        ).code === 0
      ) {
        await gitWorktreePrim.recordPublishedTip(dir, branch, remote, branch);
        onAlreadyContained?.(local, remote);
        return;
      }
      const lease = await gitInspectPrim.readPublishedTip(dir, branch, branch);
      if (lease !== null && lease === remote) {
        const leased = await runGit(
          [
            'push',
            `--force-with-lease=${branchRef}:${lease}`,
            '--end-of-options',
            'origin',
            `${branchRef}:${branchRef}`,
          ],
          {
            cwd: dir,
            env: { ...env, GIT_TRACE2_EVENT: traceFile },
            timeoutMs: NET_TIMEOUT_MS,
          },
        );
        if (leased.code === 0) {
          await gitWorktreePrim.recordPublishedTip(dir, branch, local, branch);
          return;
        }
        if (traceShowsHookRejection()) throw new GitPushHookError(attemptOutput(leased));
        throw attemptFailure(leased);
      }
      const synced = await rebaseBranchOntoPublishedTip(dir, branch, remote, {
        ...env,
        ...(await rebaseCommitterEnv(dir, branch, identity)),
      });
      if ('error' in synced) {
        throw new Error(
          `${RETRY_PARKED_MARK}: ${branch} cannot be reconciled with the published remote tip — the remote branch holds commits that conflict with this attempt's work. Reconcile ${branch} by hand, then retry the task.\n${rejection.message}\nrebase: ${synced.error}`,
        );
      }
      const retry = await attemptPush();
      if (retry.code !== 0) {
        if (traceShowsHookRejection()) throw new GitPushHookError(attemptOutput(retry));
        throw attemptFailure(retry);
      }
      await gitWorktreePrim.recordPublishedTip(dir, branch, synced.head, branch);
      if (synced.head === remote) onAlreadyContained?.(synced.head, remote);
    } finally {
      rmSync(traceDir, { recursive: true, force: true });
    }
  },
};
