import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LucideAlertTriangle } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HeadRule } from '../src/board/side-panel-head.js';
import { NoticeBanner } from '../src/components/notice-banner.js';

const WEB_SRC = resolve(import.meta.dirname, '../src');

describe('non-settings UI audit fixes', () => {
  it('renders Separator in HeadRule; a NoticeBanner footer is grouped by space, with no rule (D3)', () => {
    const ruleHtml = renderToStaticMarkup(createElement(HeadRule));
    expect(ruleHtml).toContain('data-slot="separator"');
    expect(ruleHtml).toContain('data-orientation="vertical"');

    const bannerHtml = renderToStaticMarkup(
      createElement(NoticeBanner, {
        tone: 'warning',
        icon: LucideAlertTriangle,
        title: 'Notice',
        footer: 'Footer text',
      }),
    );
    expect(bannerHtml).toContain('Footer text');
    expect(bannerHtml).not.toContain('data-slot="separator"');
  });

  it('migrates project-new C5 sites off raw server text', () => {
    const projectNew = readFileSync(resolve(WEB_SRC, 'pages/project-new-page.tsx'), 'utf8');
    expect(projectNew).not.toContain('：{disconnectReason}');
    expect(projectNew).toContain("t('请求未通过，请检查填写内容后重试。')");
    expect(projectNew).toContain('if (inlineHandled) markErrorSurfaced(error);');
  });
});
