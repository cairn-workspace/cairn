import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { useNewGroupDialog } from '../src/board/sidebar-project-menu.js';
import { installDom } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('a 新建分组 dialog left open in one conversation does not reopen in the next (#5582)', () => {
  const { host } = installDom();
  let open = false;
  let setOpen: (next: boolean) => void = () => {};
  function Probe({ conversationKey }: { conversationKey: string | null }) {
    const [isOpen, set] = useNewGroupDialog(conversationKey);
    open = isOpen;
    setOpen = set;
    return null;
  }
  const root = createRoot(host as unknown as HTMLElement);
  flushSync(() => root.render(h(Probe, { conversationKey: 'demo-web-app' })));
  flushSync(() => setOpen(true));
  expect(open).toBe(true);
  flushSync(() => root.render(h(Probe, { conversationKey: null })));
  expect(open).toBe(false);
  flushSync(() => root.render(h(Probe, { conversationKey: 'mobile-notes' })));
  expect(open).toBe(false);
  flushSync(() => root.render(h(Probe, { conversationKey: 'demo-web-app' })));
  expect(open).toBe(false);
  flushSync(() => root.unmount());
});
