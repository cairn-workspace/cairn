import nodemailer from 'nodemailer';
import { afterEach, expect, test, vi } from 'vitest';
import { smtpAlertFallback } from '../src/services/push-alerts.js';

afterEach(() => {
  vi.restoreAllMocks();
});

test('smtpAlertFallback derives default port and TLS mode from smtp vs smtps URL', () => {
  const spy = vi.spyOn(nodemailer, 'createTransport');

  smtpAlertFallback({
    CAIRN_ALERT_SMTP_URL: 'smtp://sender%40example.com:password@mail.example',
    CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
  });
  expect(spy).toHaveBeenLastCalledWith(
    expect.objectContaining({ host: 'mail.example', port: 587, secure: false }),
  );

  smtpAlertFallback({
    CAIRN_ALERT_SMTP_URL: 'smtps://sender%40example.com:password@mail.example',
    CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
  });
  expect(spy).toHaveBeenLastCalledWith(
    expect.objectContaining({ host: 'mail.example', port: 465, secure: true }),
  );

  smtpAlertFallback({
    CAIRN_ALERT_SMTP_URL: 'smtp://sender%40example.com:password@mail.example:2525',
    CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
  });
  expect(spy).toHaveBeenLastCalledWith(
    expect.objectContaining({ host: 'mail.example', port: 2525, secure: false }),
  );
});
