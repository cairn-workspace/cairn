import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  CLAUDE_CODE_MIN_CLI_VERSIONS,
  COMPUTER_HANDOFF_TIMEOUT_MS,
  claudeCodeUpdateRequired,
  compareManagedVersions,
  DESKTOP_MANIFEST_URL,
  DESKTOP_RELEASE_TAG_PREFIX,
  DESKTOP_RELEASES_BASE,
  desktopUpdateFrom,
  isHotStampRunnerVersion,
  isNewerManagedVersion,
  isOwnComputerTool,
  legacyOrchestrateThreadTitle,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  OWN_COMPUTER_TOOL_NAMES,
  orchestratedTodoIdOf,
  orchestrateThreadTitle,
  RUNNER_OUT_OF_WINDOW,
  RUNNER_PROTOCOL_VERSION,
  runnerNeedsUpdate,
  runnerNeedsVersionUpdate,
  runnerOutOfWindow,
  runnerPlatformKey,
  runnerProtocolOf,
  runnerUpdateFrom,
  TAKEOVER_HANDED_BACK,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
} from '../src/index.js';

const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

describe('@cairn/shared acyclic pure-leaf splits', () => {
  test('decouples web-imported shared modules from semver and server prompt/tool tables', () => {
    for (const rel of [
      'protocol/desktop-shell.ts',
      'protocol/desktop-release-constants.ts',
      'protocol/machine-capabilities.ts',
      'protocol/runner-protocol.ts',
      'models/model-source.ts',
      'protocol/prompt-markers.ts',
      'protocol/chief-message-text.ts',
      'protocol/own-computer-names.ts',
      'protocol/computer-tool-constants.ts',
    ]) {
      const src = readFileSync(resolve(SRC_DIR, rel), 'utf8');
      expect(src, rel).not.toMatch(/from\s+['"]semver['"]/);
    }

    const chiefMessageText = readFileSync(
      resolve(SRC_DIR, 'protocol/chief-message-text.ts'),
      'utf8',
    );
    expect(chiefMessageText).toContain('./prompt-markers.js');
    expect(chiefMessageText).not.toContain('./prompts.js');

    const releaseMod = readFileSync(resolve(SRC_DIR, 'protocol/desktop-shell-release.ts'), 'utf8');
    expect(releaseMod).not.toContain('./desktop-shell.js');

    const runnerVersionMod = readFileSync(resolve(SRC_DIR, 'protocol/runner-version.ts'), 'utf8');
    expect(runnerVersionMod).not.toContain('./machine-capabilities.js');

    const modelSourceVersionMod = readFileSync(
      resolve(SRC_DIR, 'models/model-source-version.ts'),
      'utf8',
    );
    expect(modelSourceVersionMod).not.toContain('./model-source.js');
  });

  test('preserves all re-exported runtime contracts from @cairn/shared root barrel', () => {
    expect(DESKTOP_RELEASE_TAG_PREFIX).toBe('desktop-v');
    expect(DESKTOP_MANIFEST_URL).toContain(DESKTOP_RELEASES_BASE);
    expect(runnerPlatformKey('darwin', 'arm64')).toBe('darwin-arm64');
    expect(isHotStampRunnerVersion('0.2.0-hot.1')).toBe(true);
    expect(typeof desktopUpdateFrom).toBe('function');
    expect(typeof runnerUpdateFrom).toBe('function');

    expect(RUNNER_PROTOCOL_VERSION).toBeGreaterThanOrEqual(MIN_SUPPORTED_RUNNER_PROTOCOL);
    expect(RUNNER_OUT_OF_WINDOW).toBe('runner_out_of_window');
    expect(runnerProtocolOf({ runnerProtocolVersion: 5 })).toBe(5);
    expect(runnerOutOfWindow({ runnerProtocolVersion: 4 }, 5)).toBe(true);
    expect(runnerNeedsUpdate({ runnerProtocolVersion: 5 })).toBe(true);
    expect(
      runnerNeedsVersionUpdate(
        { runnerProtocolVersion: RUNNER_PROTOCOL_VERSION, runnerReleaseVersion: '0.1.0' },
        '0.2.0',
      ),
    ).toBe(true);

    expect(compareManagedVersions('2.0.0', '1.9.0')).toBeGreaterThan(0);
    expect(isNewerManagedVersion('2.0.0', '1.9.0')).toBe(true);
    expect(Object.keys(CLAUDE_CODE_MIN_CLI_VERSIONS).length).toBeGreaterThan(0);
    expect(claudeCodeUpdateRequired('claude-opus-5-5', '2.0.0')).not.toBeNull();

    expect(TRANSCRIPT_PROMPT_ROW_ID_PREFIX).toBe('user-');
    expect(orchestratedTodoIdOf('编排请求：[#1](todo:todo-1) —— test')).toBe('todo-1');
    expect(orchestrateThreadTitle('hello')).toBe('hello');
    expect(legacyOrchestrateThreadTitle(7)).toBe('开始任务 #7');

    expect(OWN_COMPUTER_TOOL_NAMES).toContain('user_computer_shell');
    expect(isOwnComputerTool('user_computer_shell')).toBe(true);
    expect(COMPUTER_HANDOFF_TIMEOUT_MS).toBe(15 * 60_000);
    expect(TAKEOVER_HANDED_BACK).toContain('browser_snapshot');
  });
});
