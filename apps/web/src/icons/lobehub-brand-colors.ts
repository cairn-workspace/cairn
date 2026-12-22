import { LOBEHUB_BRAND_FILLS, type LobeMarkKey } from '@cairn/shared/icons/lobehub-brand-colors';
import { LOBEHUB_MONO } from '@cairn/shared/icons/lobehub-mono';
import { type ComponentType, createElement, type SVGProps } from 'react';

export { LOBEHUB_BRAND_FILLS, type LobeMarkKey };

export function createColoredLobeMark(key: LobeMarkKey): ComponentType<SVGProps<SVGSVGElement>> {
  const mark = LOBEHUB_MONO[key];
  const fills = LOBEHUB_BRAND_FILLS[key];
  return function ColoredLobeMark({ width = 16, height = 16, ...props }: SVGProps<SVGSVGElement>) {
    return createElement(
      'svg',
      {
        'aria-hidden': 'true',
        viewBox: mark.viewBox,
        width,
        height,
        fillRule: 'evenodd',
        clipRule: 'evenodd',
        ...props,
      },
      mark.paths.map((d, i) =>
        createElement('path', {
          key: d,
          d,
          fill: fills[i] ?? fills[0] ?? 'currentColor',
        }),
      ),
    );
  };
}
