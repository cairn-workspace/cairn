import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const SRC = new URL('../src/', import.meta.url).pathname;

const read = (rel: string) => readFileSync(`${SRC}${rel}`, 'utf8');
const appCss = read('styles/app.css');
const shadcnCss = read('styles/shadcn.css');
const motionCss = read('styles/motion.css');

const ruleBody = (css: string, name: string) => {
  const at = css.indexOf(`@utility ${name} {`);
  if (at < 0) return '';
  const rest = css.slice(at);
  return rest.slice(0, rest.indexOf('\n}') + 2);
};

describe('pick 2: RingSpinner is the loading.dev Ring', () => {
  const spinner = read('components/ui/ring-spinner.tsx');

  test('renders the Ring geometry, not a lucide loader', () => {
    expect(spinner).not.toMatch(/lucide|Loader2|LoaderCircle|animate-spin/);
    expect(spinner).toContain('opacity="0.2"');
    expect(spinner).toContain('strokeDasharray="16 46.8"');
    expect(spinner).toContain('strokeLinecap="round"');
    expect(spinner).toContain('spin-ring');
  });

  test('the registry spinner item stays pristine upstream', () => {
    const registry = read('components/ui/spinner.tsx');
    expect(registry).toContain('Loader2Icon');
    expect(registry).toContain('animate-spin');
    expect(registry).not.toContain('strokeDasharray');
  });

  test('every busy indicator consumes the Ring adapter', () => {
    const consumers = [
      'board/archived-project-bar.tsx',
      'board/first-run-setup.tsx',
      'board/local-provider-import.tsx',
      'board/setup-prompt.tsx',
      'chief/approval-card.tsx',
      'chief/turn-failure.tsx',
      'components/ui/toaster.tsx',
      'overlay/token-gate.tsx',
      'pages/project-settings-page.tsx',
      'resources/antigravity-subscriptions.tsx',
      'components/sign-in-view.tsx',
      'resources/provider-editors.tsx',
      'resources/upstream-model-picker.tsx',
    ];
    for (const rel of consumers) {
      const src = read(rel);
      expect(src).toContain('ring-spinner.js');
      expect(src).not.toMatch(/components\/ui\/spinner\.js/);
      expect(src).toContain('<RingSpinner');
    }
  });

  test('spin is the 800ms linear turn, off under reduced motion', () => {
    const util = ruleBody(appCss, 'spin-ring');
    expect(util).toContain('prefers-reduced-motion: no-preference');
    expect(util).toContain('spin-ring-rotate var(--dur-spin) linear infinite');
    expect(shadcnCss).toMatch(/--dur-spin:\s*800ms/);
  });

  test('keeps the MIT attribution in a NOTICE file', () => {
    const notice = `${SRC}components/ui/spinner.NOTICE.md`;
    expect(existsSync(notice)).toBe(true);
    const text = readFileSync(notice, 'utf8');
    expect(text).toContain('Jakub Krehel');
    expect(text).toContain('da6f2e6');
    expect(text).toContain('MIT');
  });

  test('no lucide loader stands in for a busy Button anymore', () => {
    const approvalCard = read('chief/approval-card.tsx');
    expect(approvalCard).not.toContain('LoaderCircle');
    expect(approvalCard).toContain('data-icon="inline-start"');
    expect(approvalCard).toContain('RingSpinner');
  });
});

describe('pick 3: a press tints in the same frame and never moves the control (plan D7)', () => {
  const at = appCss.indexOf('/* Press (plan D7');
  const pressBlock = at < 0 ? '' : appCss.slice(at, appCss.indexOf('@utility grow-pop {', at));
  const pressCode = pressBlock.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selectorPart: string) => {
    const i = pressBlock.indexOf(selectorPart);
    if (i < 0) return '';
    return pressBlock.slice(i, pressBlock.indexOf('}', i) + 1);
  };

  test('one shared, unlayered press block lives in app.css and no colour transition is left on controls', () => {
    expect(pressBlock).not.toBe('');
    expect(rule('[data-segmented="option"],\n  [role="tab"],\n  .icon-plate\n')).toMatch(/transition: none;/);
    expect(motionCss).not.toMatch(/\[data-slot="button"\]:not\(:disabled\)[^{]*\{\s*transition:/);
    expect(motionCss).not.toContain('110ms');
    expect(appCss).not.toMatch(/\.panel-round-btn::before|\.chat-head-pill::before/);
    expect(motionCss).not.toMatch(/\.panel-round-btn::before|\.chat-head-pill::before/);
  });

  test('no press rule scales, translates or transforms a control', () => {
    expect(pressCode).not.toMatch(/(?<![\w-])(?:scale|transform|translate|rotate)\s*:/);
  });

  test('every face steps by a token: plate, raised veil, accent veil, row and menu', () => {
    expect(pressBlock).toContain('background-color: var(--menu-hover);');
    expect(pressBlock).toContain('background-color: var(--menu-press);');
    expect(pressBlock).toContain('linear-gradient(var(--raised-hover), var(--raised-hover))');
    expect(pressBlock).toContain('linear-gradient(var(--tonal-hover), var(--tonal-hover))');
    expect(pressBlock).toContain('linear-gradient(var(--raised-press), var(--raised-press))');
    expect(pressBlock).toContain('linear-gradient(var(--primary-hover), var(--primary-hover))');
    expect(pressBlock).toContain('linear-gradient(var(--primary-press), var(--primary-press))');
    expect(pressBlock).toContain('background-color: var(--sidebar-hover);');
    expect(pressBlock).toContain('background-color: var(--sidebar-press);');
    expect(pressCode).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);
  });

  test('hover lives behind (hover: hover); the press answers :active and an open menu', () => {
    expect(pressBlock).toMatch(/@media \(hover: hover\) \{\s*:is\(:is\(button, a, \[role="button"\]\)\[data-variant="ghost"\]/);
    expect(pressBlock).toMatch(
      /:is\(\s*:active,\s*\[data-pressed\],\s*\[data-popup-open\],\s*\[aria-pressed="true"\],\s*\.icon-plate\[aria-expanded="true"\]\s*\)/,
    );
  });

  test('the press tokens exist in both themes', () => {
    for (const name of ['--tonal', '--tonal-hover', '--primary-hover', '--primary-press', '--raised-hover', '--raised-press', '--menu-hover', '--menu-press', '--sidebar-hover', '--sidebar-press']) {
      expect(shadcnCss.match(new RegExp(`\\n\\s*${name}:`, 'g'))?.length, name).toBe(2);
    }
  });
});

describe('pick 4: menus, popovers, tooltips and ⌘K open and close in one frame (plan S8)', () => {
  const OPEN_CLOSE_MOTION = /animate-in|animate-out|fade-in|fade-out|zoom-in|zoom-out|slide-in-from|transition-\[opacity/;

  test('no floating-surface primitive carries an enter or exit animation', () => {
    for (const rel of [
      'components/ui/dropdown-menu.tsx',
      'components/ui/context-menu.tsx',
      'components/ui/popover.tsx',
      'components/ui/tooltip.tsx',
      'overlay/mention-inline.tsx',
      'overlay/search-panel.tsx',
    ]) {
      expect(read(rel), rel).not.toMatch(OPEN_CLOSE_MOTION);
    }
    expect(read('components/ui/dialog-shell.tsx')).not.toContain('VIEWPORT_POP_ANIM');
  });

  test('one motion.css rule stills every floating surface, including the pristine Select popup', () => {
    const rule = /\/\* Menus, popovers[\s\S]*?\*\/\s*:is\(([^)]*)\)\s*\{([^}]*)\}/.exec(motionCss);
    expect(rule).not.toBeNull();
    for (const slot of [
      '[data-slot="dropdown-menu-content"]',
      '[data-slot="dropdown-menu-sub-content"]',
      '[data-slot="context-menu-content"]',
      '[data-slot="popover-content"]',
      '[data-slot="select-content"]',
      '[data-slot="tooltip-content"]',
      '.mention-inline',
      '.search-panel',
    ]) {
      expect(rule?.[1], slot).toContain(slot);
    }
    expect(rule?.[2]).toMatch(/animation:\s*none/);
    expect(rule?.[2]).toMatch(/transition:\s*none/);
    expect(motionCss).not.toMatch(/search-row-enter|popover-enter|--tw-enter-scale:\s*0\.9[67]/);
  });
});

describe('pick 5: the done check springs in with no bounce', () => {
  test('the check scale transition rides --ease-check-spring over --dur-spring', () => {
    const util = ruleBody(appCss, 'check-scale');
    expect(util).toContain('scale var(--dur-spring) var(--ease-check-spring)');
    expect(util).toContain('prefers-reduced-motion: reduce');
    expect(shadcnCss).toMatch(/--dur-spring:\s*600ms/);
  });

  test('the spring is critically damped: linear() never overshoots 1', () => {
    const match = shadcnCss.match(/--ease-check-spring:\s*linear\(([^;]*)\)/s);
    expect(match).not.toBeNull();
    const stops = (match?.[1] ?? '')
      .split(',')
      .map((v) => Number(v.trim()))
      .filter((v) => !Number.isNaN(v));
    expect(stops.length).toBeGreaterThanOrEqual(10);
    expect(Math.max(...stops)).toBeLessThanOrEqual(1);
    expect(stops[stops.length - 1]).toBe(1);
    expect(stops.every((v, i) => i === 0 || v >= (stops[i - 1] ?? -Infinity))).toBe(true);
  });

  test('the TaskCard done disc uses it', () => {
    const md = read('detail/chat-markdown.tsx');
    expect(md).toContain('check-scale');
    expect(md).toMatch(/scale-100 opacity-100.*scale-50 opacity-0/s);
  });
});

describe('pick 6: first-run blocks enter staggered, rising and unblurring', () => {
  const setup = read('board/first-run-setup.tsx');

  test('every left-column block and the section enters', () => {
    const enters = setup.match(/first-run-enter/g) ?? [];
    expect(enters.length).toBeGreaterThanOrEqual(5);
  });

  test('delays step 100ms and cap at 200ms', () => {
    const delays = [...setup.matchAll(/--enter-delay': '(\d+)ms'/g)].map((m) => Number(m[1]));
    expect(delays).toEqual([0, 100, 200, 200, 200]);
  });

  test('each block rises 12px, unblurs 4px and fades over 400ms strong ease-out, motion-gated', () => {
    const keyframes = appCss.match(/@keyframes first-run-enter \{([^}]*)\}/s)?.[1] ?? '';
    expect(keyframes).toContain('translateY(12px)');
    expect(keyframes).toContain('blur(4px)');
    expect(keyframes).toContain('opacity: 0');
    const util = ruleBody(appCss, 'first-run-enter');
    expect(util).toContain('first-run-enter var(--dur-enter) var(--ease-out-strong) both');
    expect(util).toContain('animation-delay: var(--enter-delay, 0ms)');
    expect(util).toContain('prefers-reduced-motion: no-preference');
    expect(shadcnCss).toMatch(/--dur-enter:\s*400ms/);
  });

  test('the section no longer rides the old slide-in utility', () => {
    expect(setup).not.toContain('slide-in-from-bottom-1');
  });
});
