import { colorScheme } from 'nsh';
import { darkColors, lightColors, radii, spacing } from './tokens.gen.js';

export type ColorName = keyof typeof lightColors;

export const isDark = () => colorScheme() === 'dark';
export const color = (name: ColorName): string => (isDark() ? darkColors : lightColors)[name];
export { radii, spacing };

export type Tone = 'working' | 'wait' | 'quiet' | 'fail';

export function tint(tone: Tone): { bg: string; fg: string } {
  const palette = isDark() ? darkColors : lightColors;
  switch (tone) {
    case 'working':
      return { bg: palette.tintWorking, fg: palette.running };
    case 'wait':
      return { bg: palette.tintWait, fg: palette.tintWaitInk };
    case 'quiet':
      return { bg: palette.tintQuiet, fg: palette.tintQuietInk };
    case 'fail':
      return { bg: palette.tintFail, fg: palette.tintFailInk };
  }
}

export const glass = {
  backgroundColor: 'transparent',
  backdropFilter: 'blur(24px)',
  glassEffect: 'regular',
} as const;
