import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROVIDER_PRESET_META } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import * as dialogModule from '../src/resources/create-provider-dialog.js';

const DIALOG_SOURCE = readFileSync(
  resolve(import.meta.dirname, '../src/resources/create-provider-dialog.tsx'),
  'utf8',
);

describe('CreateProviderDialog preset Base URL placeholder stability', () => {
  it('does not unmount the preset Base URL input based on live baseUrlHasPlaceholder', () => {
    expect(DIALOG_SOURCE).not.toMatch(/\{preset\s*!==\s*null\s*&&\s*baseUrlHasPlaceholder\s*&&/);
  });

  it('keeps the Base URL field mounted for placeholder presets regardless of live edits and hides it for fixed-URL presets', () => {
    const presetNeedsBaseUrlInput = (
      dialogModule as {
        presetNeedsBaseUrlInput?: (defaultBaseUrl: string | undefined) => boolean;
      }
    ).presetNeedsBaseUrlInput;
    expect(typeof presetNeedsBaseUrlInput).toBe('function');
    if (presetNeedsBaseUrlInput === undefined) return;

    expect(presetNeedsBaseUrlInput(PROVIDER_PRESET_META['cloudflare-workers-ai']?.baseUrl)).toBe(
      true,
    );
    expect(presetNeedsBaseUrlInput(PROVIDER_PRESET_META['cloudflare-ai-gateway']?.baseUrl)).toBe(
      true,
    );
    expect(presetNeedsBaseUrlInput(PROVIDER_PRESET_META.openai?.baseUrl)).toBe(false);
    expect(presetNeedsBaseUrlInput(PROVIDER_PRESET_META.anthropic?.baseUrl)).toBe(false);
    expect(presetNeedsBaseUrlInput(undefined)).toBe(true);
    expect(presetNeedsBaseUrlInput('   ')).toBe(true);
  });

  it('skips preset model probing while baseUrl is invalid', () => {
    expect(DIALOG_SOURCE).toMatch(
      /if\s*\(\s*key\s*===\s*''\s*\|\|\s*baseUrlHasPlaceholder\s*\|\|\s*!baseUrlValid\s*\)/,
    );
  });
});
