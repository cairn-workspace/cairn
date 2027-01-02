import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { conditionalGet } from '../src/lib/conditional-get.js';

describe('conditionalGet', () => {
  it('sets weak etag, cache-control, and vary headers on 200 and returns 304 on matching If-None-Match', async () => {
    const app = new Hono();
    app.use('/items', conditionalGet());
    app.get('/items', (c) => c.json({ ok: true }));

    const first = await app.request('/items');
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^W\/"/);
    expect(first.headers.get('cache-control')).toBe('private, no-cache');
    expect(first.headers.get('vary')).toBe('Accept-Encoding, Cookie, Authorization');

    const second = await app.request('/items', {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(second.status).toBe(304);
    expect(second.headers.get('cache-control')).toBe('private, no-cache');
    expect(second.headers.get('vary')).toBe('Accept-Encoding, Cookie, Authorization');
  });

  it('does not attach cache-control or vary on non-200/304 responses', async () => {
    const app = new Hono();
    app.use('/missing', conditionalGet());
    app.get('/missing', (c) => c.json({ error: 'not_found' }, 404));

    const res = await app.request('/missing');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBeNull();
    expect(res.headers.get('vary')).toBeNull();
  });

  it('merges Vary headers case-insensitively and preserves wildcard Vary', async () => {
    const app = new Hono();
    app.use('*', conditionalGet());
    app.get('/partial', (c) => {
      c.header('Vary', 'accept-encoding, Origin');
      return c.text('ok');
    });
    app.get('/complete', (c) => {
      c.header('Vary', 'accept-encoding, cookie, authorization');
      return c.text('ok');
    });
    app.get('/wildcard', (c) => {
      c.header('Vary', ' * ');
      return c.text('ok');
    });

    const partial = await app.request('/partial');
    expect(partial.headers.get('vary')).toBe('accept-encoding, Origin, Cookie, Authorization');

    const complete = await app.request('/complete');
    expect(complete.headers.get('vary')).toBe('accept-encoding, cookie, authorization');

    const wildcard = await app.request('/wildcard');
    expect(wildcard.headers.get('vary')).toBe('*');
  });

  it('ignores volatileJsonKeys and normalizes countdownJsonKeys for stable weak ETags', async () => {
    let tick = 0;
    const payloads = [
      { id: 't1', updatedAt: '2027-01-01T00:00:01Z', retryInSec: 45, label: 'running' },
      { id: 't1', updatedAt: '2027-01-01T00:00:09Z', retryInSec: 12, label: 'running' },
      { id: 't1', updatedAt: '2027-01-01T00:00:15Z', retryInSec: 0, label: 'running' },
      { id: 't1', updatedAt: '2027-01-01T00:00:20Z', retryInSec: -5, label: 'running' },
      { id: 't1', updatedAt: '2027-01-01T00:00:25Z', retryInSec: 'soon', label: 'running' },
      { id: 't2', updatedAt: '2027-01-01T00:00:30Z', retryInSec: 45, label: 'running' },
    ];
    const app = new Hono();
    app.use(
      '/status',
      conditionalGet({
        volatileJsonKeys: ['updatedAt'],
        countdownJsonKeys: ['retryInSec'],
      }),
    );
    app.get('/status', (c) => c.json(payloads[tick++]));

    const r1 = await app.request('/status');
    const tag1 = r1.headers.get('etag');
    expect(tag1).toMatch(/^W\/"[0-9a-f]{40}"$/);

    const r2 = await app.request('/status', { headers: { 'if-none-match': tag1 ?? '' } });
    expect(r2.status).toBe(304);
    expect(r2.headers.get('etag')).toBe(tag1);

    const r3 = await app.request('/status', { headers: { 'if-none-match': tag1 ?? '' } });
    expect(r3.status).toBe(200);
    const tagZero = r3.headers.get('etag');
    expect(tagZero).not.toBe(tag1);

    const r4 = await app.request('/status', { headers: { 'if-none-match': tagZero ?? '' } });
    expect(r4.status).toBe(304);

    const r5 = await app.request('/status', { headers: { 'if-none-match': tagZero ?? '' } });
    expect(r5.status).toBe(200);
    expect(r5.headers.get('etag')).not.toBe(tagZero);

    const r6 = await app.request('/status', { headers: { 'if-none-match': tag1 ?? '' } });
    expect(r6.status).toBe(200);
    expect(r6.headers.get('etag')).not.toBe(tag1);
  });

  it('handles unwatched JSON, malformed JSON, empty body, pre-set etag, content-encoding, non-JSON, and HEAD/POST', async () => {
    let encodedTick = 0;
    let textTick = 0;
    const app = new Hono();
    app.use('*', conditionalGet({ volatileJsonKeys: ['now'] }));
    app.get('/plain-json', (c) => c.json({ stable: 1 }));
    app.get(
      '/invalid-json',
      () => new Response('{bad', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    app.get(
      '/empty-json',
      () => new Response('', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    app.get('/preset-etag', (c) => {
      c.header('etag', 'W/"custom"');
      return c.json({ now: 1 });
    });
    app.get('/encoded', (c) => {
      c.header('content-encoding', 'gzip');
      return c.json({ now: ++encodedTick });
    });
    app.get('/text', (c) => c.text(JSON.stringify({ now: ++textTick })));
    app.post('/mutate', (c) => c.json({ now: 1 }));

    const plain = await app.request('/plain-json');
    expect(plain.headers.get('etag')).toMatch(/^W\/"[0-9a-f]{40}"$/);

    const headPlain = await app.request('/plain-json', { method: 'HEAD' });
    expect(headPlain.status).toBe(200);
    expect(headPlain.headers.get('cache-control')).toBe('private, no-cache');

    const invalid = await app.request('/invalid-json');
    expect(invalid.status).toBe(200);
    expect(invalid.headers.get('cache-control')).toBe('private, no-cache');

    const empty = await app.request('/empty-json');
    expect(empty.status).toBe(200);
    expect(empty.headers.get('etag')).toBeNull();

    const preset = await app.request('/preset-etag');
    expect(preset.headers.get('etag')).toBe('W/"custom"');

    const enc1 = await app.request('/encoded');
    const enc2 = await app.request('/encoded');
    expect(enc1.headers.get('etag')).not.toBe(enc2.headers.get('etag'));

    const text1 = await app.request('/text');
    const text2 = await app.request('/text');
    expect(text1.headers.get('etag')).not.toBe(text2.headers.get('etag'));

    const post = await app.request('/mutate', { method: 'POST' });
    expect(post.status).toBe(200);
    expect(post.headers.get('etag')).toBeNull();
  });
});
