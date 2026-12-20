import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommitInput } from '../src/resources/provider-editors.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
});

function reactPropsOf(node: ElementNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const value: unknown = key ? Reflect.get(node, key) : undefined;
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function mountHost(host: unknown): Root {
  return createRoot(host as Element);
}

function findInput(host: ElementNode): ElementNode {
  const input = descendants(host).find((node) => node.tagName === 'INPUT');
  if (!input) throw new Error('input not found');
  return input;
}

describe('CommitInput Escape cancellation', () => {
  it('stops Escape propagation and does not commit when blur fires synchronously on Escape', () => {
    const dom = installDom();
    const onCommit = vi.fn();
    root = mountHost(dom.host);

    act(() => {
      root?.render(
        h(CommitInput, {
          label: '地址',
          value: 'https://api.example.com/v1',
          onCommit,
        }),
      );
    });

    const input = findInput(dom.host);
    expect(input.value).toBe('https://api.example.com/v1');

    act(() => {
      input.value = 'https://draft.example.com/v1';
      const props = reactPropsOf(input);
      (
        props.onChange as (event: {
          target: ElementNode;
          currentTarget: ElementNode;
          nativeEvent: TestEvent;
        }) => void
      )({
        target: input,
        currentTarget: input,
        nativeEvent: new TestEvent('input'),
      });
    });
    expect(input.value).toBe('https://draft.example.com/v1');

    const propsBeforeEscape = reactPropsOf(input);
    const escapeEvent = new TestEvent('keydown', { key: 'Escape' });
    const stopPropagation = vi.fn(() => escapeEvent.stopPropagation());
    const preventDefault = vi.fn(() => escapeEvent.preventDefault());

    act(() => {
      (
        propsBeforeEscape.onKeyDown as (event: {
          key: string;
          target: ElementNode;
          currentTarget: ElementNode;
          nativeEvent: TestEvent;
          stopPropagation: () => void;
          preventDefault: () => void;
        }) => void
      )({
        key: 'Escape',
        target: input,
        currentTarget: input,
        nativeEvent: escapeEvent,
        stopPropagation,
        preventDefault,
      });
      (
        propsBeforeEscape.onBlur as (event: {
          target: ElementNode;
          currentTarget: ElementNode;
          nativeEvent: TestEvent;
        }) => void
      )({
        target: input,
        currentTarget: input,
        nativeEvent: new TestEvent('blur'),
      });
    });

    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
    expect(input.value).toBe('https://api.example.com/v1');

    act(() => {
      input.value = 'https://saved.example.com/v1';
      const propsAfterEscape = reactPropsOf(input);
      (
        propsAfterEscape.onChange as (event: {
          target: ElementNode;
          currentTarget: ElementNode;
          nativeEvent: TestEvent;
        }) => void
      )({
        target: input,
        currentTarget: input,
        nativeEvent: new TestEvent('input'),
      });
    });
    act(() => {
      const propsBeforeBlur = reactPropsOf(input);
      (
        propsBeforeBlur.onBlur as (event: {
          target: ElementNode;
          currentTarget: ElementNode;
          nativeEvent: TestEvent;
        }) => void
      )({
        target: input,
        currentTarget: input,
        nativeEvent: new TestEvent('blur'),
      });
    });

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('https://saved.example.com/v1');
  });

  it('allows Escape to propagate when there is no active draft or error', () => {
    const dom = installDom();
    const onCommit = vi.fn();
    root = mountHost(dom.host);

    act(() => {
      root?.render(
        h(CommitInput, {
          label: '地址',
          value: 'https://api.example.com/v1',
          onCommit,
        }),
      );
    });

    const input = findInput(dom.host);
    const props = reactPropsOf(input);
    const escapeEvent = new TestEvent('keydown', { key: 'Escape' });
    const stopPropagation = vi.fn(() => escapeEvent.stopPropagation());

    act(() => {
      (
        props.onKeyDown as (event: {
          key: string;
          target: ElementNode;
          currentTarget: ElementNode;
          nativeEvent: TestEvent;
          stopPropagation: () => void;
          preventDefault: () => void;
        }) => void
      )({
        key: 'Escape',
        target: input,
        currentTarget: input,
        nativeEvent: escapeEvent,
        stopPropagation,
        preventDefault: () => escapeEvent.preventDefault(),
      });
    });

    expect(stopPropagation).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });
});
