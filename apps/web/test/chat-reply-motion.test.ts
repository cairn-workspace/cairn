import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import { QuickReplies } from '../src/coordinator/quick-replies.js';
import { LiveRow } from '../src/components/chat/live-row.js';
import {
  animateTypingToReplyMorph,
  computeTypingMorphClip,
} from '../src/components/continuity-motion.js';
import { recordArrivals } from '../src/components/growth.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { I18nProvider } from '../src/i18n/provider.js';

const APP_CSS = resolve(import.meta.dirname, '../src/styles/app.css');
const MESSAGE_BUBBLE = resolve(import.meta.dirname, '../src/components/chat/message-bubble.tsx');
const CHIEF_CONVERSATION = resolve(import.meta.dirname, '../src/coordinator/chief-conversation.tsx');
const CHIEF_MESSAGE_ROWS = resolve(import.meta.dirname, '../src/coordinator/chief-message-rows.tsx');
const CONTINUITY_MOTION = resolve(import.meta.dirname, '../src/components/continuity-motion.ts');
const MOTION_DOC = resolve(import.meta.dirname, '../../../apps/web/design/surfaces/motion.md');

function renderWithChat(children: ReactNode): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client,
      children: createElement(LiveDataContext.Provider, {
        value: {
          live: false,
          teamId: 'team-1',
          userName: 'ian',
          user: { displayName: 'ian', avatarUrl: null },
          instanceQuery: undefined,
        },
        children: createElement(MemoryRouter, {
          children: createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(MessageScrollerProvider, {
              children: createElement(MessageScroller, { children }),
            }),
          }),
        }),
      }),
    }),
  );
}

function classAttr(html: string, attrMatch: string): string {
  const tag = new RegExp(`<div[^>]*${attrMatch}[^>]*>`).exec(html)?.[0] ?? '';
  return /\bclass="([^"]*)"/.exec(tag)?.[1] ?? '';
}

describe('S12 live chat send, reply, typing pill, and quick-reply motion', () => {
  test('defines bounded message-enter (160ms with scale), reply-enter, and staggered chip-enter with reduced-motion guards', () => {
    const css = readFileSync(APP_CSS, 'utf8');
    const msgFrame = /@keyframes\s+message-enter\s*\{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(msgFrame).toContain('scale(');
    expect(msgFrame).toContain('translateY(');

    const msgUtil = /@utility\s+message-enter\s*\{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(msgUtil).toContain('160ms');
    expect(msgUtil).toContain('prefers-reduced-motion: reduce');

    const replyUtil = /@utility\s+reply-enter\s*\{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(css).toContain('@keyframes reply-enter');
    expect(replyUtil).toContain('animation: none');
    expect(replyUtil).toContain('prefers-reduced-motion: reduce');

    const chipUtil = /@utility\s+chip-enter\s*\{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(css).toContain('@keyframes chip-enter');
    expect(chipUtil).toContain('--chip-i');
    expect(chipUtil).toContain('animation: none');
    expect(chipUtil).toContain('prefers-reduced-motion: reduce');

    const doc = readFileSync(MOTION_DOC, 'utf8');
    expect(doc).toContain('message-enter');
    expect(doc).toContain('reply-enter');
    expect(doc).toContain('chip-enter');
  });

  test('renders reply-enter on inner reply bubble while keeping outer chief-reply wrapper transform-free', () => {
    const bubbleSrc = readFileSync(MESSAGE_BUBBLE, 'utf8');
    expect(bubbleSrc).toContain('transition-[opacity]');
    expect(bubbleSrc).not.toContain('transition-all');

    const mdHtml = renderWithChat(
      createElement(ChiefStreamRow, {
        item: { kind: 'robot', id: 'r-new', markdown: '你好，已准备好。', seconds: '' },
        entering: true,
      }),
    );
    expect(classAttr(mdHtml, 'data-testid="chief-reply"')).not.toContain('reply-enter');
    expect(classAttr(mdHtml, 'data-slot="message-bubble"')).toContain('reply-enter');

    const steadyHtml = renderWithChat(
      createElement(ChiefStreamRow, {
        item: { kind: 'robot', id: 'r-old', markdown: '历史消息', seconds: '' },
        entering: false,
      }),
    );
    expect(classAttr(steadyHtml, 'data-slot="message-bubble"')).not.toContain('reply-enter');

    const plainHtml = renderWithChat(
      createElement(ChiefStreamRow, {
        item: {
          kind: 'robot',
          id: 'r-plain',
          paragraphs: [[{ text: '纯文本回复' }]],
          seconds: '',
        },
        entering: true,
      }),
    );
    expect(classAttr(plainHtml, 'data-testid="chief-reply"')).not.toContain('reply-enter');
    expect(classAttr(plainHtml, 'data-slot="reply-bubble"')).toContain('reply-enter');

    const liveHtml = renderWithChat(
      createElement(LiveRow, { variant: 'chief', label: '正在思考…' }),
    );
    expect(liveHtml).toContain('reply-enter');

    const quickHtml = renderWithChat(
      createElement(QuickReplies, {
        replies: ['继续', '先看看'],
        hidden: false,
        onSend: () => {},
        onPreview: () => {},
      }),
    );
    expect(quickHtml).toContain('chip-enter');
    expect(quickHtml).toContain('--chip-i:0');
    expect(quickHtml).toContain('--chip-i:1');
  });

  test('tailOnly arrival tracking ignores prepended earlier history and animates only appended live replies', () => {
    const known = new Set(['r1', 'r2']);
    const arrived = new Map<string, number>();

    recordArrivals(known, arrived, ['old-1', 'old-2', 'r1', 'r2'], 1000, true);
    expect([...arrived.keys()]).toEqual([]);
    expect(known.has('old-1')).toBe(true);

    recordArrivals(known, arrived, ['old-1', 'old-2', 'r1', 'r2', 'r3'], 1050, true);
    expect([...arrived.keys()]).toEqual(['r3']);

    const replacedKnown = new Set(['other-1']);
    const replacedArrived = new Map<string, number>();
    recordArrivals(replacedKnown, replacedArrived, ['switched-a', 'switched-b'], 1100, true);
    expect([...replacedArrived.keys()]).toEqual([]);

    const emptyKnown = new Set<string>();
    const firstArrived = new Map<string, number>();
    recordArrivals(emptyKnown, firstArrived, ['first-reply'], 1200, true);
    expect([...firstArrived.keys()]).toEqual(['first-reply']);

    const convSrc = readFileSync(CHIEF_CONVERSATION, 'utf8');
    expect(convSrc).toContain('chief.threadId ?? chief.threadTitle');
    expect(convSrc).toContain('tailOnly: true');
  });

  test('morphs typing pill smoothly into Coordinator reply bubble without blink', () => {
    expect(computeTypingMorphClip({ width: 54, height: 38 }, { width: 420, height: 76 }, '18px')).toEqual([
      'inset(0px 366px 38px 0px round 18px)',
      'inset(0px 0px 0px 0px round 18px)',
    ]);

    let calls = 0;
    let capturedFrames: unknown = null;
    const mockAnim = {
      addEventListener() {},
      cancel() {},
    } as unknown as Animation;
    const mockBubble = {
      children: [],
      getBoundingClientRect: () => ({ width: 320, height: 64 }),
      animate(frames: unknown) {
        calls += 1;
        capturedFrames = frames;
        return mockAnim;
      },
    } as unknown as HTMLElement;

    expect(
      animateTypingToReplyMorph(mockBubble, { width: 54, height: 38 }, { reducedMotion: true }),
    ).toBeNull();
    expect(calls).toBe(0);

    const anim = animateTypingToReplyMorph(
      mockBubble,
      { width: 54, height: 38 },
      { reducedMotion: false },
    );
    expect(anim).toBe(mockAnim);
    expect(calls).toBe(1);
    expect(capturedFrames).toEqual([
      { clipPath: 'inset(0px 266px 26px 0px round 18px)' },
      { clipPath: 'inset(0px 0px 0px 0px round 18px)' },
    ]);

    const css = readFileSync(APP_CSS, 'utf8');
    expect(css).toContain('[data-typing-morph="true"]');
    expect(readFileSync(CHIEF_MESSAGE_ROWS, 'utf8')).toContain('useTypingToReplyMorph');
    const motionSrc = readFileSync(CONTINUITY_MOTION, 'utf8');
    const hookSrc = motionSrc.slice(motionSrc.indexOf('export function useTypingToReplyMorph'));
    expect(hookSrc).not.toContain('addEventListener');
  });
});
