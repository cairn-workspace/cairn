import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ANDROID_MIN_TOUCH_TARGET_DP,
  androidApkArtifactName,
  buildAndroidPushRegistrationPayload,
  computeAndroidEdgeToEdgePadding,
  createAndroidBackDispatcher,
  normalizeAndroidFcmNotification,
  resolveAndroidSurfaceFallback,
  resolveAndroidTypeSize,
} from '../../apps/nsh/src/mobile/android-platform.ts';

test('system back dispatcher prioritizes overlays, then nav pop, then exit_app', () => {
  const events = [];
  let overlayOpen = true;
  let navDepth = 2;

  const back = createAndroidBackDispatcher({
    dismissOverlay: () => {
      if (!overlayOpen) return false;
      overlayOpen = false;
      events.push('overlay');
      return true;
    },
    popNav: () => {
      if (navDepth <= 1) return false;
      navDepth -= 1;
      events.push('nav');
      return true;
    },
  });

  assert.deepEqual(back.handleBackPress(), { handled: true, action: 'dismiss_overlay' });
  assert.deepEqual(back.handleBackPress(), { handled: true, action: 'pop_nav' });
  assert.deepEqual(back.handleBackPress(), { handled: false, action: 'exit_app' });
  assert.deepEqual(events, ['overlay', 'nav']);
});

test('edge-to-edge insets avoid double bottom padding when IME keyboard is open', () => {
  const closed = computeAndroidEdgeToEdgePadding({
    statusBarTop: 28,
    cutoutTop: 34,
    navBarBottom: 24,
    imeBottom: 0,
  });
  assert.deepEqual(closed, { top: 34, bottom: 24, composerBottom: 24 });

  const imeOpen = computeAndroidEdgeToEdgePadding({
    statusBarTop: 28,
    cutoutTop: 0,
    navBarBottom: 24,
    imeBottom: 312,
  });
  assert.deepEqual(imeOpen, { top: 28, bottom: 24, composerBottom: 312 });
});

test('provides Material plain surface fallback, typography scale, and 48dp touch target', () => {
  assert.equal(ANDROID_MIN_TOUCH_TARGET_DP, 48);
  const darkSurface = resolveAndroidSurfaceFallback('composer', 'dark');
  assert.equal(darkSurface.useGlass, false);
  assert.ok(darkSurface.background.startsWith('#'));
  assert.ok(darkSurface.elevationDp >= 2);

  assert.equal(resolveAndroidTypeSize('body', 1), 16);
  assert.equal(resolveAndroidTypeSize('body', 2.2), 24);
  assert.equal(resolveAndroidTypeSize('caption', 0.5), 10.2);
});

test('normalizes FCM push notifications into Cairn deep links and builds registration payload', () => {
  const note = normalizeAndroidFcmNotification({
    notification: { title: 'Task finished', body: 'Build #42 passed' },
    data: { threadId: 'thr_123', kind: 'task_done' },
  });
  assert.equal(note.deepLink, 'cairn://thread/thr_123');
  assert.equal(note.title, 'Task finished');

  const reg = buildAndroidPushRegistrationPayload({
    fcmToken: 'fcm_tok_abc',
    appVersion: '0.1.0',
    deviceModel: 'Pixel 9',
  });
  assert.deepEqual(reg, {
    platform: 'android',
    provider: 'fcm',
    token: 'fcm_tok_abc',
    appVersion: '0.1.0',
    deviceModel: 'Pixel 9',
  });
});

test('formats Android release APK artifact name and nsh.json declares Android icon', () => {
  assert.equal(androidApkArtifactName('0.1.9301'), 'Cairn-0.1.9301-android-universal.apk');
  assert.equal(
    androidApkArtifactName('v0.1.9301', 'arm64-v8a'),
    'Cairn-0.1.9301-android-arm64-v8a.apk',
  );

  const manifest = JSON.parse(readFileSync('apps/nsh/nsh.json', 'utf8'));
  assert.equal(manifest.icon.android, 'assets/icon.png');
});
