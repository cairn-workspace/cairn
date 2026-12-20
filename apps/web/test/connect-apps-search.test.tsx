import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { ConnectAppsView } from '../src/resources/connect-apps/connect-apps-view.js';
import type { DirectoryAppItem } from '../src/resources/connect-apps/directory-merge.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

const ITEMS: DirectoryAppItem[] = [
  {
    id: 'github',
    directoryKey: 'composio:github',
    name: 'GitHub',
    description: 'Code hosting',
    categories: ['code'],
    source: 'composio',
    logoUrl: null,
    composioSlug: 'github',
    flagshipRank: 1,
  },
  {
    id: 'slack',
    directoryKey: 'composio:slack',
    name: 'Slack',
    description: 'Team messaging',
    categories: ['communication'],
    source: 'composio',
    logoUrl: null,
    composioSlug: 'slack',
    flagshipRank: 2,
  },
];

let root: Root | null = null;

afterEach(() => {
  if (root !== null) {
    flushSync(() => root?.unmount());
    root = null;
  }
});

function reactPropsOf(node: ElementNode): Record<string, unknown> | undefined {
  const key = Object.keys(node).find((name) => name.startsWith('__reactProps'));
  return key ? (node as unknown as Record<string, Record<string, unknown>>)[key] : undefined;
}

function mountConnectApps(onOuterKeyDown?: (event: unknown) => void) {
  const { host } = installDom();
  root = createRoot(host as unknown as Element);
  flushSync(() => {
    root?.render(
      h(I18nProvider, {
        initialLocale: 'zh',
        children: h(
          'div',
          { onKeyDown: onOuterKeyDown },
          h(ConnectAppsView, {
            items: ITEMS,
            connectors: [],
            local: [],
            authorizing: null,
            onConnectCatalog: vi.fn(),
            onConnectComposio: vi.fn(),
            onManageConnector: vi.fn(),
            onOpenPlugins: vi.fn(),
          }),
        ),
      }),
    );
  });
  const input = descendants(host).find(
    (node) => node.getAttribute('data-testid') === 'connect-apps-search',
  );
  if (input === undefined) throw new Error('connect-apps-search input not found');
  return { host, input };
}

function setInputValue(input: ElementNode, value: string) {
  const onChange = reactPropsOf(input)?.onChange as
    | ((e: { target: { value: string }; currentTarget: { value: string } }) => void)
    | undefined;
  flushSync(() => {
    onChange?.({ target: { value }, currentTarget: { value } });
  });
}

function fireKeyDown(target: ElementNode, key: string) {
  const event = {
    key,
    target,
    currentTarget: target,
    defaultPrevented: false,
    stopped: false,
    nativeEvent: { isComposing: false, keyCode: 0 },
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
  };
  let cur: ElementNode | null = target;
  while (cur !== null && !event.stopped) {
    const onKeyDown = reactPropsOf(cur)?.onKeyDown as ((e: typeof event) => void) | undefined;
    if (onKeyDown !== undefined) {
      flushSync(() => {
        onKeyDown(event);
      });
    }
    cur = cur.parentNode;
  }
  return event;
}

describe('ConnectAppsView search input', () => {
  it('avoids native type="search" and restores focus when clicking the clear button', () => {
    const { host, input } = mountConnectApps();
    expect(input.type).not.toBe('search');
    expect(input.getAttribute('type')).not.toBe('search');

    setInputValue(input, 'github');
    const clearBtn = descendants(host).find(
      (node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === '清空搜索',
    );
    expect(clearBtn).toBeDefined();
    clearBtn?.focus();

    flushSync(() => {
      clearBtn?.dispatchEvent(new TestEvent('click'));
    });

    expect(input.value).toBe('');
    expect(input.focus).toHaveBeenCalled();
  });

  it('clears query on Escape without bubbling to outer DialogShell and keeps focus in input', () => {
    const outerKeyDown = vi.fn();
    const { input } = mountConnectApps(outerKeyDown);
    input.focus();
    setInputValue(input, 'github');
    expect(input.value).toBe('github');

    const esc = fireKeyDown(input, 'Escape');

    expect(esc.defaultPrevented).toBe(true);
    expect(esc.stopped).toBe(true);
    expect(outerKeyDown).not.toHaveBeenCalled();
    expect(input.value).toBe('');
    expect(input.ownerDocument?.activeElement).toBe(input);

    fireKeyDown(input, 'Escape');
    expect(outerKeyDown).toHaveBeenCalledTimes(1);
  });
});
