import { describe, expect, it } from 'vitest';
import { deckSrcdoc, isSlideDeck } from '../src/board/artifact/slide-deck.js';

describe('isSlideDeck', () => {
  it('treats an html element marked data-slides as a deck', () => {
    expect(isSlideDeck('<!doctype html><html data-slides><body><section class="slide">1</section></body></html>')).toBe(true);
    expect(isSlideDeck('<HTML lang="zh" DATA-SLIDES="1920x1080"><body></body></HTML>')).toBe(true);
  });

  it('keeps a page whose carousel uses section.slide as a page', () => {
    expect(isSlideDeck('<html><body><section class="slide">轮播一</section><section class="slide">轮播二</section></body></html>')).toBe(false);
    expect(isSlideDeck('<html data-slideshow><body></body></html>')).toBe(false);
    expect(isSlideDeck('<html><body><div data-slides></div></body></html>')).toBe(false);
    expect(isSlideDeck('<!-- <html data-slides> --><html><body></body></html>')).toBe(false);
    expect(isSlideDeck('<html title="uses data-slides here"><body></body></html>')).toBe(false);
    expect(isSlideDeck("<html data-note='a > data-slides'><body></body></html>")).toBe(false);
    expect(isSlideDeck('<!doctype html><body><div title="<html data-slides>"></div></body>')).toBe(false);
  });

  it('scales 1920x1080 slides to fit the iframe viewport instead of locking transform:none', () => {
    const html = '<!doctype html><html data-slides><body><section class="slide"><h1>Hi</h1></section></body></html>';
    const doc = deckSrcdoc(html);
    expect(doc).toContain('--cairn-slide-scale');
    expect(doc).toContain('transform-origin:0 0');
    expect(doc).not.toContain('transform:none!important');
  });
});
