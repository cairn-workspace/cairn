import { describe, expect, it } from 'vitest';
import { panelStateParams } from '../src/board/panel-state-params.js';
import { settingsSectionRootTo } from '../src/settings/settings-href.js';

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
  it('carries only the global scenario and sim params to the next section', () => {
    expect(settingsSectionRootTo('account', '?tab=routing&item=x&skill=y&scenario=a&sim=b')).toEqual(
      { pathname: '/app/settings/account', search: '?scenario=a&sim=b' },
    );
    expect(settingsSectionRootTo('machines', '?tab=routing').search).toBe('');
  });
});
