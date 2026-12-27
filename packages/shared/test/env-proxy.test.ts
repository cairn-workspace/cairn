import { describe, expect, test } from 'vitest';
import { envProxyPlan } from '../src/node/env-proxy.js';

const PROXY = 'http://127.0.0.1:7890';
const directHosts = (server: string) =>
  envProxyPlan({ HTTPS_PROXY: PROXY }, server).proxy?.noProxy.split(',') ?? [];

describe('envProxyPlan', () => {
  test('nothing set means no proxy', () => {
    expect(envProxyPlan({})).toEqual({ proxy: null, shown: null, ignored: false });
  });

  test('each scheme is read by itself, in either case, lower case first', () => {
    expect(envProxyPlan({ http_proxy: PROXY }).proxy).toMatchObject({
      httpProxy: PROXY,
      httpsProxy: '',
    });
    expect(envProxyPlan({ HTTPS_PROXY: PROXY }).proxy).toMatchObject({
      httpProxy: '',
      httpsProxy: PROXY,
    });
    expect(
      envProxyPlan({ https_proxy: PROXY, HTTPS_PROXY: 'http://other:1' }).proxy?.httpsProxy,
    ).toBe(PROXY);
  });

  test('what is not an http proxy is left out and reported', () => {
    for (const value of ['127.0.0.1:7890', 'socks5://127.0.0.1:7890', 'http://%zz@host:1']) {
      expect(envProxyPlan({ HTTPS_PROXY: value }), value).toEqual({
        proxy: null,
        shown: null,
        ignored: true,
      });
    }
    expect(envProxyPlan({ HTTP_PROXY: 'nope', HTTPS_PROXY: PROXY })).toMatchObject({
      proxy: { httpProxy: '', httpsProxy: PROXY },
      ignored: true,
    });
    expect(envProxyPlan({ HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY }).ignored).toBe(false);
  });

  test('the shown address leaves the name and password out', () => {
    expect(envProxyPlan({ HTTPS_PROXY: 'https://me:secret@proxy.example:8443' }).shown).toBe(
      'https://proxy.example:8443',
    );
  });

  test('loopback and the listed hosts stay direct, once each', () => {
    expect(
      envProxyPlan({ HTTPS_PROXY: PROXY, NO_PROXY: ' corp.example, localhost,' }).proxy?.noProxy,
    ).toBe('corp.example,localhost,127.0.0.1,::1');
  });

  test.each(['10.0.0.8', '192.168.1.4', '100.64.0.9', 'mini.local', 'mini.tail1.ts.net', 'mini'])(
    'a server at %s is reached directly',
    (host) => expect(directHosts(`http://${host}:8790`)).toContain(host),
  );

  test('a server on the internet goes through the proxy, and so does an unreadable address', () => {
    expect(directHosts('https://cairn.example.com')).toEqual(['localhost', '127.0.0.1', '::1']);
    expect(directHosts('not a url')).toEqual(['localhost', '127.0.0.1', '::1']);
  });
});
