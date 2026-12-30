import { GLYPHS } from '../../../apps/nsh/src/ui/glyph-registry.ts';

const shared = ['search', 'chevron-down', 'download', 'globe', 'moon', 'sun'];
const demo = ['laptop', 'monitor', 'pause', 'play', 'maximize', 'minimize'];

export function controlSymbols(home) {
  return (home ? shared.concat(demo) : shared)
    .map((name) => `<symbol id="ui-${name}" viewBox="0 0 16 16" fill="none">${GLYPHS[name]}</symbol>`)
    .join('');
}

export function searchMasks() {
  return ['search', 'clear', 'file-text']
    .map((name) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">${GLYPHS[name]}</svg>`;
      return `--field-${name}:url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
    })
    .join(';');
}
