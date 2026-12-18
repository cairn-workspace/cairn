import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SidebarProjectGroupHeader,
  SidebarProjectRow,
} from '../src/components/shell/sidebar-project.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { descendants, installDom, TestEvent } from './mini-dom.js';

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
});

function setupDom() {
  const { host } = installDom();
  Object.defineProperty(HTMLElement.prototype, 'select', {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
  return { host };
}

function ProjectRowHarness({
  onCommit,
  onCancel,
}: {
  onCommit: (next: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState('Demo Web App');
  const [editing, setEditing] = useState(true);
  return (
    <TooltipProvider>
      <SidebarProjectRow
        name={name}
        rename={
          editing
            ? {
                label: '项目名称',
                onCancel: () => {
                  setEditing(false);
                  onCancel();
                },
                onCommit: (next) => {
                  setName(next);
                  setEditing(false);
                  onCommit(next);
                },
              }
            : null
        }
      />
      <button type="button" data-testid="outside-target">
        Outside
      </button>
    </TooltipProvider>
  );
}

function GroupHeaderHarness({
  onCommit,
  onCancel,
}: {
  onCommit: (next: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState('Core');
  const [editing, setEditing] = useState(true);
  return (
    <TooltipProvider>
      <SidebarProjectGroupHeader
        name={name}
        expanded={true}
        count={2}
        onToggle={() => undefined}
        rename={
          editing
            ? {
                label: '分组名称',
                onCancel: () => {
                  setEditing(false);
                  onCancel();
                },
                onCommit: (next) => {
                  setName(next);
                  setEditing(false);
                  onCommit(next);
                },
              }
            : null
        }
      />
    </TooltipProvider>
  );
}

function dispatchKeyDown(target: ReturnType<typeof descendants>[number], key: string) {
  act(() => {
    target.dispatchEvent(new TestEvent('keydown', { key }));
  });
}

describe('Sidebar inline rename focus restoration (#5573)', () => {
  it('restores focus to the project row button when Escape cancels rename', () => {
    const { host } = setupDom();
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    root = createRoot(host as never);
    act(() => {
      root?.render(<ProjectRowHarness onCommit={onCommit} onCancel={onCancel} />);
    });

    const input = descendants(host).find((node) => node.tagName === 'INPUT');
    expect(input).toBeDefined();
    expect(Object.is(document.activeElement, input)).toBe(true);

    dispatchKeyDown(input!, 'Escape');

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
    const rowButton = descendants(host).find(
      (node) => node.getAttribute('data-slot') === 'sidebar-project-row',
    );
    expect(rowButton).toBeDefined();
    expect(Object.is(document.activeElement, rowButton)).toBe(true);
  });

  it('restores focus to the project row button when Enter commits rename', () => {
    const { host } = setupDom();
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    root = createRoot(host as never);
    act(() => {
      root?.render(<ProjectRowHarness onCommit={onCommit} onCancel={onCancel} />);
    });

    const input = descendants(host).find((node) => node.tagName === 'INPUT');
    expect(input).toBeDefined();
    Reflect.set(input!, 'value', 'Renamed App');

    dispatchKeyDown(input!, 'Enter');

    expect(onCommit).toHaveBeenCalledWith('Renamed App');
    const rowButton = descendants(host).find(
      (node) => node.getAttribute('data-slot') === 'sidebar-project-row',
    );
    expect(rowButton).toBeDefined();
    expect(Object.is(document.activeElement, rowButton)).toBe(true);
  });

  it('does not steal focus back when rename ends via blur', () => {
    const { host } = setupDom();
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    root = createRoot(host as never);
    act(() => {
      root?.render(<ProjectRowHarness onCommit={onCommit} onCancel={onCancel} />);
    });

    const input = descendants(host).find((node) => node.tagName === 'INPUT');
    const outside = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'outside-target',
    );
    expect(input).toBeDefined();
    expect(outside).toBeDefined();

    outside!.focus();
    act(() => {
      input!.dispatchEvent(new TestEvent('focusout'));
    });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(Object.is(document.activeElement, outside)).toBe(true);
  });

  it('restores focus to the group header button when Escape cancels group rename', () => {
    const { host } = setupDom();
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    root = createRoot(host as never);
    act(() => {
      root?.render(<GroupHeaderHarness onCommit={onCommit} onCancel={onCancel} />);
    });

    const input = descendants(host).find((node) => node.tagName === 'INPUT');
    expect(input).toBeDefined();
    expect(Object.is(document.activeElement, input)).toBe(true);

    dispatchKeyDown(input!, 'Escape');

    expect(onCancel).toHaveBeenCalledTimes(1);
    const groupButton = descendants(host).find(
      (node) => node.getAttribute('data-slot') === 'sidebar-group-row',
    );
    expect(groupButton).toBeDefined();
    expect(Object.is(document.activeElement, groupButton)).toBe(true);
  });
});
