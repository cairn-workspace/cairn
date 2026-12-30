import { describe, expect, it } from 'vitest';
import { REPLY_UI_VS_HTML_PROMPT } from '../src/prompts/reply-ui.js';

describe('REPLY_UI_VS_HTML_PROMPT', () => {
  it('teaches all 8 cairn.* host actions, backward-compatible ask alias, and click-only guard', () => {
    for (const action of [
      'cairn.draft(',
      'cairn.send(',
      'cairn.copy(',
      'cairn.openFile(',
      'cairn.openTask(',
      'cairn.download(',
      'cairn.toast(',
      'cairn.openPreview(',
    ]) {
      expect(REPLY_UI_VS_HTML_PROMPT).toContain(action);
    }
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('ask(');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('onClick');
    expect(REPLY_UI_VS_HTML_PROMPT).not.toContain('onPress');
    expect(REPLY_UI_VS_HTML_PROMPT).toMatch(/never during render|not during render/i);
  });

  it('teaches two-tier button hierarchy and Reset / Draft / Send footer pattern', () => {
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('variant="ghost"');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('size="small"');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('variant="primary"');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('icon');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('Row justify="end"');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('Reset');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('Draft');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('Send');
  });

  it('explains restrained single-turn state backflow without composer chips', () => {
    expect(REPLY_UI_VS_HTML_PROMPT).toMatch(/composer/i);
    expect(REPLY_UI_VS_HTML_PROMPT).toMatch(/dirty|modified/i);
  });

  it('preserves widget kit tokens without leaking nonexistent Cairn.* calls', () => {
    const widgetCalls = [...REPLY_UI_VS_HTML_PROMPT.matchAll(/Cairn\.([a-z]+)\(/g)].map(
      (match) => match[1],
    );
    expect(widgetCalls).toEqual(['bars', 'lines']);
  });

  it('documents selected/checked ARIA states on widget controls and final title truth check', () => {
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('<button aria-selected="true">');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('role="switch" aria-checked="true"');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('<button class="k-row" aria-selected="true">');
    expect(REPLY_UI_VS_HTML_PROMPT).toContain('the title is true');
  });
});
