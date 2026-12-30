import net from 'node:net';
import { expect, test } from 'vitest';
import { smtpAlertFallback } from '../src/integrations/notifications/push-alerts.js';

function startMockSmtpServer(options: { rejectData?: boolean } = {}) {
  const captured: Array<{ mailFrom: string; rcptTo: string[]; data: string }> = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 localhost ESMTP test\r\n');
    let buffer = '';
    let inData = false;
    const mail = { mailFrom: '', rcptTo: [] as string[], data: '' };
    const lines: string[] = [];

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = buffer.indexOf('\r\n');
        if (end === -1) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            mail.data = lines.join('\r\n');
            captured.push({ ...mail, rcptTo: [...mail.rcptTo] });
            lines.length = 0;
            socket.write(options.rejectData ? '550 5.7.1 rejected\r\n' : '250 2.0.0 queued\r\n');
          } else {
            lines.push(line.startsWith('..') ? line.slice(1) : line);
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO ') || upper.startsWith('HELO ')) {
          socket.write('250-localhost\r\n250 AUTH PLAIN\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          socket.write('235 2.7.0 authenticated\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          mail.mailFrom = line.slice('MAIL FROM:'.length).trim();
          socket.write('250 2.1.0 ok\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          mail.rcptTo.push(line.slice('RCPT TO:'.length).trim());
          socket.write('250 2.1.5 ok\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          lines.length = 0;
          socket.write('354 end with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 bye\r\n');
          socket.end();
        } else {
          socket.write('502 5.5.1 unsupported\r\n');
        }
      }
    });
  });

  return new Promise<{
    port: number;
    captured: typeof captured;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('No port'));
      resolve({
        port: addr.port,
        captured,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

test('SMTP configuration is absent or rejects unsafe configuration', () => {
  expect(smtpAlertFallback({})).toBeNull();
  expect(() =>
    smtpAlertFallback({
      CAIRN_ALERT_SMTP_URL: 'https://mail.example',
      CAIRN_ALERT_EMAIL_TO: 'to@example.com',
    }),
  ).toThrow();
  expect(() =>
    smtpAlertFallback({
      CAIRN_ALERT_SMTP_URL: 'smtps://sender%40example.com:password@mail.example',
      CAIRN_ALERT_EMAIL_TO: 'to@example.com\r\nBcc: attacker@example.com',
    }),
  ).toThrow();
});

test('SMTP transport sends alert mail via nodemailer and rejects SMTP 5xx failures', async () => {
  const srv = await startMockSmtpServer();
  const rejectSrv = await startMockSmtpServer({ rejectData: true });
  try {
    const fallback = smtpAlertFallback({
      CAIRN_ALERT_SMTP_URL: `smtp://sender%40example.com:password@127.0.0.1:${srv.port}`,
      CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
    });
    if (!fallback) throw new Error('No fallback');
    await fallback.send(
      { title: 'Paused\r\nBcc: injected@example.com', body: 'Main red', href: '/app', tag: 'test' },
      'notification-id',
    );
    expect(srv.captured).toHaveLength(1);
    const mail = srv.captured[0];
    expect(mail?.mailFrom).toContain('sender@example.com');
    expect(mail?.rcptTo[0]).toContain('owner@example.com');
    expect(mail?.data).toContain('To: owner@example.com');
    expect(mail?.data).not.toContain('\r\nBcc:');
    expect(mail?.data).toContain('notification-id');

    const failFallback = smtpAlertFallback({
      CAIRN_ALERT_SMTP_URL: `smtp://sender%40example.com:password@127.0.0.1:${rejectSrv.port}`,
      CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
    });
    if (!failFallback) throw new Error('No fallback');
    await expect(
      failFallback.send({ title: 'Fail', body: '', href: '/', tag: '' }, 'id'),
    ).rejects.toThrow();
  } finally {
    await srv.close();
    await rejectSrv.close();
  }
});
