import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { smtpMailer } from '../src/index.ts';

/** A minimal SMTP server: accepts AUTH PLAIN and one message, and keeps what it received. */
let server: Server;
let port = 0;
const received: { auth: string[]; from: string; to: string[]; data: string }[] = [];

beforeAll(async () => {
  server = createServer((sock) => {
    const msg = { auth: [] as string[], from: '', to: [] as string[], data: '' };
    let inData = false;
    let buf = '';
    sock.write('220 test ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            received.push(msg);
            sock.write('250 OK queued\r\n');
          } else msg.data += `${line}\n`;
          continue;
        }
        const cmd = line.toUpperCase();
        if (cmd.startsWith('EHLO')) sock.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (cmd.startsWith('AUTH PLAIN')) {
          msg.auth = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\0');
          sock.write('235 Authenticated\r\n');
        } else if (cmd.startsWith('MAIL FROM')) {
          msg.from = line;
          sock.write('250 OK\r\n');
        } else if (cmd.startsWith('RCPT TO')) {
          msg.to.push(line);
          sock.write('250 OK\r\n');
        } else if (cmd === 'DATA') {
          inData = true;
          sock.write('354 go ahead\r\n');
        } else if (cmd === 'QUIT') sock.end('221 bye\r\n');
        else sock.write('250 OK\r\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('smtpMailer', () => {
  it('is null without SMTP_URL', () => {
    expect(smtpMailer({ smtpUrl: undefined })).toBeNull();
  });

  it('sends through the SMTP_URL server with its credentials and SMTP_FROM', async () => {
    // Same shape as Resend's: user "resend", the API key as password (here plain SMTP on localhost).
    const mailer = smtpMailer({ smtpUrl: `smtp://resend:re_test_key@127.0.0.1:${port}?ignoreTLS=true`, smtpFrom: 'Moooni <alerts@example.com>' })!;
    await mailer.send({ to: 'pat@example.com', subject: 'Reset your Moooni password', text: 'Link: https://x/reset-password/abc', html: '<p>Link</p>' });
    const m = received.at(-1)!;
    expect(m.auth).toEqual(['', 'resend', 're_test_key']);
    expect(m.from).toContain('<alerts@example.com>');
    expect(m.to).toEqual(['RCPT TO:<pat@example.com>']);
    expect(m.data).toContain('Subject: Reset your Moooni password');
    expect(m.data).toContain('Link: https://x/reset-password/abc');
  });

  it('defaults the sender to the product name when SMTP_FROM is not set', async () => {
    const mailer = smtpMailer({ smtpUrl: `smtp://127.0.0.1:${port}?ignoreTLS=true` })!;
    await mailer.send({ to: 'pat@example.com', subject: 's', text: 't', html: '<p>t</p>', brand: 'Acme "Ops"\r\nBcc: x@evil.test' });
    const m = received.at(-1)!;
    // The whole name is one quoted display name: its ":" and line break do not make it an address list or a header.
    expect(m.data).toMatch(/^From: "Acme \\?"Ops\\?" Bcc: x@evil\.test" <noreply@localhost>$/m);
    expect(m.data).not.toMatch(/^Bcc:/im);
    expect(m.from).toBe('MAIL FROM:<noreply@localhost>');
    expect(m.to).toEqual(['RCPT TO:<pat@example.com>']); // no injected recipient
  });
});
