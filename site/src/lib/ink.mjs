// Public pages and repository illustrations share a palette independent of the native app.
export const INK = {
  light: {
    pen: '#2b645e', marker: '#dcebe5', background: '#fafaf7', foreground: '#202927',
    card: '#ffffff', canvas: '#eff3ef', border: '#daddd7', secondary: '#e9eeea',
    'muted-foreground': '#565f5b', 'desk-paper': '#fffdf6', lamp: '#b67836', rose: '#bd626c',
  },
  dark: {
    pen: '#a1d7c9', marker: '#253a36', background: '#171b1c', foreground: '#eeeee9',
    card: '#222829', canvas: '#1d2424', border: '#374041', secondary: '#293130',
    'muted-foreground': '#bac4c1', 'desk-paper': '#272d2c', lamp: '#f1c080', rose: '#ea98a1',
  },
};
const controls = {
  'action-fill': '#b8dfd4', 'action-hover': '#a6d6ca', 'action-text': '#14372f',
};
const rule = (selector, values) =>
  `${selector}{${Object.entries(values).map(([name, color]) => `--${name}:${color}`).join(';')}}`;

// The document opts in before the external stylesheets arrive on a cold navigation.
export const inkCss = [
  '@media(prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}',
  rule(':root', controls),
  ...Object.entries(INK).map(([theme, values]) => rule(`:root[data-theme="${theme}"]`, values)),
  ':root[data-theme]{background-color:var(--background);color:var(--foreground)}',
].join('');
