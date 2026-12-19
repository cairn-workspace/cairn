import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { mapChiefStream, type MessageRow } from '../src/api/mappers.js';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import { MachineIdentityContext } from '../src/components/machine-identity-context.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { I18nProvider } from '../src/i18n/provider.js';

const machine = (id: string, name: string) => ({ id, name, displayName: name, capabilities: null });

const MACHINES = [machine('m1', 'MacBook'), machine('m2', 'Mac mini')];

function render(children: ReactNode): string {
  const client = new QueryClient();
  client.setQueryData(['machines', 'team-1'], MACHINES);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client,
      children: createElement(MachineIdentityContext.Provider, {
        value: MACHINES,
        children: createElement(LiveDataContext.Provider, {
        value: {
          live: false,
          teamId: 'team-1',
          userName: 'me',
          user: { displayName: 'me', avatarUrl: null },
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
    }),
  );
}

function row(id: string, role: MessageRow['role'], content: unknown): MessageRow {
  return { id, role, content, createdAt: Date.now() - 60_000 };
}

const ranOn = (machineId: string) =>
  JSON.stringify({ kind: 'chief_turn_machine', stepId: 'step-1', machineId });

function replyMeta(machineIds: string[]): string {
  const items = mapChiefStream([
    ...machineIds.map((id, i) => row(`ran-${i}`, 'system', ranOn(id))),
    row('assistant', 'assistant', 'Done.'),
  ]);
  const reply = items.find((item) => item.kind === 'robot');
  if (reply === undefined) throw new Error('no reply');
  const html = render(createElement(ChiefStreamRow, { item: reply }));
  return /data-testid="msg-stamp"[^>]*>([^<]*)</.exec(html)?.[1] ?? '';
}

describe('Coordinator reply meta machine name', () => {
  test('a reply whose calls ran on a machine shows its name beside the time', () => {
    expect(replyMeta(['m1'])).toMatch(/ · MacBook$/);
  });

  test('a turn that used two machines shows both in order', () => {
    expect(replyMeta(['m1', 'm2'])).toMatch(/ · MacBook → Mac mini$/);
  });

  test('a reply that used no machine shows only the time', () => {
    expect(replyMeta([])).not.toContain('·');
  });

  test('a fallback turn renders a NoticeLine naming the offline preferred runner and backup runner', () => {
    const items = mapChiefStream([
      row(
        'ran-fallback',
        'system',
        JSON.stringify({
          kind: 'chief_turn_machine',
          stepId: 'step-1',
          machineId: 'm2',
          fallbackFromMachineId: 'm1',
        }),
      ),
      row('assistant', 'assistant', 'Done.'),
    ]);
    const note = items.find((item) => item.kind === 'note' && item.machineVars !== undefined);
    expect(note).toBeDefined();
    const html = render(createElement(ChiefStreamRow, { item: note! }));
    expect(html).toContain('data-testid="chief-note"');
    expect(html).toContain('MacBook 离线，这轮改在 Mac mini 上运行');
  });

  test('a normal turn without fallbackFromMachineId does not emit a fallback NoticeLine', () => {
    const items = mapChiefStream([
      row('ran-normal', 'system', ranOn('m1')),
      row('assistant', 'assistant', 'Done.'),
    ]);
    expect(items.some((item) => item.kind === 'note')).toBe(false);
  });

  test('a deleted machine in fallbackFromMachineId falls back gracefully to its id', () => {
    const items = mapChiefStream([
      row(
        'ran-fallback-missing',
        'system',
        JSON.stringify({
          kind: 'chief_turn_machine',
          stepId: 'step-1',
          machineId: 'm2',
          fallbackFromMachineId: 'deleted-host',
        }),
      ),
      row('assistant', 'assistant', 'Done.'),
    ]);
    const note = items.find((item) => item.kind === 'note' && item.machineVars !== undefined);
    expect(note).toBeDefined();
    const html = render(createElement(ChiefStreamRow, { item: note! }));
    expect(html).toContain('deleted-host 离线，这轮改在 Mac mini 上运行');
  });
});
