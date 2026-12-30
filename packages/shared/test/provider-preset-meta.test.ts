import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { PROVIDER_PRESET_DEFAULTS } from '../src/models/provider-preset-data.js';
import {
  defaultAuthHeaderForProvider,
  isPresetAnthropicAuthHeaderMismatch,
  maskProviderApiKey,
  OAUTH_FAMILIES,
  PROVIDER_CODEX_PRESET,
  PROVIDER_OAUTH_PRESET_IDS,
  PROVIDER_PRESET_GROUP,
  PROVIDER_PRESET_IDS,
  PROVIDER_PRESET_LABELS,
  PROVIDER_PRESET_META,
  PROVIDER_XAI_PRESET,
} from '../src/models/provider-preset-meta.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const META_ENTRY = resolve(PACKAGE_ROOT, 'src/models/provider-preset-meta.ts');
const REL_SPECIFIER_RE =
  /(?:export|import)(?!\s+type\b)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
const PI_AI_SPECIFIER_RE =
  /(?:export|import)(?!\s+type\b)\s+[^'"]*?from\s+['"]@earendil-works\/pi-ai(?:\/[^'"]+)?['"]/;
const NODE_BUILTIN_RE = /(?:export|import)(?!\s+type\b)\s+[^'"]*?from\s+['"]node:[^'"]+['"]/;

function resolveTsFile(fromFile: string, spec: string): string | null {
  const base = resolve(dirname(fromFile), spec.replace(/\.js$/, '.ts'));
  if (existsSync(base) && statSync(base).isFile()) return base;
  const tsPath = `${base}.ts`;
  if (existsSync(tsPath) && statSync(tsPath).isFile()) return tsPath;
  const indexPath = resolve(dirname(fromFile), spec, 'index.ts');
  if (existsSync(indexPath) && statSync(indexPath).isFile()) return indexPath;
  return null;
}

function collectGraph(entryFile: string): string[] {
  const visited = new Set<string>();
  const queue = [entryFile];
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(REL_SPECIFIER_RE)) {
      const spec = match[1];
      if (spec === undefined) continue;
      const target = resolveTsFile(file, spec);
      if (target !== null) queue.push(target);
    }
  }
  return [...visited];
}

describe('provider-preset-meta browser-safe entrypoint', () => {
  test('has zero @earendil-works/pi-ai and zero node:* imports in its static graph', () => {
    const graph = collectGraph(META_ENTRY);
    const piAiOffenders = graph.filter((file) =>
      PI_AI_SPECIFIER_RE.test(readFileSync(file, 'utf8')),
    );
    const nodeOffenders = graph.filter((file) => NODE_BUILTIN_RE.test(readFileSync(file, 'utf8')));
    expect(piAiOffenders).toEqual([]);
    expect(nodeOffenders).toEqual([]);
  });

  test('matches PROVIDER_PRESET_DEFAULTS keys and { baseUrl, api, authHeader, picks } with zero drift', () => {
    const expected = Object.fromEntries(
      Object.entries(PROVIDER_PRESET_DEFAULTS).map(([id, entry]) => [
        id,
        {
          baseUrl: entry.baseUrl,
          api: entry.api,
          authHeader: entry.authHeader,
          picks: entry.picks,
        },
      ]),
    );
    expect(Object.keys(PROVIDER_PRESET_META).sort()).toEqual(Object.keys(expected).sort());
    expect(PROVIDER_PRESET_META).toEqual(expected);
  });

  test('is exported via package.json subpath and re-exports lightweight preset constants', () => {
    const pkg = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, string>;
    };
    expect(pkg.exports['./provider-preset-meta']).toBe('./src/models/provider-preset-meta.ts');
    expect(PROVIDER_PRESET_IDS.length).toBeGreaterThan(0);
    expect(Object.keys(PROVIDER_PRESET_LABELS).length).toBe(PROVIDER_PRESET_IDS.length);
    expect(Object.keys(PROVIDER_PRESET_GROUP).length).toBe(PROVIDER_PRESET_IDS.length);
    expect(PROVIDER_OAUTH_PRESET_IDS.length).toBeGreaterThan(0);
    expect(OAUTH_FAMILIES.length).toBeGreaterThan(0);
    expect(PROVIDER_CODEX_PRESET.id).toBe('openai-codex');
    expect(PROVIDER_XAI_PRESET.id).toBe('xai');
  });

  test('uses a frozen null prototype so Object.prototype keys resolve to undefined', () => {
    expect(Object.getPrototypeOf(PROVIDER_PRESET_META)).toBeNull();
    expect(Object.isFrozen(PROVIDER_PRESET_META)).toBe(true);
    for (const key of ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty']) {
      expect(PROVIDER_PRESET_META[key], key).toBeUndefined();
    }
  });

  test('excludes DeepSeek-Flash and MiniMax-M4-Highspeed from minimax and minimax-cn picks', () => {
    for (const bad of ['DeepSeek-Flash', 'MiniMax-M4-Highspeed']) {
      expect(PROVIDER_PRESET_META.minimax?.picks).not.toContain(bad);
      expect(PROVIDER_PRESET_META['minimax-cn']?.picks).not.toContain(bad);
      expect(PROVIDER_PRESET_DEFAULTS.minimax?.picks).not.toContain(bad);
      expect(PROVIDER_PRESET_DEFAULTS['minimax-cn']?.picks).not.toContain(bad);
    }
    expect(PROVIDER_PRESET_META.minimax?.picks[0]).toBe('MiniMax-M4');
    expect(PROVIDER_PRESET_META['minimax-cn']?.picks[0]).toBe('MiniMax-M4');
  });

  test('resolves authHeader defaults, detects anthropic preset mismatch, and masks API keys', () => {
    expect(defaultAuthHeaderForProvider('minimax-cn', 'anthropic-messages')).toBe(false);
    expect(defaultAuthHeaderForProvider('minimax', 'anthropic-messages')).toBe(false);
    expect(defaultAuthHeaderForProvider('anthropic', 'anthropic-messages')).toBe(false);
    expect(defaultAuthHeaderForProvider('custom-anthropic', 'anthropic-messages')).toBe(false);
    expect(defaultAuthHeaderForProvider('custom-openai', 'openai-completions')).toBe(true);

    expect(
      isPresetAnthropicAuthHeaderMismatch({
        providerId: 'minimax-cn',
        api: 'anthropic-messages',
        baseUrl: 'https://api.minimaxi.com/anthropic',
        authHeader: true,
      }),
    ).toBe(true);
    expect(
      isPresetAnthropicAuthHeaderMismatch({
        providerId: 'minimax-cn',
        api: 'anthropic-messages',
        baseUrl: 'https://custom-proxy.example/anthropic',
        authHeader: true,
      }),
    ).toBe(false);
    expect(
      isPresetAnthropicAuthHeaderMismatch({
        providerId: 'minimax-cn',
        api: 'anthropic-messages',
        baseUrl: 'https://api.minimaxi.com/anthropic',
        authHeader: false,
      }),
    ).toBe(false);

    expect(maskProviderApiKey('sk-cp-1234567890abcdef')).toBe('sk-c••••cdef');
    expect(maskProviderApiKey('short')).toBe('••••rt');
    expect(maskProviderApiKey('')).toBeNull();
  });
});
