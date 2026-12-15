import { beforeEach, expect, test, vi } from 'vitest';
import { ProjectHomeRedirect } from '../src/pages/project-redirect.js';

const route = vi.hoisted(() => ({ id: 'project-1' as string | undefined, search: '' }));

vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  Navigate: 'navigate',
  useParams: () => ({ id: route.id }),
  useSearchParams: () => [new URLSearchParams(route.search), vi.fn()],
}));

function redirectTarget(props: Parameters<typeof ProjectHomeRedirect>[0] = {}) {
  const element = ProjectHomeRedirect(props);
  const target = element.props.to as { pathname: string; search: string };
  return { pathname: target.pathname, params: Object.fromEntries(new URLSearchParams(target.search)) };
}

beforeEach(() => {
  route.id = 'project-1';
  route.search = '';
});

test('a scheduled project tab is kept and opens Advanced schedules', () => {
  route.search = '?scenario=home-c&tab=scheduled';
  expect(redirectTarget()).toEqual({
    pathname: '/app',
    params: {
      scenario: 'home-c',
      project: 'project-1',
      chat: '1',
      pane: 'memory',
      tab: 'scheduled',
    },
  });
});

test('the top-level schedules redirect opens Advanced schedules with tab preserved', () => {
  route.id = undefined;
  route.search = '?scenario=home-c';
  expect(redirectTarget({ tab: 'scheduled' })).toEqual({
    pathname: '/app',
    params: {
      scenario: 'home-c',
      pane: 'memory',
      tab: 'scheduled',
    },
  });
});

test('an unknown project tab is normalized back to the conversation', () => {
  route.search = '?scenario=home-c&tab=unknown';
  expect(redirectTarget()).toEqual({
    pathname: '/app',
    params: { scenario: 'home-c', project: 'project-1', chat: '1' },
  });
});
