import { describe, expect, test } from 'vitest';
import { parseAgentTodoText, stripAgentTodoText } from '../src/agent-todo.js';
import { renderAttachmentTokensToLabels } from '../src/attachment-token.js';
import { repairBrowserToolInput, repairOwnBrowserCommands } from '../src/browser-tool-input.js';
import { shortEvent } from '../src/chief-event.js';
import { otelErrorMessage } from '../src/node/genai-conventions.js';
import { parseOtlpTarget } from '../src/node/otel.js';
import { discoverShellEnvironment } from '../src/node/shell-env.js';
import { notificationPlainText } from '../src/notification-text.js';
import { ownComputerHardlineRefusal } from '../src/protocol/own-computer.js';
import { sanitizeSubagentSummary } from '../src/protocol/subagent.js';
import { publicUrl } from '../src/public-url.js';
import { planVerificationItems } from '../src/records/plan.js';
import { mailSharedTranscript, orchestratedTodoIdOf } from '../src/records/prompts.js';
import { systemRowOf } from '../src/records/system-row.js';
import { selectSkillsForTask } from '../src/skill-inject.js';
import { suggestSkillsForMessage } from '../src/skill-route.js';
import {
  classifyStepFailure,
  isUnansweredFetch,
  missingSetupCommand,
} from '../src/task-failure.js';
import { normalizeCairnToolName } from '../src/tool-call.js';

const BOUND_MS = 1_500;
const N = 80_000;
const LONG = N * 2;

const hostile: [string, () => unknown][] = [
  ['todo line', () => parseAgentTodoText(`- [x] ${'\t'.repeat(LONG)}a\rb`)],
  ['todo header', () => stripAgentTodoText(`计划${'\t'.repeat(LONG)}x\n- [x] a`)],
  ['dotted host', () => isUnansweredFetch(`failed to fetch ${'a.'.repeat(N)}!`)],
  ['bare not found, newlines', () => missingSetupCommand(`${'\n'.repeat(N)}x`)],
  ['bare not found, dashes', () => missingSetupCommand(`${'-!'.repeat(N)}x`)],
  ['command quote trim', () => missingSetupCommand(`command not found: ${'.'.repeat(LONG)}x`)],
  ['orchestrate marker', () => orchestratedTodoIdOf('\n编排请求：['.repeat(N / 2))],
  [
    'mail history marker',
    () => mailSharedTranscript(`[wake:mail] provenance=mail:a\n${'\n'.repeat((N * 3) / 2)}x`),
  ],
  ['event history marker', () => shortEvent(`[wake:build]${'\n'.repeat(N)}x`)],
  ['attachment token', () => renderAttachmentTokensToLabels('!['.repeat(N))],
  ['own browser type command', () => repairOwnBrowserCommands(`type ${'\t'.repeat(2_000)}x`)],
  ['own browser fill command', () => repairOwnBrowserCommands(`fill ${'\t'.repeat(2_000)}x`)],
  ['own browser wait command', () => repairOwnBrowserCommands(`wait -a${'\t'.repeat(N)}x`)],
  [
    'own browser open command line terminators',
    () => repairOwnBrowserCommands(`open x${' '.repeat(N)}\r!\r!`),
  ],
  [
    'own browser wait command line terminators',
    () => repairOwnBrowserCommands(`wait${' '.repeat(N)}\r!\r!`),
  ],
  [
    'own browser click command line terminators',
    () => repairOwnBrowserCommands(`click${' '.repeat(N)}\r!\r!`),
  ],
  [
    'cairn separator tool name line terminators',
    () => normalizeCairnToolName(`cairn${'-'.repeat(N)}\r!\r!`),
  ],
  [
    'browser css nth target',
    () => repairBrowserToolInput('click', { target: `a${'\t'.repeat(N)}x` }),
  ],
  [
    'browser css prefix tab run',
    () => repairBrowserToolInput('click', { target: `css\t${'\t'.repeat(N)}x` }),
  ],
  [
    'browser css prefix tab run line terminators',
    () => repairBrowserToolInput('click', { target: `css\t${'\t\r\u2028\u2029'.repeat(N / 2)}x` }),
  ],
  [
    'browser role target quotes line terminators',
    () =>
      repairBrowserToolInput('click', { target: `z "${'"'.repeat(N / 2)}\r${'"'.repeat(N / 2)}` }),
  ],
  [
    'browser openbot ref digit run',
    () =>
      repairBrowserToolInput('click', { target: `1:${'9'.repeat(N / 2)}\r${'9'.repeat(N / 2)}` }),
  ],
  [
    'browser agent ref tag digit run',
    () =>
      repairBrowserToolInput('click', {
        target: `[ref=e${'9'.repeat(N / 2)}\r${'9'.repeat(N / 2)}`,
      }),
  ],
  ['cairn calling tool name', () => normalizeCairnToolName(`Calling ${'\t'.repeat(2_500)}x`)],
  ['notification bracket link', () => notificationPlainText(`[${'[\\'.repeat(40_000)}`)],
  ['url scheme run', () => publicUrl('a'.repeat(LONG))],
  ['url query', () => publicUrl(`${'?'.repeat(LONG)}\n`)],
  ['skill time expression', () => suggestSkillsForMessage('1'.repeat(LONG), [])],
  ['legacy failure row', () => systemRowOf(`构建步兜底报告：\n- 已知改动：${'（'.repeat(LONG)}x`)],
  ['error message address', () => otelErrorMessage('a.'.repeat(N))],
  [
    'telemetry endpoint path',
    () => parseOtlpTarget({ CAIRN_OTEL_ENDPOINT: `http://127.0.0.1/${'/'.repeat(LONG)}x` }),
  ],
  ['skill domain path', () => selectSkillsForTask('a'.repeat(LONG), [])],
  ['shell segment', () => ownComputerHardlineRefusal('xcrun devicectl '.repeat(2_000))],
  ['shell word', () => ownComputerHardlineRefusal(`:(){ ${'a'.repeat(LONG)}`)],
  ['shell expansion', () => ownComputerHardlineRefusal('${'.repeat(N / 2))],
  ['shell substitutions', () => ownComputerHardlineRefusal('a=$('.repeat(N / 40))],
  ['shell builtins', () => ownComputerHardlineRefusal('test $( '.repeat(N / 40))],
  ['shell assignments', () => ownComputerHardlineRefusal('x=adb '.repeat(N / 40))],
  ['shell subshells', () => ownComputerHardlineRefusal('(rm '.repeat((N * 3) / 8))],
  ['shell sudo flags', () => ownComputerHardlineRefusal(`;sudo${' -;sudo'.repeat(N / 6)}`)],
  ['attachment target', () => renderAttachmentTokensToLabels('![](attachment:'.repeat(N / 4))],
  ['control tag', () => sanitizeSubagentSummary('<tools '.repeat(N / 2), 'child')],
  ['plan path', () => planVerificationItems(`## Verification\n- ${'a.'.repeat(N)}`)],
  ['app image folder', () => discoverOnLinux({ APPIMAGE: 'x', APPDIR: `${'/'.repeat(N)}x` })],
  ['runtime folder', () => discoverOnLinux({ XDG_RUNTIME_DIR: `${'/'.repeat(LONG)}x` })],
];

function discoverOnLinux(env: NodeJS.ProcessEnv) {
  return discoverShellEnvironment({
    platform: 'linux',
    env: { PATH: '/usr/bin', ...env },
    homeDirectory: '/nonexistent',
    userShell: '/bin/sh',
    runCommand: async () => ({ ok: false, timedOut: false, reason: 'stubbed' }),
  });
}

describe('text from a model, a user or a command is parsed in linear time', () => {
  test.each(hostile)('%s', async (_name, run) => {
    const startedAt = performance.now();
    await run();
    expect(performance.now() - startedAt).toBeLessThan(BOUND_MS);
  });
});

describe('the rewritten parsers keep reading what they read before', () => {
  test('a bare shell "not found" line still names the command', () => {
    expect(missingSetupCommand('setup\n pnpm: command not found')).toBe('pnpm');
    expect(missingSetupCommand('step - bun: not found')).toBe('bun');
  });

  test('an address with a port is not read as a server status', () => {
    expect(isUnansweredFetch('failed to fetch http://127.0.0.1:502/x')).toBe(true);
    expect(isUnansweredFetch('failed to fetch from api.example.test:503')).toBe(true);
  });

  test.each([
    'b(){ g(){ b|b& };g;};b',
    'f(){ h(){ f|f& }; h; }; f',
    'abomb(){ bomb|bomb& };abomb',
    'sudo -k;rm /Users/rm x',
    'x=$(which adb)',
    'D=$(command -v idevicesyslog)',
    'printf -v d %s $(which simctl)',
  ])('the command checker still refuses %s', (command) => {
    expect(ownComputerHardlineRefusal(command)).not.toBeNull();
  });

  test.each([
    'model   not found',
    'quota check failed: model or fallback model not found',
    'insufficient credits for model or fallback model not found',
    'model alias: context length exceeded for this model not found',
  ])('an error naming a missing model is still read as that: %s', (message) => {
    expect(classifyStepFailure(message)).toBe('model_unavailable');
  });

  test('an address after another colon is not read as a server status', () => {
    expect(isUnansweredFetch('failed to fetch ::ffff:10.1:502')).toBe(true);
    expect(isUnansweredFetch('failed to fetch proxy:8080.internal:503')).toBe(true);
  });

  test.each([
    ['3 个文件（a.ts、b.ts 等）', ['a.ts', 'b.ts']],
    ['2 个文件（a.ts、lib（x）.ts）', ['a.ts', 'lib（x）.ts']],
    ['1 个文件（ 等）', ['']],
    ['1 个文件（a\n（b.ts）', ['b.ts']],
  ])('an old failure record still lists its files: %j', (changed, files) => {
    expect(systemRowOf(`构建步兜底报告：\n- 已知改动：${changed}`)).toMatchObject({ files });
  });

  test('an attachment token label may hold square brackets', () => {
    expect(renderAttachmentTokensToLabels('![shot![1.png](attachment:k1)')).toBe('shot![1.png');
  });
});
