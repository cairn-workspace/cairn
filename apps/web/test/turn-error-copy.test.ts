import { expect, test } from 'vitest';
import { turnErrorCopy } from '../src/api/mappers.js';
import { failureCardNotice, turnErrorDetail } from '../src/coordinator/turn-failure.js';
import { EN } from '../src/i18n/en.js';
import { type TFunc, translate } from '../src/i18n/translate.js';

const translateFor =
  (locale: 'zh' | 'en'): TFunc =>
  (source, vars) =>
    translate(locale, EN, source, vars);

test.each(['zh', 'en'] as const)('expanded unknown failure gives next steps in %s', (locale) => {
  const error = { message: 'an unexpected problem' };
  const detail = turnErrorDetail(error, translateFor(locale));
  expect(detail.lines.join(' ')).not.toMatch(/点击「详情」|open Details/i);
  expect(detail.lines.join(' ')).toMatch(locale === 'zh' ? /重试/ : /try again/i);
  expect(detail.raw).toBe(error.message);
});

test.each(['zh', 'en'] as const)(
  'the failure card carries those next steps into Details in %s',
  (locale) => {
    const error = { message: 'an unexpected problem' };
    const notice = failureCardNotice(error, translateFor(locale));
    expect(notice.detail.lines.join(' ')).not.toMatch(/点击「详情」|open Details/i);
    expect(notice.detail.lines.join(' ')).toMatch(locale === 'zh' ? /重试/ : /try again/i);
    expect(notice.detail.raw).toBe(error.message);
  },
);

test('a workspace-busy timeout names the conversation holding the workspace', () => {
  expect(
    turnErrorCopy(
      {
        message:
          '另一个对话仍在使用这个工作区，等了 60 秒也没结束。等它结束后再发一次这条消息。',
        failureCode: 'workspace_busy',
        waitMs: 60_000,
      },
      false,
    ),
  ).toMatchObject({
    kind: 'workspace-wait',
    title: '另一个对话占用了这个工作区',
    why: '这条消息等了 {seconds} 秒，工作区仍然被另一个对话占用。等它完成后重新发送这条消息即可。',
    vars: { seconds: '60' },
    actions: ['retry'],
  });
});

test('a disk-full runner failure is explained as a machine problem with a retry', () => {
  expect(
    turnErrorCopy(
      {
        message:
          'Runner error: ENOSPC: no space left on device, open \'/Users/runner/.cairn/outbox/step-example.json\'',
      },
      false,
    ),
  ).toMatchObject({
    kind: 'disk',
    title: '执行机磁盘已满',
    why: 'Cairn 无法写入本轮记录。请在这台执行机上腾出磁盘空间后重试。',
    actions: ['retry'],
  });
});

test('a non-runner disk-full failure uses source-neutral copy', () => {
  expect(
    turnErrorCopy(
      {
        message: 'Coordinator turn ended: model_error "ENOSPC: no space left on device"',
      },
      false,
    ),
  ).toMatchObject({
    kind: 'disk',
    title: '磁盘空间不足',
    why: '运行环境磁盘空间不足，无法继续写入。清理对应设备空间后再重试。',
    actions: ['retry'],
  });
});

test('a runtime that advertised no model configuration names the login and quota causes', () => {
  const copy = turnErrorCopy(
    {
      message:
        'ACP initialize failed (protocolVersion client=1, agent=1): ACP adapter did not advertise model configuration',
      provider: 'antigravity',
      model: 'Gemini 4 Carbon',
    },
    false,
  );
  expect(copy).toMatchObject({
    kind: 'runtime-no-model',
    title: '运行环境没有可用模型',
    why: '这个运行环境没有提供可用的模型：通常是对应的订阅账号已退出登录，或者额度、并发已用满。重新登录该运行环境，或为 Coordinator 换一个模型后重试。',
    actions: ['swap', 'retry'],
  });
});

test('an MCP server that failed to start is explained as a stopped turn with a retry', () => {
  const copy = turnErrorCopy(
    {
      message:
        'ACP initialize failed (protocolVersion client=1, agent=1): Internal error: MCP server startup failed.',
      provider: 'antigravity',
      model: 'Gemini 4 Carbon',
    },
    false,
  );
  expect(copy).toMatchObject({
    kind: 'mcp-startup',
    title: 'MCP 工具没有加载',
    why: '这个运行环境里有 MCP 服务没有启动，这一轮停下了。检查 MCP 服务和连接器后重试。',
    actions: ['retry'],
  });
});

test.each([
  'Failed to start MCP server "computer-use": No such file or directory',
  'Cairn host tools did not attach to this antigravity ACP session (MCP server did not connect). Start a new session or retry.',
])('every MCP attach or startup variant translates cleanly in zh and en: %s', (message) => {
  const zhNotice = failureCardNotice({ message }, translateFor('zh'));
  expect(zhNotice.kind).toBe('mcp-startup');
  expect(zhNotice.title).toBe('MCP 工具没有加载');

  const enNotice = failureCardNotice({ message }, translateFor('en'));
  expect(enNotice.kind).toBe('mcp-startup');
  expect(enNotice.title).toBe('The MCP tools did not load');
});

test('a busy provider is one short sentence in zh and en, with retry ahead of the model swap', () => {
  const error = {
    message: 'Coordinator turn ended: model_error "529 overloaded: the service is busy"',
    provider: 'OpenCode Go',
  };
  const zhNotice = failureCardNotice(error, translateFor('zh'));
  expect(zhNotice).toMatchObject({
    kind: 'busy',
    title: 'OpenCode Go 当前繁忙',
    why: '这与你的设置无关。稍后重试，或为 Coordinator 更换模型。',
    actions: ['retry', 'swap'],
  });
  const enNotice = failureCardNotice(error, translateFor('en'));
  expect(enNotice.title).toBe('OpenCode Go is busy');
  expect(enNotice.why).toBe(
    'Your settings are fine. Retry shortly, or switch the Coordinator to another model.',
  );
});
