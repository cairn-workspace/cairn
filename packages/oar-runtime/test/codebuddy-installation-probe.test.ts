import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveOarHarnessRuntime } from '../src/harnesses/harness-registry.js';

const dirs: string[] = [];

function makeFakeBin(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-cb-probe-'));
  dirs.push(dir);
  const bin = join(dir, 'codebuddy');
  writeFileSync(bin, script, 'utf8');
  chmodSync(bin, 0o755);
  return bin;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('codebuddy installation probe resilience', () => {
  it('recovers as available via --version when --help fails on an installed codebuddy CLI', async () => {
    const bin = makeFakeBin(`#!/bin/sh
if [ "$1" = "--help" ]; then
  echo "transient help failure" >&2
  exit 1
fi
if [ "$1" = "--version" ]; then
  if [ "$DISABLE_MCP" != "1" ]; then
    echo "missing DISABLE_MCP" >&2
    exit 1
  fi
  echo "2.192.0"
  exit 0
fi
exit 1
`);
    const rt = resolveOarHarnessRuntime('codebuddy');
    const snap = await rt.installation?.({ env: { ...process.env, OAR_CODEBUDDY_BIN: bin } });
    expect(snap).toMatchObject({
      kind: 'available',
      via: 'executable',
      command: bin,
      version: '2.192.0',
    });
  });

  it('stays unsupported when both --help and --version fail', async () => {
    const bin = makeFakeBin(`#!/bin/sh
exit 1
`);
    const rt = resolveOarHarnessRuntime('codebuddy');
    const snap = await rt.installation?.({ env: { ...process.env, OAR_CODEBUDDY_BIN: bin } });
    expect(snap).toMatchObject({
      kind: 'unsupported',
      code: 'readiness_failed',
      command: bin,
    });
  });

  it('stays unsupported for unrecognized_executable and does not bypass identity checks', async () => {
    const bin = makeFakeBin(`#!/bin/sh
if [ "$1" = "--help" ]; then
  echo "Usage: some-other-tool"
  exit 0
fi
if [ "$1" = "--version" ]; then
  echo "2.192.0"
  exit 0
fi
exit 0
`);
    const rt = resolveOarHarnessRuntime('codebuddy');
    const snap = await rt.installation?.({ env: { ...process.env, OAR_CODEBUDDY_BIN: bin } });
    expect(snap).toMatchObject({
      kind: 'unsupported',
      code: 'unrecognized_executable',
      command: bin,
    });
  });
});
