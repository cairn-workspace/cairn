import { describe, expect, test } from 'vitest';
import { inAppHref, inAppTo, sameSurfaceTo } from '../src/nav/app-nav.js';

const BOARD = 'project=p1&chat=1&pane=memory&tab=scheduled&task=T1&thread=th&msg=m1&memories=1&memoryId=x&artifact=a';

describe('inAppTo: the one decision of which params survive a move to another surface', () => {
  test('#5574 board params never reach settings, from the sidebar, search, palette or a link alike', () => {
    for (const destination of ['/app/settings', '/app/settings/account', '/app/settings/routing#coordinator']) {
      const target = inAppTo(destination, `?${BOARD}&scenario=s&sim=1`);
      expect(target.search).toBe('?scenario=s&sim=1');
    }
  });

  test('#5571 a project switch drops every conversation param and keeps the global ones', () => {
    const params = Object.fromEntries(
      new URLSearchParams(inAppTo('/app?project=p2&chat=1', `?${BOARD}&scenario=home-c`).search),
    );
    expect(params).toEqual({ scenario: 'home-c', project: 'p2', chat: '1' });
  });

  test('carry is honoured only for the Coordinator home', () => {
    expect(inAppTo('/app', '?pane=tasks&scenario=a', { carry: ['pane'] }).search).toBe('?scenario=a&pane=tasks');
    expect(inAppTo('/app/settings', '?pane=tasks', { carry: ['pane'] }).search).toBe('');
    expect(inAppTo('/app/project/p1/settings', '?pane=tasks', { carry: ['pane'] }).search).toBe('');
  });

  test('the current scenario wins over a stale one in the destination, and the hash stays', () => {
    expect(inAppTo('/app/settings/skills?skill=x&scenario=old', '?scenario=new')).toEqual({
      pathname: '/app/settings/skills',
      search: '?scenario=new&skill=x',
      hash: '',
    });
    expect(inAppHref('/app/settings/routing#coordinator', '?pane=tasks&sim=1')).toBe(
      '/app/settings/routing?sim=1#coordinator',
    );
  });
});

describe('sameSurfaceTo: a move that stays on the surface keeps its own params', () => {
  test('keeps every param, applies the edit, and moves a legacy URL to its new path', () => {
    expect(sameSurfaceTo({ pathname: '/app/settings/skills', search: '?skill=a&tab=x' }).search).toBe('?skill=a&tab=x');
    const edited = sameSurfaceTo({ pathname: '/app/settings/machines', search: '?scope=m1' }, (params) => {
      params.set('machine', 'm2');
      return params;
    });
    expect(edited).toEqual({ pathname: '/app/settings/machines', search: '?scope=m1&machine=m2', hash: '' });
  });
});
