import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('s298 scroll-fade bottom smudge, honest task trunk & zh-CN copy regressions', () => {
  it('FadeScrollerViewport fades its top edge with a static overlay, not a mask on the scroller', () => {
    const viewportSrc = readFileSync(
      resolve(__dirname, '../src/components/chat/fade-scroller-viewport.tsx'),
      'utf8',
    );
    const scrollerSrc = readFileSync(
      resolve(__dirname, '../src/components/ui/message-scroller.tsx'),
      'utf8',
    );
    const motionCss = readFileSync(resolve(__dirname, '../src/styles/motion.css'), 'utf8');

    expect(viewportSrc).toContain('scroll-edge-fade');
    expect(viewportSrc).not.toMatch(/'scroll-fade(?:-top)?'/);
    expect(scrollerSrc).not.toContain('scroll-fade-b');
    expect(motionCss).not.toContain('.scroll-fade-top');
  });

  it('TaskWord does not render completed checkmark while Coordinator turn is still live', () => {
    const segmentsSrc = readFileSync(
      resolve(__dirname, '../src/detail/segments.tsx'),
      'utf8',
    );
    expect(segmentsSrc).toContain("const displayPhase = live && rawPhase === 'done' ? 'building' : rawPhase;");
  });
});
