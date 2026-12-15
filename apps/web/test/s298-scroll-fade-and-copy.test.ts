import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('s298 scroll-fade bottom smudge, honest task trunk & zh-CN copy regressions', () => {
  it('FadeScrollerViewport uses top-only scroll-fade without bottom smudge mask', () => {
    const viewportSrc = readFileSync(
      resolve(__dirname, '../src/components/chat/fade-scroller-viewport.tsx'),
      'utf8',
    );
    const scrollerSrc = readFileSync(
      resolve(__dirname, '../src/components/ui/message-scroller.tsx'),
      'utf8',
    );
    const motionCss = readFileSync(resolve(__dirname, '../src/styles/motion.css'), 'utf8');

    expect(viewportSrc).toContain('scroll-fade-top');
    expect(viewportSrc).not.toContain("'scroll-fade'");
    expect(scrollerSrc).not.toContain('scroll-fade-b');
    expect(motionCss).toContain('.scroll-fade-top');
  });

  it('TaskBranch does not render completed checkmark while Coordinator turn is still live', () => {
    const trunkSrc = readFileSync(
      resolve(__dirname, '../src/chief/chief-task-trunk.tsx'),
      'utf8',
    );
    expect(trunkSrc).toContain("const displayPhase = live && glance.phase === 'done' ? 'building' : glance.phase;");
  });
});
