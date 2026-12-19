import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';

const delayHolder = vi.hoisted(() => ({ ready: false }));
vi.mock('../src/hooks/use-delayed-loading.js', () => ({
  SKELETON_DELAY_MS: 200,
  useDelayedLoading: (active: boolean) => active && delayHolder.ready,
}));

import { ConversationSkeleton } from '../src/components/conversation-skeleton.js';
import {
  DelayedArtifactFrame,
  DelayedDialogFallback,
  DelayedRouteFrame,
  DelayedSettingsSectionSkeleton,
  DelayedThreadSkeleton,
  DelayedUsageSkeleton,
} from '../src/components/loading-frames.js';
import { Skeleton } from '../src/components/ui/skeleton.js';
import { FirstRunFrame } from '../src/board/first-run-state.js';
import { MadeSkeleton } from '../src/board/made-list.js';
import { ProjectsLoading } from '../src/board/project-not-found.js';
import { I18nProvider } from '../src/i18n/provider.js';

const WEB = new URL('../', import.meta.url).pathname;

function render(node: ReturnType<typeof createElement>) {
  return renderToStaticMarkup(createElement(I18nProvider, { initialLocale: 'en', children: node }));
}

afterEach(() => {
  delayHolder.ready = false;
});

describe('Slice 4: unified 200ms delayed loading frames & static invariants', () => {
  test('zero <Suspense fallback={null}> remains in chief-root.tsx or skills-page.tsx', () => {
    const chiefRoot = readFileSync(join(WEB, 'src/coordinator/chief-root.tsx'), 'utf8');
    const skillsPage = readFileSync(join(WEB, 'src/resources/skills-page.tsx'), 'utf8');
    expect(chiefRoot).not.toMatch(/fallback=\{\s*null\s*\}/);
    expect(skillsPage).not.toMatch(/fallback=\{\s*null\s*\}/);
  });

  test('Skeleton uses subtle living pulse with reduced-motion CSS guard; ConversationSkeleton & QueryBoundary never freeze skeletons', () => {
    const skeletonHtml = render(createElement(Skeleton, { className: 'h-4 w-24' }));
    expect(skeletonHtml).toContain('animate-pulse');
    const motionCss = readFileSync(join(WEB, 'src/styles/motion.css'), 'utf8');
    expect(motionCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*animation-duration:\s*0\.01ms/);

    delayHolder.ready = true;
    const convHtml = render(createElement(ConversationSkeleton));
    expect(convHtml).toContain('animate-pulse');
    expect(convHtml).not.toMatch(/[\s"]animate-none[\s"]/);
    expect(convHtml).toContain('data-slot="skeleton"');
    const convSource = readFileSync(join(WEB, 'src/components/conversation-skeleton.tsx'), 'utf8');
    expect(convSource).not.toContain('animate-none');

    const queryState = readFileSync(join(WEB, 'src/components/query-state.tsx'), 'utf8');
    expect(queryState).not.toContain('animate-none');

    const madeList = readFileSync(join(WEB, 'src/board/made-list.tsx'), 'utf8');
    const madeSkeletonBlock = madeList.slice(madeList.indexOf('export function MadeSkeleton'));
    expect(madeSkeletonBlock).not.toContain('SKELETON_DELAY_MS');
    const madeHtml = render(createElement(MadeSkeleton));
    expect(madeHtml).toContain('data-slot="made-skeleton-row"');
  });

  test('boot-skeleton.js skips full-screen connecting splash on secondary routes and cached sessions', () => {
    const js = readFileSync(join(WEB, 'public/boot-skeleton.js'), 'utf8');
    expect(js).toContain('cairn.query-cache.v1');
    expect(js).toContain('/app/todo');
  });

  test('under 200ms (<200ms), delayed loading frames hold space cleanly without flashing Skeleton blocks', () => {
    delayHolder.ready = false;
    expect(render(createElement(ProjectsLoading))).not.toContain('data-slot="skeleton"');
    expect(render(createElement(FirstRunFrame))).not.toContain('data-slot="skeleton"');
    expect(render(createElement(DelayedUsageSkeleton))).not.toContain('data-slot="skeleton"');
    expect(render(createElement(DelayedThreadSkeleton))).not.toContain('data-slot="skeleton"');
    expect(render(createElement(DelayedArtifactFrame, { testId: 'artifact-loading' }))).not.toContain(
      'data-slot="skeleton"',
    );
    expect(render(createElement(DelayedSettingsSectionSkeleton))).not.toContain('data-slot="skeleton"');
    expect(
      render(createElement(DelayedDialogFallback, { title: 'Settings', size: 'm', onClose: () => {} })),
    ).toBe('');
    expect(render(createElement(DelayedRouteFrame))).not.toContain('data-slot="skeleton"');
  });

  test('past 200ms (>=200ms), every delayed loading frame renders shape-matched Skeleton geometry', () => {
    delayHolder.ready = true;
    expect(render(createElement(ProjectsLoading))).toContain('data-slot="skeleton"');
    expect(render(createElement(FirstRunFrame))).toContain('data-slot="skeleton"');
    expect(render(createElement(DelayedUsageSkeleton))).toContain('data-slot="skeleton"');
    expect(render(createElement(DelayedThreadSkeleton))).toContain('data-slot="skeleton"');
    expect(render(createElement(DelayedArtifactFrame, { testId: 'artifact-loading' }))).toContain(
      'data-slot="skeleton"',
    );
    expect(render(createElement(DelayedSettingsSectionSkeleton))).toContain('data-slot="skeleton"');
    const dialogFallbackHtml = render(
      createElement(DelayedDialogFallback, {
        title: 'Settings',
        size: 'page',
        testId: 'settings-loading-dialog',
        onClose: () => {},
      }),
    );
    expect(dialogFallbackHtml).toContain('data-testid="settings-loading-dialog"');
    expect(dialogFallbackHtml).toContain('data-slot="skeleton"');
    expect(dialogFallbackHtml).not.toContain('role="dialog"');
    expect(render(createElement(DelayedRouteFrame))).toContain('data-slot="skeleton"');
  });
});
