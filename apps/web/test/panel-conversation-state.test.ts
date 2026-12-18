import { describe, expect, it } from 'vitest';
import { panelStateParams } from '../src/board/panel-state-params.js';
import { settingsSectionTo } from '../src/settings/settings-href.js';

describe('collapsing the drawer (#5530)', () => {
  it('drops the memory deep-link params so the drawer stays closed', () => {
    const params = panelStateParams(new URLSearchParams('memories=1&memoryId=m1&pane=memory'), {
      pane: null,
      file: null,
      taskId: null,
    });
    expect(params.toString()).toBe('');
  });

  it('keeps the memory deep-link while the memory pane is the target', () => {
    const params = panelStateParams(new URLSearchParams('memories=1&memoryId=m1'), {
      pane: 'memory',
      file: null,
    });
    expect(params.get('memories')).toBe('1');
    expect(params.get('pane')).toBe('memory');
  });
});

describe('switching a settings section (#5539)', () => {
  it('carries only scenario and sim from the current section, plus the target section\'s own params', () => {
    expect(settingsSectionTo('account', '?tab=routing&item=x&scenario=a&sim=b', '')).toEqual({
      pathname: '/app/settings/account',
      search: '?scenario=a&sim=b',
    });
    expect(settingsSectionTo('skills', '?tab=routing&scenario=a', '?skill=code-review&scenario=old').search).toBe(
      '?skill=code-review&scenario=a',
    );
  });
});
