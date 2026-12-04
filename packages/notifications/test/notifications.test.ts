import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SsrfGuard } from '@moooni/uptime';
import { ChannelConfigError, DeliveryError, NotificationSender, describeChannel, parseChannelConfig, render, type NotificationMessage } from '../src/index.ts';

const msg: NotificationMessage = {
  kind: 'opened',
  title: '12 monitors down',
  severity: 'critical',
  project: 'Shop <prod>',
  incidentId: 'inc-1',
  incidentUrl: 'https://moooni.example.com/incidents/inc-1',
  alerts: Array.from({ length: 12 }, (_, i) => ({ label: `monitor ${i}`, message: 'timed out' })),
  totalAlerts: 12,
};

let server: http.Server;
let base: string;
let status = 200;
const received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      received.push({ headers: req.headers, body: b });
      res.writeHead(status);
      res.end(status === 200 ? '{"ok":true}' : 'nope');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

describe('channel config', () => {
  it('validates and describes channels without secrets', () => {
    expect(parseChannelConfig('email', { to: 'ops@example.com, dev@example.com' })).toEqual({ type: 'email', to: ['ops@example.com', 'dev@example.com'] });
    expect(() => parseChannelConfig('email', { to: 'not-an-address' })).toThrow(ChannelConfigError);
    expect(() => parseChannelConfig('telegram', { botToken: 'x', chatId: '1' })).toThrow(/botToken/);
    expect(() => parseChannelConfig('slack', { webhookUrl: 'javascript:alert(1)' })).toThrow(/http/);
    const tg = parseChannelConfig('telegram', { botToken: '123456:ABCDEFGHIJKLMNOPQRSTUVWX', chatId: '-100123' });
    expect(describeChannel(tg)).toBe('chat -100123');
    expect(describeChannel(parseChannelConfig('slack', { webhookUrl: 'https://hooks.slack.com/services/T/B/secret' }))).toBe('hooks.slack.com');
  });
});

describe('rendering', () => {
  it('lists at most 10 alerts and escapes HTML for Telegram', () => {
    const tg = render({ type: 'telegram', botToken: '1:x', chatId: '1' }, msg) as { body: { text: string } };
    expect(tg.body.text).toContain('Shop &lt;prod&gt;');
    expect(tg.body.text).toContain('…and 2 more');
    expect(tg.body.text.match(/• monitor/g)).toHaveLength(10);
    const slack = render({ type: 'slack', webhookUrl: 'https://x' }, msg) as { body: { text: string } };
    expect(slack.body.text).toBe('🔴 Incident opened: 12 monitors down');
    const resolved = render({ type: 'discord', webhookUrl: 'https://x' }, { ...msg, kind: 'resolved' }) as { body: { embeds: { color: number }[] } };
    expect(resolved.body.embeds[0]!.color).toBe(0x16a34a);
  });
});

describe('sending', () => {
  const sender = new NotificationSender({ guard: new SsrfGuard({ allowCidrs: ['127.0.0.1/32'] }) });

  it('signs webhook payloads', async () => {
    received.length = 0;
    await sender.send({ type: 'webhook', url: `${base}/hook`, secret: 's3cret' }, msg);
    const { headers, body } = received[0]!;
    const [t, v1] = String(headers['x-moooni-signature']).split(',').map((p) => p.split('=')[1]);
    expect(v1).toBe(createHmac('sha256', 's3cret').update(`${t}.${body}`).digest('hex'));
    expect(JSON.parse(body)).toMatchObject({ event: 'opened', incident: { id: 'inc-1' }, totalAlerts: 12 });
  });

  it('classifies failures as retryable or not', async () => {
    status = 503;
    await expect(sender.send({ type: 'slack', webhookUrl: `${base}/s` }, msg)).rejects.toMatchObject({ retryable: true });
    status = 404;
    await expect(sender.send({ type: 'slack', webhookUrl: `${base}/s` }, msg)).rejects.toMatchObject({ retryable: false, message: 'HTTP 404: nope' });
    status = 200;
  });

  it('refuses webhooks to private addresses', async () => {
    const strict = new NotificationSender({ guard: new SsrfGuard() });
    const err = await strict.send({ type: 'webhook', url: `${base}/hook` }, msg).catch((e) => e);
    expect(err).toBeInstanceOf(DeliveryError);
    expect(err).toMatchObject({ retryable: false, message: expect.stringMatching(/not allowed/) });
  });

  it('sends e-mail through the configured transport', async () => {
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const sent: string[] = [];
    const orig = transport.sendMail.bind(transport);
    transport.sendMail = (async (o: SendMailOptions) => {
      const info = await orig(o);
      sent.push((info as unknown as { message: string }).message);
      return info;
    }) as typeof transport.sendMail;
    await new NotificationSender({ guard: new SsrfGuard(), mailTransport: transport, smtpFrom: 'Moooni <alerts@example.com>' }).send({ type: 'email', to: ['ops@example.com'] }, msg);
    const m = JSON.parse(sent[0]!);
    expect(m.subject).toBe('🔴 Incident opened: 12 monitors down');
    expect(m.html).toContain('Shop &lt;prod&gt;');
    await expect(new NotificationSender({ guard: new SsrfGuard() }).send({ type: 'email', to: ['a@b.co'] }, msg)).rejects.toThrow('SMTP is not configured');
  });
});

describe('white-label product name', () => {
  const m = { kind: 'test' as const, title: 'Hi', severity: 'info' as const, project: 'Shop', alerts: [], totalAlerts: 0 };
  it('signs e-mails and names the Discord sender', () => {
    const mail = render({ type: 'email', to: ['a@b.test'] }, { ...m, brand: 'Acme <Watch>' }) as { text: string; html: string };
    expect(mail.text).toContain('Sent by Acme <Watch>');
    expect(mail.html).toContain('Sent by Acme &lt;Watch&gt;');
    expect((render({ type: 'discord', webhookUrl: 'https://d.test' }, { ...m, brand: 'Acme' }) as { body: { username: string } }).body.username).toBe('Acme');
    expect((render({ type: 'discord', webhookUrl: 'https://d.test' }, m) as { body: { username: string } }).body.username).toBe('Moooni');
  });
});
