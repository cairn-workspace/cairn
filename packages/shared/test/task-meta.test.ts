import { describe, expect, it } from 'vitest';
import { derivePlaceholderTitle } from '../src/protocol/task-meta.js';
import { REPLY_TASK_172 } from './fixtures/reply-todo-172.js';

describe('derivePlaceholderTitle', () => {
  it('titles the sanitized live todo 172 reply from its body', () => {
    expect(derivePlaceholderTitle(REPLY_TASK_172.content)).toBe(REPLY_TASK_172.title);
  });

  it.each(['<!-- reply -->\n> context\n\n', '<!-- reply source=m -->\n> context\n\n'])(
    'uses the existing reply parser before attachment handling: %s',
    (prefix) => {
      expect(derivePlaceholderTitle(`${prefix}![a.png](attachment:t/i.png)\nFix save`)).toBe(
        'Fix save',
      );
      expect(derivePlaceholderTitle(prefix)).toBe('');
    },
  );

  it('single-line input returned verbatim', () => {
    expect(derivePlaceholderTitle('给登录页加验证码')).toBe('给登录页加验证码');
  });

  it('multi-line input takes the first line', () => {
    expect(derivePlaceholderTitle('修支付回调\n\n现在的情况：偶尔掉单')).toBe('修支付回调');
  });

  it('skips leading blank lines to the first non-empty line', () => {
    expect(derivePlaceholderTitle('\n  \n修支付回调\n细节')).toBe('修支付回调');
  });

  it('first line trimmed of leading/trailing whitespace', () => {
    expect(derivePlaceholderTitle('  修支付回调  \n细节')).toBe('修支付回调');
  });

  it('exactly 50 chars: no truncation, no ellipsis', () => {
    const line = '一'.repeat(50);
    expect(derivePlaceholderTitle(line)).toBe(line);
  });

  it('51 chars truncate to 50 with an ellipsis appended', () => {
    const line = '一'.repeat(51);
    const result = derivePlaceholderTitle(line);
    expect(result).toBe(`${'一'.repeat(50)}…`);
    expect(result.length).toBe(51);
  });

  it('all-whitespace -> empty string (caller-side fallback copy)', () => {
    expect(derivePlaceholderTitle('')).toBe('');
    expect(derivePlaceholderTitle('   \n \n')).toBe('');
  });

  it('#757: when the first line is an attachment token line, the first body line after it is used (title surface shows no bare path)', () => {
    expect(
      derivePlaceholderTitle('![pasted-image-1.png](attachment:team-1/att-1.png)\n修复登录'),
    ).toBe('修复登录');
  });

  it('#757: body before token leaves the title unchanged', () => {
    expect(derivePlaceholderTitle('修复登录\n![a.png](attachment:t/i.png)')).toBe('修复登录');
  });

  it("#757: all-token lines take the first token's file name (chip name)", () => {
    expect(
      derivePlaceholderTitle('![a.png](attachment:t/i.png)\n![b.png](attachment:t/i2.png)'),
    ).toBe('a.png');
  });

  it('#757: token lines with empty label are skipped', () => {
    expect(derivePlaceholderTitle('![](attachment:t/i.png)\n修复登录')).toBe('修复登录');
  });

  it('#757: inline tokens keep only the file name', () => {
    expect(derivePlaceholderTitle('看这个 ![a.png](attachment:t/i.png) 很重要')).toBe(
      '看这个 a.png 很重要',
    );
  });

  it('#757: over-long file names truncated at 50 (same rule as body)', () => {
    const label = `${'a'.repeat(60)}.png`;
    const result = derivePlaceholderTitle(`![${label}](attachment:t/i.png)`);
    expect(result).toBe(`${label.slice(0, 50)}…`);
  });

  it('selection-reply wire uses the owner body, not the reply marker', () => {
    expect(
      derivePlaceholderTitle(
        '<!-- reply source=msg_1 -->\n> earlier ask\n\n并且我想让你支持这个md文件的预览',
      ),
    ).toBe('并且我想让你支持这个md文件的预览');
  });

  it('orphan reply marker without quote lines is skipped', () => {
    expect(derivePlaceholderTitle('<!-- reply source=m -->\n补完记得跑一下 e2e')).toBe(
      '补完记得跑一下 e2e',
    );
  });

  it('reply marker alone falls through to empty for the caller fallback', () => {
    expect(derivePlaceholderTitle('<!-- reply source=m -->')).toBe('');
  });
});
