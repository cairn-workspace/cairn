const d =
  'M13 52C16 23 38 9 48 23C58 37 28 53 33 71C38 89 66 93 84 60 M16 77C26 62 52 25 74 23C96 21 82 50 57 61';

export const BRAND_GLYPH = {
  small: { box: 100, band: 10.5, d },
  large: { box: 100, band: 8.2, d },
} as const;

export type BrandGlyphSize = keyof typeof BRAND_GLYPH;
