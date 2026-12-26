import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  DEFAULT_DARK_PREVIEW_TOKENS,
  DEFAULT_LIGHT_PREVIEW_TOKENS,
  designSrcdoc,
  type PreviewThemeMode,
  type PreviewThemeSync,
  withPreviewCsp,
} from '@cairn/shared/srcdoc-html';
import type { Browser, ChromiumBrowserContext } from '@playwright/test';

export type HtmlGateName =
  | 'non_blank'
  | 'no_horizontal_overflow'
  | 'zero_runtime_errors'
  | 'theme_contrast_readability'
  | 'interactive_state_change';

export interface HtmlGateCheckResult {
  readonly gate: HtmlGateName;
  readonly passed: boolean;
  readonly detail: string;
}

export interface HtmlVerificationReport {
  readonly passed: boolean;
  readonly violations: readonly string[];
  readonly checks: readonly HtmlGateCheckResult[];
}

export interface VerifyHtmlOptions {
  readonly themes?: readonly PreviewThemeMode[];
  readonly viewports?: readonly { width: number; height: number }[];
  readonly repoRoot?: string;
}

const DEFAULT_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 800, height: 900 },
] as const;

const DEFAULT_THEMES: readonly PreviewThemeMode[] = ['dark', 'light'];

function buildThemeSync(mode: PreviewThemeMode): PreviewThemeSync {
  return {
    theme: mode,
    tokens: mode === 'light' ? DEFAULT_LIGHT_PREVIEW_TOKENS : DEFAULT_DARK_PREVIEW_TOKENS,
  };
}

function loadPlaywright(repoRoot: string): typeof import('@playwright/test') {
  const req = createRequire(join(repoRoot, 'package.json'));
  return req('@playwright/test') as typeof import('@playwright/test');
}

export async function withHtmlGateBrowser<T>(
  repoRoot: string,
  fn: (browser: Browser) => Promise<T>,
): Promise<T> {
  const pw = loadPlaywright(repoRoot);
  const executablePath = process.env.CAIRN_EVAL_CHROMIUM;
  const browser = await pw.chromium.launch({
    headless: true,
    ...(executablePath !== undefined ? { executablePath } : {}),
  });
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

export async function verifyHtmlDeliverable(
  rawHtml: string,
  opts: VerifyHtmlOptions = {},
  sharedBrowser?: Browser,
): Promise<HtmlVerificationReport> {
  const repoRoot = opts.repoRoot ?? process.cwd();
  const themes = opts.themes ?? DEFAULT_THEMES;
  const viewports = opts.viewports ?? DEFAULT_VIEWPORTS;

  if (sharedBrowser === undefined) {
    return withHtmlGateBrowser(repoRoot, (browser) =>
      verifyHtmlDeliverable(rawHtml, opts, browser),
    );
  }

  let nonBlankPassed = true;
  const nonBlankFailures: string[] = [];

  let overflowPassed = true;
  const overflowFailures: string[] = [];

  const runtimeErrors: string[] = [];

  let contrastPassed = true;
  const contrastFailures: string[] = [];

  let interactivePassed = true;
  const interactiveDetails: string[] = [];

  for (const theme of themes) {
    const themeSync = buildThemeSync(theme);
    const wrappedHtml = designSrcdoc(withPreviewCsp(rawHtml), themeSync);

    for (const vp of viewports) {
      const ctx: ChromiumBrowserContext = await sharedBrowser.newContext({
        viewport: vp,
      });
      try {
        const page = await ctx.newPage();
        page.on('pageerror', (err) =>
          runtimeErrors.push(`${theme}@${vp.width}:pageerror:${err.message}`),
        );
        page.on('console', (msg) => {
          if (msg.type() === 'error') {
            runtimeErrors.push(`${theme}@${vp.width}:console:${msg.text()}`);
          }
        });

        await page.setContent(wrappedHtml, { waitUntil: 'load' });
        await page.waitForTimeout(60);

        const metrics = (await page.evaluate(
          `((themeMode) => {
    var parseRgba = function(str) {
      var m = /rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,/\\s]+([\\d.]+))?\\s*\\)/i.exec(str);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    };
    var blend = function(fg, bg) {
      var a = fg[3];
      return [
        Math.round(fg[0] * a + bg[0] * (1 - a)),
        Math.round(fg[1] * a + bg[1] * (1 - a)),
        Math.round(fg[2] * a + bg[2] * (1 - a)),
      ];
    };
    var relLum = function(rgb) {
      var lin = rgb.map(function(c) {
        var x = c / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    var contrast = function(c1, c2) {
      var l1 = relLum(c1);
      var l2 = relLum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    var canvasFallback = themeMode === 'light' ? [244, 244, 241] : [18, 18, 18];
    var effectiveBg = function(el) {
      var stack = [];
      var cur = el;
      while (cur) {
        var bg = parseRgba(getComputedStyle(cur).backgroundColor);
        if (bg && bg[3] > 0) stack.unshift(bg);
        cur = cur.parentElement;
      }
      var acc = canvasFallback;
      for (var i = 0; i < stack.length; i += 1) acc = blend(stack[i], acc);
      return acc;
    };

    var body = document.body;
    var bodyRect = body ? body.getBoundingClientRect() : { height: 0, width: 0 };
    var textContent = (body && body.innerText ? body.innerText : '').trim();
    var imgs = Array.prototype.slice.call(document.querySelectorAll('svg, canvas, img'));
    var mediaVisible = imgs.some(function(el) {
      var r = el.getBoundingClientRect();
      return r.width > 12 && r.height > 12;
    });
    var lowContrastSamples = [];
    var candidates = document.querySelectorAll(
      'h1,h2,h3,h4,h5,h6,p,span,div,a,button,label,li,td,th,strong,small,code'
    );
    for (var j = 0; j < candidates.length; j += 1) {
      var el = candidates[j];
      var directText = Array.prototype.slice.call(el.childNodes)
        .filter(function(n) { return n.nodeType === 3; })
        .map(function(n) { return n.textContent || ''; })
        .join('')
        .trim();
      if (!directText.length) continue;
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) continue;
      var rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      var fgRaw = parseRgba(cs.color);
      if (!fgRaw) continue;
      var bg = effectiveBg(el);
      var fg = blend(fgRaw, bg);
      var ratio = contrast(fg, bg);
      var fontSize = parseFloat(cs.fontSize || '14');
      var fontWeight = parseInt(cs.fontWeight || '400', 10);
      var isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      var threshold = isLarge ? 3.0 : 4.5;
      if (ratio < threshold) {
        lowContrastSamples.push(
          el.tagName.toLowerCase() + '("' + directText.slice(0, 20) + '") ratio=' + ratio.toFixed(2) + '<' + threshold
        );
        if (lowContrastSamples.length >= 3) break;
      }
    }
    return {
      bodyHeight: bodyRect.height,
      textLen: textContent.length,
      mediaVisible: mediaVisible,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      lowContrastSamples: lowContrastSamples,
    };
  })(${JSON.stringify(theme)})`,
        )) as {
          bodyHeight: number;
          textLen: number;
          mediaVisible: boolean;
          scrollWidth: number;
          innerWidth: number;
          lowContrastSamples: string[];
        };

        if ((metrics.textLen === 0 && !metrics.mediaVisible) || metrics.bodyHeight < 40) {
          nonBlankPassed = false;
          nonBlankFailures.push(
            `${theme}@${vp.width}:blank(text=${metrics.textLen},height=${Math.round(metrics.bodyHeight)})`,
          );
        }

        if (metrics.scrollWidth > metrics.innerWidth + 1) {
          overflowPassed = false;
          overflowFailures.push(
            `${theme}@${vp.width}:scrollWidth=${metrics.scrollWidth}>${metrics.innerWidth}`,
          );
        }

        if (metrics.lowContrastSamples.length > 0) {
          contrastPassed = false;
          contrastFailures.push(`${theme}@${vp.width}:${metrics.lowContrastSamples.join(',')}`);
        }

        if (vp.width === viewports[0]?.width) {
          const controls = page.locator(
            'button:visible:not([disabled]), [role="tab"]:visible, summary:visible',
          );
          const count = await controls.count();
          if (count > 0) {
            const testCount = Math.min(3, count);
            let changed = false;
            for (let i = 0; i < testCount; i += 1) {
              const beforeSnapshot = (await page.evaluate(
                '({ html: document.body.innerHTML, scrollY: window.scrollY, hash: location.hash })',
              )) as { html: string; scrollY: number; hash: string };
              await controls.nth(i).click({ timeout: 3000 });
              await page.waitForTimeout(30);
              const afterSnapshot = (await page.evaluate(
                '({ html: document.body.innerHTML, scrollY: window.scrollY, hash: location.hash })',
              )) as { html: string; scrollY: number; hash: string };
              if (
                afterSnapshot.html !== beforeSnapshot.html ||
                afterSnapshot.scrollY !== beforeSnapshot.scrollY ||
                afterSnapshot.hash !== beforeSnapshot.hash
              ) {
                changed = true;
              }
            }
            if (!changed) {
              interactivePassed = false;
              interactiveDetails.push(
                `${theme}@${vp.width}:clicked ${testCount} controls with 0 observable DOM changes`,
              );
            }
          }
        }
      } finally {
        await ctx.close();
      }
    }
  }

  const zeroErrorsPassed = runtimeErrors.length === 0;
  const checks: HtmlGateCheckResult[] = [
    {
      gate: 'non_blank',
      passed: nonBlankPassed,
      detail: nonBlankPassed
        ? 'rendered content and >=40px height across viewports'
        : nonBlankFailures.join('; '),
    },
    {
      gate: 'no_horizontal_overflow',
      passed: overflowPassed,
      detail: overflowPassed
        ? 'scrollWidth <= innerWidth across 1440px and 800px'
        : overflowFailures.join('; '),
    },
    {
      gate: 'zero_runtime_errors',
      passed: zeroErrorsPassed,
      detail: zeroErrorsPassed ? '0 console/page errors' : runtimeErrors.slice(0, 5).join('; '),
    },
    {
      gate: 'theme_contrast_readability',
      passed: contrastPassed,
      detail: contrastPassed
        ? 'WCAG contrast met in dark and light themes'
        : contrastFailures.join('; '),
    },
    {
      gate: 'interactive_state_change',
      passed: interactivePassed,
      detail: interactivePassed
        ? 'interactive controls mutate state cleanly or static page'
        : interactiveDetails.join('; '),
    },
  ];

  const violations = checks.filter((c) => !c.passed).map((c) => `${c.gate}:${c.detail}`);
  return {
    passed: violations.length === 0,
    violations,
    checks,
  };
}

export interface HtmlSuiteFixture {
  readonly id: string;
  readonly expectPass: boolean;
  readonly expectedFailedGate?: HtmlGateName;
  readonly html: string;
}

export const HTML_GATE_CONTROLS: readonly HtmlSuiteFixture[] = [
  {
    id: 'positive-native-tokens',
    expectPass: true,
    html: `<!doctype html><html><head><style>
      body{margin:0;padding:24px;background:var(--cairn-canvas);color:var(--cairn-fg)}
      .card{background:var(--cairn-card);border:1px solid var(--cairn-border);border-radius:var(--cairn-radius-card);padding:16px}
      button{background:var(--cairn-primary);color:var(--cairn-primary-fg);border:0;border-radius:var(--cairn-radius-control);padding:8px 14px;cursor:pointer}
    </style></head><body><div class="card"><h1>Cairn Native Report</h1><p>Status summary aligned with host theme tokens.</p><button id="toggle" type="button">Switch tab</button><div id="state">Idle</div></div><script>
      document.getElementById('toggle').addEventListener('click', function(){ document.getElementById('state').textContent = 'Active'; });
    </script></body></html>`,
  },
  {
    id: 'negative-blank',
    expectPass: false,
    expectedFailedGate: 'non_blank',
    html: '<!doctype html><html><body><div id="empty"></div></body></html>',
  },
  {
    id: 'negative-horizontal-overflow',
    expectPass: false,
    expectedFailedGate: 'no_horizontal_overflow',
    html: `<!doctype html><html><head><style>
      body{margin:0;padding:16px;background:var(--cairn-canvas);color:var(--cairn-fg)}
      .wide{width:2200px;height:80px}
    </style></head><body><div class="wide">Too wide fixed layout element</div></body></html>`,
  },
  {
    id: 'negative-runtime-error',
    expectPass: false,
    expectedFailedGate: 'zero_runtime_errors',
    html: `<!doctype html><html><head><style>body{margin:0;padding:24px;background:var(--cairn-canvas);color:var(--cairn-fg)}</style></head><body><div style="min-height:80px">Rendered text</div><script>throw new Error('intentional broken script');</script></body></html>`,
  },
  {
    id: 'negative-low-contrast',
    expectPass: false,
    expectedFailedGate: 'theme_contrast_readability',
    html: `<!doctype html><html><head><style>body{margin:0;padding:24px;background:#1a1a1a;color:#222222}</style></head><body><div style="min-height:80px"><p>Unreadable dark-on-dark paragraph text</p></div></body></html>`,
  },
  {
    id: 'negative-dead-interaction',
    expectPass: false,
    expectedFailedGate: 'interactive_state_change',
    html: `<!doctype html><html><head><style>
      body{margin:0;padding:24px;background:var(--cairn-canvas);color:var(--cairn-fg)}
      button{background:var(--cairn-primary);color:var(--cairn-primary-fg);border:0;padding:8px 14px}
    </style></head><body><div style="min-height:80px"><p>Interactive control wired to nothing</p><button id="dead-btn" type="button">Dead button</button></div></body></html>`,
  },
];

export async function runHtmlVerificationSuite(
  opts: { filePath?: string; html?: string; repoRoot?: string } = {},
) {
  const repoRoot = opts.repoRoot ?? process.cwd();
  return withHtmlGateBrowser(repoRoot, async (browser) => {
    if (opts.html !== undefined) {
      const res = await verifyHtmlDeliverable(opts.html, { repoRoot }, browser);
      return {
        cases: [
          {
            id: opts.filePath ?? 'inline-html',
            category: 'html-deliverable',
            verdict: res.passed ? ('PASS' as const) : ('FAIL' as const),
            reasons: [...res.violations],
          },
        ],
      };
    }

    const cases = [];
    for (const fixture of HTML_GATE_CONTROLS) {
      const res = await verifyHtmlDeliverable(fixture.html, { repoRoot }, browser);
      if (fixture.expectPass) {
        cases.push({
          id: fixture.id,
          category: 'html-positive-control',
          verdict: res.passed ? ('PASS' as const) : ('FAIL' as const),
          reasons: [...res.violations],
        });
      } else {
        const expectedHit =
          fixture.expectedFailedGate !== undefined &&
          res.checks.some((c) => c.gate === fixture.expectedFailedGate && !c.passed);
        cases.push({
          id: fixture.id,
          category: 'html-negative-control',
          verdict: !res.passed && expectedHit ? ('PASS' as const) : ('FAIL' as const),
          reasons:
            !res.passed && expectedHit
              ? []
              : [
                  `expected gate ${fixture.expectedFailedGate} to fail, got checks=${JSON.stringify(res.checks)}`,
                ],
        });
      }
    }
    return { cases };
  });
}
