import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { BOOT_SPLASH_ACTIONS, bootSplashHtml } from '../src/boot-splash-page.js';

describe('bootSplashHtml', () => {
  test('renders starting progress in zh and en using Cairn Light/Dark tokens and reduced-motion rules', () => {
    const zh = bootSplashHtml({ locale: 'zh', stage: 'starting' });
    expect(zh).toContain('lang="zh-CN"');
    expect(zh).toContain('Cairn');
    expect(zh).toContain('正在启动本机服务…');
    expect(zh).toContain('--canvas: #f4f4f4');
    expect(zh).toContain('--canvas: #292c2f');
    expect(zh).toContain('prefers-reduced-motion: reduce');
    expect(zh).not.toContain('Error:');
    expect(zh).not.toMatch(/\.starting,\s*\.recovery\s*\{[^}]*border:/);

    const en = bootSplashHtml({ locale: 'en', stage: 'starting' });
    expect(en).toContain('lang="en"');
    expect(en).toContain('Starting local service');
  });

  test('renders localized recovery card with escaped error reason, Open Logs, and Retry Startup actions', () => {
    const html = bootSplashHtml({
      locale: 'zh',
      stage: 'error',
      reason: 'EADDRINUSE <8787>',
      logPath: '/Users/demo/Library/Logs/Cairn/server.log',
    });
    expect(html).toContain('Cairn 启动未完成');
    expect(html).toContain('EADDRINUSE &lt;8787&gt;');
    expect(html).toContain('/Users/demo/Library/Logs/Cairn/server.log');
    expect(html).toContain(BOOT_SPLASH_ACTIONS.openLogs);
    expect(html).toContain(BOOT_SPLASH_ACTIONS.retry);
    expect(html).toContain('查看日志');
    expect(html).toContain('重试启动');

    const en = bootSplashHtml({
      locale: 'en',
      stage: 'error',
      reason: 'Port unavailable',
      logPath: '/tmp/cairn/server.log',
    });
    expect(en).toContain('Cairn did not start');
    expect(en).toContain('Open logs');
    expect(en).toContain('Retry startup');
  });
});

describe('desktop main cold-boot splash integration', () => {
  test('main.ts opens splash at boot, closes when openWindow shows, and recovers on failure', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/main.ts'), 'utf8');
    expect(src).toContain('openBootSplash');
    expect(src).toContain('closeBootSplash');
    expect(src).toContain('BOOT_SPLASH_ACTIONS.openLogs');
    expect(src).toContain('BOOT_SPLASH_ACTIONS.retry');
    expect(src).toContain('showBootRecovery');
    expect(src).toContain('width: 400');
    expect(src).toContain('height: 230');
    expect(src).toContain('app.dock?.hide?.()');
  });
});
