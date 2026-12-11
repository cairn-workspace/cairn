import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  animateStageEnter,
  computePillStretchTransform,
  measureFlipDeltas,
} from '../src/components/continuity-motion.js';

const MOTION_CSS = resolve(import.meta.dirname, '../src/styles/motion.css');
const SEGMENTED_TSX = resolve(import.meta.dirname, '../src/components/segmented.tsx');
const TASKS_PANEL_TSX = resolve(import.meta.dirname, '../src/board/tasks-panel.tsx');
const SIDEBAR_TSX = resolve(import.meta.dirname, '../src/board/sidebar.tsx');
const DISCLOSURE_TSX = resolve(import.meta.dirname, '../src/components/disclosure.tsx');
const SEARCH_PANEL_TSX = resolve(import.meta.dirname, '../src/overlay/search-panel.tsx');
const ARTIFACT_PANEL_TSX = resolve(import.meta.dirname, '../src/board/artifact/artifact-panel.tsx');
const MOTION_DOC = resolve(import.meta.dirname, '../../../apps/web/design/surfaces/motion.md');

describe('continuity motion primitives and 3-8 point wiring', () => {
  test('computes FLIP deltas only for shifted keys within motion threshold', () => {
    const prev = new Map<string, { left: number; top: number }>([
      ['a', { left: 0, top: 20 }],
      ['b', { left: 0, top: 80 }],
      ['c', { left: 0, top: 140 }],
    ]);
    const next = new Map<string, { left: number; top: number }>([
      ['a', { left: 0, top: 80 }],
      ['b', { left: 0, top: 20 }],
      ['c', { left: 0, top: 140 }],
      ['d', { left: 0, top: 200 }],
    ]);
    const deltas = measureFlipDeltas(prev, next);
    expect(deltas.get('a')).toEqual({ dx: 0, dy: -60 });
    expect(deltas.get('b')).toEqual({ dx: 0, dy: 60 });
    expect(deltas.has('c')).toBe(false);
    expect(deltas.has('d')).toBe(false);
  });

  test('computes organic stretch keyframes without translating layout box', () => {
    const frames = computePillStretchTransform(0, 120, 80, 100);
    expect(frames.length).toBe(3);
    expect(frames[0]?.transform).toBe('scale(1, 1)');
    expect(frames[1]?.transform).toContain('scaleY(0.88)');
    expect(frames[1]?.transform).not.toContain('translate3d');
    expect(frames[2]?.transform).toBe('scale(1, 1)');
  });

  test('animateStageEnter skips WAAPI under reduced motion and animates opacity + translate otherwise', () => {
    let calls = 0;
    let capturedFrames: unknown = null;
    const mockAnimation = { cancel() {} } as unknown as Animation;
    const mockEl = {
      animate(frames: unknown) {
        calls += 1;
        capturedFrames = frames;
        return mockAnimation;
      },
    } as unknown as HTMLElement;

    expect(animateStageEnter(mockEl, { reducedMotion: true })).toBeNull();
    expect(calls).toBe(0);

    const anim = animateStageEnter(mockEl, { reducedMotion: false });
    expect(anim).toBe(mockAnimation);
    expect(calls).toBe(1);
    expect(capturedFrames).toEqual([
      { opacity: 0.72, transform: 'translate3d(0, 6px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ]);
  });

  test('continuity transitions #3-#8 are wired across CSS and components with reduced-motion guards', () => {
    const motionCss = readFileSync(MOTION_CSS, 'utf8');
    const segmentedSrc = readFileSync(SEGMENTED_TSX, 'utf8');
    const tasksSrc = readFileSync(TASKS_PANEL_TSX, 'utf8');
    const sidebarSrc = readFileSync(SIDEBAR_TSX, 'utf8');
    const homeCSrc = readFileSync(resolve(import.meta.dirname, '../src/board/home-c.tsx'), 'utf8');
    const disclosureSrc = readFileSync(DISCLOSURE_TSX, 'utf8');
    const searchSrc = readFileSync(SEARCH_PANEL_TSX, 'utf8');
    const artifactSrc = readFileSync(ARTIFACT_PANEL_TSX, 'utf8');
    const motionDoc = readFileSync(MOTION_DOC, 'utf8');

    expect(motionCss).not.toContain('view-transition-name: cairn-stage');
    expect(motionCss).not.toContain('::view-transition-old(cairn-stage)');
    expect(motionCss).toContain('@media (max-width: 1100px)');
    expect(motionCss).toContain('.search-panel');
    expect(motionCss).toContain('.artifact-panel-enter');
    expect(motionCss).toContain('[data-slot="disclosure-inner"]');
    expect(motionCss).toContain('--tw-enter-scale: 0.98');

    const reducedIdx = motionCss.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedIdx).toBeGreaterThan(-1);
    const reducedBlock = motionCss.slice(reducedIdx, motionCss.indexOf('\n@keyframes side-panel-in'));
    expect(reducedBlock).toContain('.artifact-panel-enter');
    expect(reducedBlock).toContain('.pane-stage-enter');
    expect(reducedBlock).toContain('[data-slot="disclosure-inner"]');

    expect(segmentedSrc).toContain('computePillStretchTransform');
    expect(tasksSrc).toContain('useListFlip');
    expect(tasksSrc).toContain('data-flip-id');
    expect(sidebarSrc).toContain('useSidebarActiveFlip');
    expect(sidebarSrc).not.toContain('runViewTransition');
    expect(sidebarSrc).not.toContain('startViewTransition');
    expect(homeCSrc).toContain('useStageEnterTransition');
    expect(homeCSrc.match(/ref=\{stageRef\}/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(disclosureSrc).toContain('data-slot="disclosure-inner"');
    expect(searchSrc).not.toContain('search-row-enter');
    expect(searchSrc).toContain('data-flip-id={`mem:${memory.id}`}');
    expect(searchSrc).toContain('data-flip-id={`nav:${label}`}');
    expect(artifactSrc).toContain('artifact-panel-enter');
    expect(motionDoc).toContain('Continuity');
  });
});
