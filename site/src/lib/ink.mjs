import tokens from '../../../apps/nsh/tokens.json' with { type: 'json' };

const pick = ({ pen, marker }) => ({ pen, marker });

/** The one pink: `pen` draws lines, `marker` fills behind words and screens. */
export const INK = { light: pick(tokens.cssVars.light), dark: pick(tokens.cssVars.dark) };

const rule = (selector, { pen, marker }) => `${selector}{--pen:${pen};--marker:${marker}}`;

// Both routes must opt in before external stylesheets arrive on a cold navigation.
export const inkCss = `@media(prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}${rule(':root', INK.light)}${rule(':root[data-theme="dark"]', INK.dark)}`;
