import { projectIconForName, projectIconSchema } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { canvasHasPaintedFrame } from '../src/board/desktop-live-view.js';
import { EN } from '../src/i18n/en.js';
import { thinkingLevelLabel } from '../src/resources/thinking-level-select.js';

function createMockCanvas(opts: {
  width: number;
  height: number;
  alphaAt?: (x: number, y: number) => number;
  has2dContext?: boolean;
  throwOnRead?: boolean;
  datasetHasFrame?: boolean;
}): HTMLCanvasElement {
  const {
    width,
    height,
    alphaAt = () => 0,
    has2dContext = true,
    throwOnRead = false,
    datasetHasFrame = false,
  } = opts;

  const ctx = has2dContext
    ? {
        getImageData: (x: number, y: number) => {
          if (throwOnRead) {
            throw new Error('The canvas has been tainted by cross-origin data.');
          }
          return {
            data: new Uint8ClampedArray([0, 0, 0, alphaAt(x, y)]),
          };
        },
      }
    : null;

  const stub = {
    width,
    height,
    dataset: datasetHasFrame ? { hasFrame: 'true' } : {},
    getContext: (contextId: string) => (contextId === '2d' ? ctx : null),
  };

  return stub as unknown as HTMLCanvasElement;
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(params[key] ?? ''));
}

const zhT = (key: string, params?: Record<string, string | number>) => interpolate(key, params);
const enT = (key: string, params?: Record<string, string | number>) =>
  interpolate((EN as Record<string, string>)[key] ?? key, params);

describe('s154 UI tails', () => {
  describe('Tail #2: canvasHasPaintedFrame', () => {
    it('returns false for null or zero-sized canvas', () => {
      expect(canvasHasPaintedFrame(null)).toBe(false);
      expect(canvasHasPaintedFrame(createMockCanvas({ width: 0, height: 0 }))).toBe(false);
    });

    it('returns false when noVNC canvas has connected but first frame has alpha=0', () => {
      const blankNoVncCanvas = createMockCanvas({
        width: 300,
        height: 150,
        alphaAt: () => 0,
      });
      const resizedUnpaintedCanvas = createMockCanvas({
        width: 1920,
        height: 1080,
        alphaAt: () => 0,
      });
      expect(canvasHasPaintedFrame(blankNoVncCanvas)).toBe(false);
      expect(canvasHasPaintedFrame(resizedUnpaintedCanvas)).toBe(false);
    });

    it('returns true once first frame paints opaque pixels even on pure-black wallpaper', () => {
      const blackDesktopCanvas = createMockCanvas({
        width: 1920,
        height: 1080,
        alphaAt: () => 255,
      });
      expect(canvasHasPaintedFrame(blackDesktopCanvas)).toBe(true);
    });

    it('handles tainted canvas and non-2d fallback safely', () => {
      expect(
        canvasHasPaintedFrame(
          createMockCanvas({ width: 1280, height: 800, throwOnRead: true }),
        ),
      ).toBe(true);
      expect(
        canvasHasPaintedFrame(
          createMockCanvas({ width: 300, height: 150, has2dContext: false }),
        ),
      ).toBe(false);
      expect(
        canvasHasPaintedFrame(
          createMockCanvas({ width: 1440, height: 900, has2dContext: false }),
        ),
      ).toBe(true);
    });
  });

  describe('Tail #4: projectIconForName never auto-picks hash or box', () => {
    it('excludes hash and box across Chinese project names while keeping schema valid', () => {
      const sampleNames = [
        '默认项目',
        '远程桌面验收',
        '智能体工作台',
        '客户支持自动化',
        '财务月度对账',
        '产品需求评审',
        '移动端发布流水线',
        '知识库索引重构',
        '多机编排引擎',
        '设计规范巡检',
      ];
      for (let i = 0; i < 2_000; i += 1) {
        sampleNames.push(`中文验收项目-${i}`);
      }

      for (const name of sampleNames) {
        const icon = projectIconForName(name);
        expect(icon).not.toBe('hash');
        expect(icon).not.toBe('box');
      }

      expect(projectIconSchema.safeParse('hash').success).toBe(true);
    });
  });

  describe('Tail #5: thinkingLevelLabel localizes default and levels without mixed English', () => {
    it('renders pure Chinese labels under zh locale', () => {
      expect(thinkingLevelLabel('default', 'off', zhT)).toBe('默认（关）');
      expect(thinkingLevelLabel('default', 'minimal', zhT)).toBe('默认（极低）');
      expect(thinkingLevelLabel('default', 'low', zhT)).toBe('默认（低）');
      expect(thinkingLevelLabel('default', 'medium', zhT)).toBe('默认（中）');
      expect(thinkingLevelLabel('default', 'high', zhT)).toBe('默认（高）');
      expect(thinkingLevelLabel('default', 'xhigh', zhT)).toBe('默认（极高）');
      expect(thinkingLevelLabel('default', undefined, zhT)).toBe('默认');

      for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const) {
        const rendered = thinkingLevelLabel('default', level, zhT);
        expect(rendered).not.toMatch(/[A-Za-z]/);
      }
    });

    it('renders idiomatic English labels under en locale', () => {
      expect(thinkingLevelLabel('default', 'off', enT)).toBe('Default (Off)');
      expect(thinkingLevelLabel('default', 'medium', enT)).toBe('Default (Medium)');
      expect(thinkingLevelLabel('default', undefined, enT)).toBe('Default');
      expect(thinkingLevelLabel('xhigh', 'medium', enT)).toBe('Extra high');
    });
  });
});
