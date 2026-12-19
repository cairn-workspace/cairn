import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import type { ImEnv } from '../src/services/im/wechat.js';
import { createWechatAdapter } from '../src/services/im/wechat.js';

function makeStubEnv() {
  const urls: string[] = [];
  const env: ImEnv = {
    fetch: (async (url: unknown) => {
      const target = String(url);
      urls.push(target);
      if (target.includes('get_bot_qrcode')) {
        return new Response(
          JSON.stringify({ qrcode: 'qr-soak-1', qrcode_img_content: 'https://qr.example/soak' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (target.includes('get_qrcode_status')) {
        return new Response(
          JSON.stringify({
            status: 'confirmed',
            bot_token: 'tok-soak',
            ilink_bot_id: 'bot-soak',
            ilink_user_id: 'wx-stranger-1',
            baseurl: 'http://127.0.0.1:41234/',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected url: ${target}`);
    }) as typeof fetch,
    now: () => 1_700_000_000_000,
    sleep: async () => {},
    connectSocket: () => {
      throw new Error('offline');
    },
  };
  return { env, urls };
}

describe('s212 clean-profile onboarding soak invariants', () => {
  const prevQrBase = process.env.CAIRN_WECHAT_QR_BASE;

  afterEach(() => {
    if (prevQrBase === undefined) delete process.env.CAIRN_WECHAT_QR_BASE;
    else process.env.CAIRN_WECHAT_QR_BASE = prevQrBase;
  });

  test('wechat loginStart and loginWait honor CAIRN_WECHAT_QR_BASE for isolated clean-profile runs', async () => {
    process.env.CAIRN_WECHAT_QR_BASE = 'http://127.0.0.1:41234';
    const adapter = createWechatAdapter();
    const { env, urls } = makeStubEnv();

    const started = await adapter.loginStart?.(env);
    expect(started?.loginId).toMatch(/^wx_/);
    const polled = await adapter.loginWait?.(started?.loginId ?? '', env);

    expect(urls[0]).toMatch(/^http:\/\/127\.0\.0\.1:41234\/ilink\/bot\/get_bot_qrcode/);
    expect(urls[1]).toMatch(/^http:\/\/127\.0\.0\.1:41234\/ilink\/bot\/get_qrcode_status/);
    expect(polled?.status).toBe('done');
    if (polled?.status === 'done') {
      expect(polled.fields.token).toBe('tok-soak');
      expect(polled.fields.ilinkUserId).toBe('wx-stranger-1');
      expect(polled.fields.baseUrl).toBe('http://127.0.0.1:41234/');
    }
  });

  test('wechat loginStart falls back to default iLink host when CAIRN_WECHAT_QR_BASE is unset', async () => {
    delete process.env.CAIRN_WECHAT_QR_BASE;
    const adapter = createWechatAdapter();
    const { env, urls } = makeStubEnv();

    await adapter.loginStart?.(env);
    expect(urls[0]).toMatch(/^https:\/\/ilinkai\.weixin\.qq\.com\/ilink\/bot\/get_bot_qrcode/);
  });

  test('onboarding soak script uses SPA navigation without mid-recording full-page goto/reload', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const soakSource = readFileSync(
      resolve(repoRoot, 'scripts/ops/verify/s212-onboarding-soak.mjs'),
      'utf8',
    );
    const gotoMatches = soakSource.match(/\bpage\.goto\(/g) ?? [];
    const reloadMatches = soakSource.match(/\bpage\.reload\(/g) ?? [];
    expect(gotoMatches).toHaveLength(1);
    expect(reloadMatches).toHaveLength(0);
  });
});
