import { describe, expect, it } from 'vitest';
import { REPLY_UI_VS_HTML_PROMPT } from '../src/prompts/reply-ui.js';
import { classifyReplyOutputFormat, REPLY_UI_OUTPUT_EVAL_CASES } from '../src/reply-ui-rules.js';

describe('reply-ui-rules', () => {
  it('defines a concise system prompt rule distinguishing ReplyUi from HTML/SVG', () => {
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('ReplyUi');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('HTML/SVG');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('ValueSlider');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('Canvas 2D');
  });

  it('routes icon, glass lighting, wallpaper, prototype, and game requests to html-svg', () => {
    expect(
      classifyReplyOutputFormat(
        'Design a brand app icon with glass refraction lighting and export final .svg and .png files',
      ).format,
    ).toBe('html-svg');
    expect(
      classifyReplyOutputFormat('Build a multi-size wallpaper preview with noise texture').format,
    ).toBe('html-svg');
    expect(
      classifyReplyOutputFormat(
        'Create a standalone multi-screen interactive prototype and acceptance report',
      ).format,
    ).toBe('html-svg');
    expect(classifyReplyOutputFormat('Build a playable browser mini-game').format).toBe('html-svg');
  });

  it('routes sunset/timezone interactive widget, charts, tables, and calculators to reply-ui', () => {
    expect(
      classifyReplyOutputFormat('Build a sunset and timezone interactive widget with a time slider')
        .format,
    ).toBe('reply-ui');
    expect(
      classifyReplyOutputFormat('Show an inline loan calculator with sliders and switches').format,
    ).toBe('reply-ui');
    expect(
      classifyReplyOutputFormat('Compare these three API plans in a chart and table in chat')
        .format,
    ).toBe('reply-ui');
  });

  it('documents the widget kit components and finding-first drawing rules without contradictory legacy rules', () => {
    for (const token of [
      'finding',
      '.title',
      '.sub',
      '.footnote',
      '.seg',
      '.rows',
      '.figures',
      '.chips',
      'data-ico',
      'data-chart="bar"',
      'data-chart="line"',
      'readout',
      'arrow keys',
      'grey',
      'highlight',
      'real size',
      '360 px',
      '720 px',
    ]) {
      expect(REPLY_UI_VS_HTML_PROMPT).toContain(token);
    }
    expect(REPLY_UI_VS_HTML_PROMPT).not.toContain('num big');
    expect(REPLY_UI_VS_HTML_PROMPT).not.toContain('one large thing to look at first');
  });

  it('passes all canonical prompt eval cases', () => {
    expect(REPLY_UI_OUTPUT_EVAL_CASES.length).toBeGreaterThanOrEqual(6);
    for (const evalCase of REPLY_UI_OUTPUT_EVAL_CASES) {
      const actual = classifyReplyOutputFormat(evalCase.prompt);
      expect(actual.format, evalCase.id).toBe(evalCase.expected);
    }
  });
});
