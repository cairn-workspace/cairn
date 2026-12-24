import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./github-ci-evidence.mjs', import.meta.url));
const SHA = 'b2ecd54ea0000000000000000000000000000000';
const QUEUE_BRANCH = 'gh-readonly-queue/main/pr-5943-b2ecd54ea';

async function withGithub(runs, checkRuns, body) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://x');
    const event = url.searchParams.get('event');
    const payload = url.pathname.endsWith('/check-runs')
      ? { check_runs: checkRuns }
      : { workflow_runs: runs.filter((run) => !event || run.event === event) };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const state = mkdtempSync(join(tmpdir(), 'ci-evidence-'));
  try {
    const run = () =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [SCRIPT, '--repo', 'o/r', '--sha', SHA, '--required', 'check', '--state', state],
          {
            env: {
              ...process.env,
              CAIRN_GITHUB_TOKEN: 'test',
              CAIRN_GITHUB_API_BASE: `http://127.0.0.1:${server.address().port}`,
            },
          },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('close', (status) => resolve({ status, stderr }));
      });
    return await body(run);
  } finally {
    server.close();
    rmSync(state, { recursive: true, force: true });
  }
}

const queueRun = {
  id: 1,
  head_sha: SHA,
  head_branch: QUEUE_BRANCH,
  event: 'merge_group',
  status: 'completed',
  conclusion: 'success',
};
const green = [{ name: 'check', conclusion: 'success' }];

test('a main SHA whose merge-queue run is green is deployable before any push run exists', async () => {
  await withGithub([queueRun], green, async (run) => {
    assert.equal((await run()).status, 0);
  });
});

test('a main SHA with only a push run and no merge-queue run is refused', async () => {
  const pushRun = { ...queueRun, id: 2, event: 'push', head_branch: 'main' };
  await withGithub([pushRun], green, async (run) => {
    const result = await run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no merge-queue run of its own/);
  });
});

test('a red merge-queue run is refused', async () => {
  await withGithub([{ ...queueRun, conclusion: 'failure' }], green, async (run) => {
    assert.equal((await run()).status, 1);
  });
});
