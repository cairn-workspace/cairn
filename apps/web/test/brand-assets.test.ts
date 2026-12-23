import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APP_ICON,
  brandFiles,
  ICNS_SLOTS,
  trayFiles,
  WEB_ICONS,
} from '../../../scripts/brand/logo.mjs';
import { decodeIcns, decodePng } from '../../../scripts/brand/raster.mjs';

const ROOT = resolve(import.meta.dirname, '../../..');
const GENERATED = brandFiles();
const landing = readFileSync(resolve(ROOT, 'site/public/home-mark.svg'), 'utf8');
const mark = landing.match(/<path d="([^"]+)"/)?.[1] ?? '';

describe('brand assets match scripts/brand/generate-logo.mjs', () => {
  it.each(GENERATED)('%s is the generated text', (path, content) => {
    expect(readFileSync(resolve(ROOT, path), 'utf8')).toBe(content);
  });

  it('uses the two strokes from the homepage in the app, documentation and both startup screens', () => {
    expect(mark.split(' M')).toHaveLength(2);
    for (const file of [
      'apps/web/public/logo-mark.svg',
      'apps/web/public/logo.svg',
      'site/public/logo.svg',
      'packages/shared/src/brand-mark.ts',
      'site/src/components/home-template.html',
    ]) {
      expect(readFileSync(resolve(ROOT, file), 'utf8').includes(mark), file).toBe(true);
    }
    for (const file of ['apps/web/public/boot-skeleton.js', 'apps/tauri/dist/index.html']) {
      const text = readFileSync(resolve(ROOT, file), 'utf8');
      for (const stroke of mark.split(/ (?=M)/)) expect(text.includes(stroke), file).toBe(true);
    }
  });

  it('the home, docs and browser tabs keep the black tile in both themes', () => {
    const home = readFileSync(resolve(ROOT, 'site/src/components/Home.astro'), 'utf8');
    expect(home).toContain('rel="icon" type="image/svg+xml" href="/logo.svg"');
    for (const file of ['site/public/logo.svg', 'apps/web/public/logo.svg']) {
      const tile = readFileSync(resolve(ROOT, file), 'utf8');
      expect(tile).toContain('fill="#000000"');
      expect(tile).toContain('stroke="#ffffff"');
      expect(tile).not.toContain('prefers-color-scheme');
    }
  });

  it('the Dock uses white on pure black for every appearance without a cast shadow or specular highlights', () => {
    const files = new Map(GENERATED);
    const json = files.get(`${APP_ICON}/icon.json`);
    const layer = files.get(`${APP_ICON}/Assets/cairn.svg`);
    expect(typeof json).toBe('string');
    expect(layer).toMatch(/<path d="M[^"]+Z" fill="#[0-9a-f]{6}"\/>/);
    expect(layer).not.toMatch(/stroke/);
    const icon = JSON.parse(json as string);
    const layers = icon.groups.flatMap((g: { layers: { 'image-name': string }[] }) => g.layers);
    expect(layers.map((l: { 'image-name': string }) => l['image-name'])).toEqual(['cairn.svg']);
    const fills = layers[0]['fill-specializations'];
    expect(fills).toHaveLength(1);
    for (const fill of fills) expect(fill.value).toEqual({ solid: expect.any(String) });
    expect(layers[0].glass).toBe(false);
    expect(icon.groups[0]).toMatchObject({ specular: false, shadow: { opacity: 0 } });
    const committedAssets = execFileSync('git', ['ls-files', '--', `${APP_ICON}/Assets`], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean)
      .map((path) => basename(path));
    expect(committedAssets).toEqual(['cairn.svg']);
  });

  it.each(trayFiles())('%s preserves the mask at its native scale', (path, png) => {
    const expectedSize = path.includes('@2x') ? 36 : 18;
    const { width, height, pixels } = decodePng(png);
    expect([width, height]).toEqual([expectedSize, expectedSize]);
    const committed = decodePng(readFileSync(resolve(ROOT, path)));
    expect([committed.width, committed.height, committed.pixels]).toEqual([width, height, pixels]);
    const at = (x: number, y: number) => pixels[(y * width + x) * 4 + 3];
    expect(at(0, 0)).toBe(0);
    const unit = width / 18;
    expect(at(15 * unit, 14 * unit)).toBe(path.includes('Awake') ? 255 : 0);
  });

  it('the macOS icns holds every slot exported from the app icon', () => {
    const slots = decodeIcns(readFileSync(resolve(ROOT, 'apps/tauri/src-tauri/icons/icon.icns')));
    expect(slots.map(([type]) => type)).toEqual(ICNS_SLOTS.map(([type]) => type));
    slots.forEach(([, png], i) => {
      const { width, height } = decodePng(png);
      expect([width, height]).toEqual([ICNS_SLOTS[i]?.[1], ICNS_SLOTS[i]?.[1]]);
    });
    const master = readFileSync(resolve(ROOT, 'apps/tauri/src-tauri/icons/icon.png'));
    expect(slots.find(([type]) => type === 'ic10')?.[1].equals(master)).toBe(true);
    expect(readFileSync(resolve(ROOT, 'apps/nsh/assets/icon.png')).equals(master)).toBe(true);
    const { pixels } = decodePng(master);
    const inkAt = (x: number, y: number) => pixels[(y * 1024 + x) * 4] ?? 0;
    const upperLeftStroke = inkAt(286, 512);
    const lowerRightStroke = inkAt(730, 598);
    expect(Math.abs(upperLeftStroke - lowerRightStroke)).toBeLessThan(3);
    expect(upperLeftStroke - inkAt(512, 240)).toBeGreaterThan(180);
  });

  it.each(GENERATED.filter(([path]) => path.endsWith('.svg')))(
    '%s is flat: no filter, gradient, shadow, mask or embedded image',
    (_path, content) => {
      expect(content).not.toMatch(/filter|gradient|shadow|<mask|<image|opacity/i);
    },
  );

  it.each(WEB_ICONS)(
    '$path is the app icon rendered by Icon Composer ($rendition, $shape)',
    ({ path, px, shape }) => {
      const { width, height, pixels } = decodePng(readFileSync(resolve(ROOT, path)));
      expect([width, height]).toEqual([px, px]);
      const alphaAt = (x: number, y: number) => pixels[(y * width + x) * 4 + 3];
      const corners = [
        alphaAt(0, 0),
        alphaAt(px - 1, 0),
        alphaAt(0, px - 1),
        alphaAt(px - 1, px - 1),
      ];
      expect(corners).toEqual(shape === 'bleed' ? [255, 255, 255, 255] : [0, 0, 0, 0]);
      expect(alphaAt(px >> 1, px >> 1)).toBe(255);
      let white = 0;
      let ink = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] !== 255) continue;
        const red = pixels[i] ?? 0;
        if (red > 230) white++;
        if (red < 35) ink++;
      }
      expect(ink).toBeGreaterThan(px * px * 0.55);
      expect(white).toBeGreaterThan(px * px * 0.07);
    },
  );

  it('every icon the manifest and index.html link exists', () => {
    const manifest = JSON.parse(
      readFileSync(resolve(ROOT, 'apps/web/public/manifest.webmanifest'), 'utf8'),
    );
    const html = readFileSync(resolve(ROOT, 'apps/web/index.html'), 'utf8');
    const linked = [
      ...manifest.icons.map((icon: { src: string }) => icon.src),
      ...[...html.matchAll(/rel="(?:icon|apple-touch-icon)"[^>]*href="([^"]+)"/g)].map((m) => m[1]),
    ];
    expect(linked.length).toBeGreaterThan(4);
    for (const src of linked) expect(existsSync(resolve(ROOT, `apps/web/public${src}`))).toBe(true);
  });

  it('tauri.conf.json bundles AppIcon.icon for macOS 26+ Assets.car alongside icon.icns fallback', () => {
    const tauriConf = JSON.parse(
      readFileSync(resolve(ROOT, 'apps/tauri/src-tauri/tauri.conf.json'), 'utf8'),
    ) as { bundle: { icon: string[] } };
    expect(tauriConf.bundle.icon).toEqual(
      expect.arrayContaining([
        'icons/AppIcon.icon',
        'icons/icon.icns',
        'icons/icon.ico',
        'icons/icon.png',
      ]),
    );
    for (const iconPath of tauriConf.bundle.icon) {
      expect(existsSync(resolve(ROOT, 'apps/tauri/src-tauri', iconPath)), iconPath).toBe(true);
    }
  });
});
