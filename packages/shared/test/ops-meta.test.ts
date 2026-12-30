import { describe, expect, test } from 'vitest';
import { META_AND_WORKSPACE_API_OPS } from '../src/protocol/client-api/ops-meta.js';

describe('META_AND_WORKSPACE_API_OPS user.patch-me', () => {
  const op = META_AND_WORKSPACE_API_OPS.find((item) => item.id === 'user.patch-me');

  test('builds path, metadata, and body for explicit body objects, locale shorthand, and non-object body', () => {
    expect(op).toBeDefined();
    expect(op?.method).toBe('PATCH');
    expect(op?.uiOnly).toBe(true);
    expect(op?.params?.locale?.required).toBe(false);
    expect(op?.params?.body?.required).toBe(false);
    expect(op?.buildPath({})).toBe('/api/user/me');
    expect(op?.buildBody?.({ body: { locale: 'en' } })).toEqual({ locale: 'en' });
    expect(op?.buildBody?.({ locale: 'zh' })).toEqual({ locale: 'zh' });
    expect(op?.buildBody?.({ body: ['not-an-object'], locale: 'en' })).toEqual({ locale: 'en' });
    expect(op?.buildBody?.({})).toEqual({});
  });
});
