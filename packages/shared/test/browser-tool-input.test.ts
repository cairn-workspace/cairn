import { describe, expect, test } from 'vitest';
import {
  extractBrowserRef,
  repairBrowserToolInput,
  repairOwnBrowserCommands,
} from '../src/tools/browser-tool-input.js';

describe('browser-tool-input shared repair layer', () => {
  test('extracts target refs from full snapshot lines and object wrappers', () => {
    expect(repairBrowserToolInput('click', { target: '3:main:12 link "Travel"' })).toEqual({
      value: { target: { kind: 'ref', ref: '3:main:12', revision: 3 } },
    });
    expect(repairBrowserToolInput('click', { ref: '- link "Travel" [ref=e12]' })).toEqual({
      value: { target: { kind: 'ref', ref: '@e12' } },
    });
    expect(repairBrowserToolInput('click', { target: { ref: '3:main:12 link "Travel"' } })).toEqual(
      {
        value: { target: { kind: 'ref', ref: '3:main:12', revision: 3 } },
      },
    );
    expect(repairBrowserToolInput('click', { target: { css: '#main >> nth=2' } })).toEqual({
      value: { target: { kind: 'css', selector: '#main', nth: 2 } },
    });
    expect(
      repairBrowserToolInput('click', {
        target: { role: 'button', name: { name: 'Sign in', exact: true } },
      }),
    ).toEqual({
      value: { target: { kind: 'role', role: 'button', name: 'Sign in', exact: true } },
    });
    expect(extractBrowserRef('- textbox "Email" [ref=e4]: alice@example.com')).toBe('@e4');
    expect(extractBrowserRef('3:main:12 link "Travel"')).toBe('3:main:12');
  });

  test('normalizes type replace/clear booleans to mode and value alias to text', () => {
    expect(
      repairBrowserToolInput('type', { target: '@e1', value: 'alice', replace: true }),
    ).toEqual({
      value: { target: { kind: 'ref', ref: '@e1' }, text: 'alice', mode: 'replace' },
    });
    expect(repairBrowserToolInput('type', { target: '@e1', text: 'bob', clear: false })).toEqual({
      value: { target: { kind: 'ref', ref: '@e1' }, text: 'bob', mode: 'append' },
    });
  });

  test('normalizes wait_for dropping snapshot, redundant condition, Playwright states, and target states', () => {
    expect(
      repairBrowserToolInput('wait_for', {
        snapshot: true,
        condition: 'text',
        text: 'Done',
      }),
    ).toEqual({
      value: { text: 'Done' },
    });
    expect(repairBrowserToolInput('wait_for', { state: 'networkidle0' })).toEqual({
      value: { state: 'dom-quiet' },
    });
    expect(repairBrowserToolInput('wait_for', { target: '@e3', state: 'visible' })).toEqual({
      value: { target: { kind: 'ref', ref: '@e3' } },
    });
  });

  test('normalizes fill_fields value->text and infers shared revision', () => {
    expect(
      repairBrowserToolInput('fill_fields', {
        fields: [
          { ref: '3:main:12 textbox "Email"', value: 'a@b.c' },
          { ref: '3:main:14 textbox "Name"', value: 'Alice' },
        ],
      }),
    ).toEqual({
      value: {
        revision: 3,
        fields: [
          { ref: '3:main:12', text: 'a@b.c' },
          { ref: '3:main:14', text: 'Alice' },
        ],
      },
    });
  });

  test('unwraps { name, arguments }, converts snake_case, and drops tabId on open / browser_navigate', () => {
    expect(
      repairBrowserToolInput('open', {
        name: 'openbot_browser.open',
        arguments: { url: 'https://example.com', tab_id: 'tab-1' },
      }),
    ).toEqual({
      value: { url: 'https://example.com' },
    });
    expect(
      repairBrowserToolInput('browser_navigate', {
        name: 'browser_navigate',
        arguments: { url: 'https://example.com', tabId: 'tab-2' },
      }),
    ).toEqual({
      value: { url: 'https://example.com' },
    });
  });

  test('repairs browser_act wrapped actions and leaves secret tools untouched', () => {
    expect(
      repairBrowserToolInput('browser_act', {
        actions: [
          { kind: 'type', ref: '- textbox "User" [ref=e1]', value: 'alice', replace: true },
          { kind: 'submit_secret', ref: '@e2', secret: 'ACME_PASS' },
        ],
      }),
    ).toEqual({
      value: {
        actions: [
          { kind: 'type', ref: '@e1', text: 'alice', mode: 'replace' },
          { kind: 'submit_secret', ref: '@e2', secret: 'ACME_PASS' },
        ],
      },
    });
    const secretPayload = { target: '3:main:9 link "Ignore"', secret: 'MY_SECRET' };
    expect(repairBrowserToolInput('submit_secret', secretPayload)).toEqual({
      value: secretPayload,
    });
  });

  test('repairs user_computer_browser command scripts without clobbering tabs', () => {
    expect(
      repairOwnBrowserCommands([
        'open https://example.com --tab 5',
        'click - link "Sign in" [ref=e4]',
        'type @e7 "alice" --replace',
        'wait @e9 --visible',
      ]),
    ).toBe(['goto https://example.com', 'click e4', 'fill e7 "alice"', 'wait e9'].join('\n'));
  });

  test('keeps whitespace-sensitive css nth and wait ref repair behavior', () => {
    expect(repairBrowserToolInput('click', { target: { css: 'form input  >> nth=2' } })).toEqual({
      value: { target: { kind: 'css', selector: 'form input', nth: 2 } },
    });
    expect(
      repairOwnBrowserCommands(['wait - link "Travel" [ref=e12] --visible', 'wait @e9 --attached']),
    ).toBe('wait e12\nwait e9');
  });

  test.each([
    ['[ref=e1]x[ref=e2]', 'wait e2'],
    ['- [ref=e1]x[ref=e2]', 'wait e2'],
    ['-[ref=e12][ref=e1]', 'wait e1'],
  ])('keeps wait ref backtracking order for %s', (input, expected) => {
    expect(repairOwnBrowserCommands(`wait ${input}`)).toBe(expected);
  });

  test('keeps own browser type, fill, and select repair behavior', () => {
    expect(
      repairOwnBrowserCommands([
        'type css:.form input[name="email"] "alice@example.com" --clear=true',
        'fill css:.form input[name="email"] alice --append',
        "fill @e7 'bob' --replace=false",
        'type @e8 "hello world" --submit',
        'select @e9 "Option"  --SUBMIT',
      ]),
    ).toBe(
      [
        'fill css:.form input[name="email"] "alice@example.com"',
        'type css:.form input[name="email"] alice',
        "type e7 'bob'",
        'type e8 "hello world" --submit',
        'select e9 "Option"  --SUBMIT',
      ].join('\n'),
    );
  });
});
