import { isDark } from '../theme/theme.js';

const light = {
  bubble: '#e8effa',
  replyBubble: '#f3f3f4',
  secondary: '#ededed',
  selectFill: '#f5f6f7',
  selectEdge: 'rgb(0 0 0 / 0.08)',
  sidebarHover: 'rgb(105 109 113 / 0.08)',
  sidebarPress: 'rgb(0 0 0 / 0.13)',
  textSecondary: '#5f6165',
  waitingDot: '#d49a1c',
};

const dark: typeof light = {
  bubble: '#2c2c2b',
  replyBubble: '#202020',
  secondary: '#262626',
  selectFill: '#383838',
  selectEdge: 'rgb(255 255 255 / 0.1)',
  sidebarHover: 'rgb(255 255 255 / 0.05)',
  sidebarPress: 'rgb(255 255 255 / 0.13)',
  textSecondary: '#b4b4b2',
  waitingDot: '#e0a838',
};

export type PaletteName = keyof typeof light;

export const paint = (name: PaletteName): string => (isDark() ? dark : light)[name];
