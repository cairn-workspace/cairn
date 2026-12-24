import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

const SCRIPT_PATH = resolve(import.meta.dirname, 'comment-source-gate.mjs');
const tempDirs = [];

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-comment-source-gate-'));
  tempDirs.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.name', 'Cairn Test']);
  git(dir, ['config', 'user.email', 'test@cairn.local']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function writeRepoFile(repo, path, content) {
  const fullPath = join(repo, path);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function commitAll(repo, message) {
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', message]);
}

function runGate(repo, base) {
  return spawnSync(process.execPath, [SCRIPT_PATH, '--root', repo, '--base', base], {
    encoding: 'utf8',
  });
}

function fixture() {
  const repo = createRepo();
  writeRepoFile(repo, 'apps/demo/code.ts', 'export const value = 1;\n');
  commitAll(repo, 'baseline');
  const base = git(repo, ['rev-parse', 'HEAD']);
  return { repo, base };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { force: true, recursive: true });
  }
});

describe('comment-source-gate', () => {
  it('passes ordinary code and comment-shaped text inside strings or template literals', () => {
    const { repo, base } = fixture();
    writeRepoFile(
      repo,
      'apps/demo/code.ts',
      [
        'export const value = 1;',
        'export const url = "https://example.com";',
        'export const copy = `// rendered text`;',
        'export const pattern = /\\/\\//;',
      ].join('\n'),
    );
    commitAll(repo, 'plain code');
    const result = runGate(repo, base);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /scanned 1 changed source file/);
  });

  it('fails line, block, documentation, and JSX comments without an exception', () => {
    const cases = [
      ['// added explanation', 'apps/demo/code.ts'],
      ['/* added explanation */', 'apps/demo/code.ts'],
      ['/** API documentation */', 'apps/demo/code.ts'],
      ['{/* rendered explanation */}', 'apps/demo/component.tsx'],
    ];
    for (const [addition, path] of cases) {
      const { repo, base } = fixture();
      writeRepoFile(repo, path, `export const value = 1;\n${addition}\n`);
      commitAll(repo, 'add comment');
      const result = runGate(repo, base);
      assert.equal(result.status, 1, addition);
      assert.match(result.stderr, /new source comment/);
    }
  });

  it('fails comments inside template expressions', () => {
    const cases = [
      'export const rendered = `$' + '{value // hidden explanation\n}`;\n',
      'export const rendered = `$' + '{/* hidden explanation */ value}`;\n',
    ];
    for (const content of cases) {
      const { repo, base } = fixture();
      writeRepoFile(repo, 'apps/demo/code.ts', content);
      commitAll(repo, 'add template expression comment');
      const result = runGate(repo, base);
      assert.equal(result.status, 1, content);
      assert.match(result.stderr, /new source comment/);
    }
  });

  it('does not treat apostrophes or url-like text inside JSX text as JavaScript strings or comments', () => {
    const { repo, base } = fixture();
    writeRepoFile(
      repo,
      'apps/demo/component.tsx',
      [
        'export function Component() {',
        "  return <p>don't use https://example.com/docs</p>;",
        '}',
        'export const value = 1;',
        '',
      ].join('\n'),
    );
    commitAll(repo, 'add jsx text');
    const result = runGate(repo, base);
    assert.equal(result.status, 0, result.stderr);
  });

  it('does not treat url-like text inside JSX text as a comment', () => {
    const { repo, base } = fixture();
    writeRepoFile(
      repo,
      'apps/demo/component.tsx',
      [
        'export function Component() {',
        '  return <p>https://example.com/docs</p>;',
        '}',
        'export const value = 1;',
        '',
      ].join('\n'),
    );
    commitAll(repo, 'add jsx url text');
    const result = runGate(repo, base);
    assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  });

  it('still fails a real comment after JSX text containing an apostrophe', () => {
    const { repo, base } = fixture();
    writeRepoFile(
      repo,
      'apps/demo/component.tsx',
      [
        'export function Component() {',
        "  return <p>don't use this</p>;",
        '}',
        '// added explanation',
        'export const value = 1;',
        '',
      ].join('\n'),
    );
    commitAll(repo, 'add comment after jsx text');
    const result = runGate(repo, base);
    assert.equal(result.status, 1, `stdout=${result.stdout}\nstderr=${result.stderr}`);
    assert.match(result.stderr, /apps\/demo\/component\.tsx:4/);
  });

  it('fails added text inside an existing block comment', () => {
    const { repo } = fixture();
    writeRepoFile(
      repo,
      'apps/demo/code.ts',
      '/* existing\nold text\n*/\nexport const value = 1;\n',
    );
    commitAll(repo, 'add existing comment');
    const existingBase = git(repo, ['rev-parse', 'HEAD']);
    writeRepoFile(
      repo,
      'apps/demo/code.ts',
      '/* existing\nold text\nnew explanation\n*/\nexport const value = 1;\n',
    );
    commitAll(repo, 'extend comment');
    const result = runGate(repo, existingBase);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /apps\/demo\/code\.ts:3/);
  });

  it('passes a violating file only when the commit names that file in Comment-Exception', () => {
    const { repo, base } = fixture();
    writeRepoFile(
      repo,
      'apps/demo/code.ts',
      'export const value = 1;\n// Browser quirk requires this ordering\n',
    );
    commitAll(
      repo,
      'add comment\n\nComment-Exception: apps/demo/code.ts browser ordering is externally constrained',
    );
    const result = runGate(repo, base);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /0 unexcused new comment line\(s\), 1 exception-covered/);
  });

  it('rejects an exception for a different file or without a reason', () => {
    const { repo, base } = fixture();
    writeRepoFile(repo, 'apps/demo/code.ts', 'export const value = 1;\n// added explanation\n');
    commitAll(
      repo,
      'add comment\n\nComment-Exception: apps/demo/other.ts browser ordering is externally constrained',
    );
    const wrongFile = runGate(repo, base);
    assert.equal(wrongFile.status, 1);

    const second = fixture();
    writeRepoFile(
      second.repo,
      'apps/demo/code.ts',
      'export const value = 1;\n// added explanation\n',
    );
    commitAll(second.repo, 'add comment\n\nComment-Exception: apps/demo/code.ts');
    const noReason = runGate(second.repo, second.base);
    assert.equal(noReason.status, 1);
  });

  it('scans changed JavaScript files outside the app and package directories', () => {
    const { repo, base } = fixture();
    writeRepoFile(repo, 'root-script.mjs', 'export const value = 1;\n// added explanation\n');
    commitAll(repo, 'add root script comment');
    const result = runGate(repo, base);
    assert.equal(result.status, 1, `stdout=${result.stdout}\nstderr=${result.stderr}`);
    assert.match(result.stderr, /root-script\.mjs:2/);
  });

  it('does not treat a shebang as a source comment', () => {
    const { repo, base } = fixture();
    writeRepoFile(repo, 'scripts/demo.mjs', '#!/usr/bin/env node\nexport const value = 1;\n');
    commitAll(repo, 'add executable script');
    const result = runGate(repo, base);
    assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  });

  it('scans css block comments but not urls in strings', () => {
    const { repo, base } = fixture();
    writeRepoFile(repo, 'apps/demo/style.css', '.a { content: "/*"; }\n/* layout constraint */\n');
    commitAll(repo, 'css comment');
    const result = runGate(repo, base);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /apps\/demo\/style\.css:2/);
  });

  it('ignores pre-existing comments in renamed files while catching new comments', () => {
    const repo = createRepo();
    writeRepoFile(
      repo,
      'scripts/old.mjs',
      '/* pre-existing constraint */\nexport const one = 1;\nexport const two = 2;\nexport const three = 3;\n',
    );
    commitAll(repo, 'baseline');
    const base = git(repo, ['rev-parse', 'HEAD']);
    mkdirSync(join(repo, 'scripts/sub'), { recursive: true });
    git(repo, ['mv', 'scripts/old.mjs', 'scripts/sub/new.mjs']);
    commitAll(repo, 'rename without adding comments');
    const cleanRename = runGate(repo, base);
    assert.equal(
      cleanRename.status,
      0,
      `stdout=${cleanRename.stdout}\nstderr=${cleanRename.stderr}`,
    );

    writeRepoFile(
      repo,
      'scripts/sub/new.mjs',
      '/* pre-existing constraint */\nexport const one = 1;\nexport const two = 2;\nexport const three = 3;\n// newly added\n',
    );
    commitAll(repo, 'add comment in renamed file');
    const withNewComment = runGate(repo, base);
    assert.equal(
      withNewComment.status,
      1,
      `stdout=${withNewComment.stdout}\nstderr=${withNewComment.stderr}`,
    );
    assert.match(withNewComment.stderr, /scripts\/sub\/new\.mjs:5/);
  });

  it('parses declaration files without failing and still catches added comments', () => {
    const { repo, base } = fixture();
    writeRepoFile(repo, 'scripts/types.d.mts', 'export const value: string;\n');
    commitAll(repo, 'add declaration file');
    const cleanDecl = runGate(repo, base);
    assert.equal(cleanDecl.status, 0, `stdout=${cleanDecl.stdout}\nstderr=${cleanDecl.stderr}`);

    writeRepoFile(
      repo,
      'scripts/types.d.mts',
      'export const value: string;\n// added explanation\n',
    );
    commitAll(repo, 'add declaration comment');
    const commentDecl = runGate(repo, base);
    assert.equal(
      commentDecl.status,
      1,
      `stdout=${commentDecl.stdout}\nstderr=${commentDecl.stderr}`,
    );
    assert.match(commentDecl.stderr, /scripts\/types\.d\.mts:2/);
  });
});
