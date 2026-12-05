import { createHmac } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { SsrfError, guardedPost, type SsrfGuard } from '@moooni/uptime';

export const CHANNEL_TYPES = ['email', 'telegram', 'slack', 'discord', 'teams', 'webhook'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

export type ChannelConfig =
  | { type: 'email'; to: string[] }
  | { type: 'telegram'; botToken: string; chatId: string }
  | { type: 'slack' | 'discord' | 'teams'; webhookUrl: string }
  | { type: 'webhook'; url: string; secret?: string; headers?: Record<string, string> };

export interface NotificationMessage {
  kind: 'opened' | 'update' | 'resolved' | 'escalation' | 'reminder' | 'test';
  title: string;
  severity: 'critical' | 'warning' | 'info';
  project: string;
  incidentId?: string;
  incidentUrl?: string;
  /** Firing alerts (labels with detail); the renderers list the first 10. */
  alerts: { label: string; message?: string | null }[];
  totalAlerts: number;
  openedAt?: string;
  resolvedAt?: string;
  /** Product name of the installation (white-label, ADR 0031); defaults to Moooni. */
  brand?: string;
}

export class ChannelConfigError extends Error {}

const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const https = (u: unknown, field: string) => {
  if (typeof u !== 'string' || !/^https?:\/\//.test(u) || u.length > 2048) throw new ChannelConfigError(`${field} must be an http(s) URL`);
  return u;
};

/** Validates and normalizes channel settings from the API. */
export function parseChannelConfig(type: ChannelType, raw: Record<string, unknown>): ChannelConfig {
  switch (type) {
    case 'email': {
      const to = (Array.isArray(raw.to) ? raw.to : String(raw.to ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
      if (!to.length || to.length > 20 || !to.every((a) => EMAIL.test(a))) throw new ChannelConfigError('to must be 1–20 e-mail addresses');
      return { type, to };
    }
    case 'telegram': {
      const botToken = String(raw.botToken ?? '');
      const chatId = String(raw.chatId ?? '');
      if (!/^\d+:[\w-]{20,}$/.test(botToken)) throw new ChannelConfigError('botToken looks invalid (expected 123456:ABC…)');
      if (!/^-?\d+$|^@\w{4,}$/.test(chatId)) throw new ChannelConfigError('chatId must be a numeric chat id or @channel');
      return { type, botToken, chatId };
    }
    case 'slack':
    case 'discord':
    case 'teams':
      return { type, webhookUrl: https(raw.webhookUrl, 'webhookUrl') };
    case 'webhook': {
      const headers = (raw.headers ?? {}) as Record<string, string>;
      if (typeof headers !== 'object' || Object.keys(headers).length > 10) throw new ChannelConfigError('headers: at most 10');
      const secret = raw.secret === undefined || raw.secret === '' ? undefined : String(raw.secret);
      return { type, url: https(raw.url, 'url'), ...(secret ? { secret } : {}), ...(Object.keys(headers).length ? { headers } : {}) };
    }
  }
}

/** Non-secret summary of a channel's settings for display. */
export function describeChannel(c: ChannelConfig): string {
  switch (c.type) {
    case 'email':
      return c.to.join(', ');
    case 'telegram':
      return `chat ${c.chatId}`;
    case 'webhook':
      return new URL(c.url).host + (c.secret ? ' (signed)' : '');
    default:
      return new URL(c.webhookUrl).host;
  }
}

const VERB: Record<NotificationMessage['kind'], string> = {
  opened: 'Incident opened',
  update: 'Incident updated',
  resolved: 'Resolved',
  escalation: 'Escalation — not acknowledged',
  reminder: 'Still open',
  test: 'Test notification',
};
const COLOR = { critical: 0xdc2626, warning: 0xf59e0b, info: 0x3b82f6, resolved: 0x16a34a };
const color = (m: NotificationMessage) => (m.kind === 'resolved' ? COLOR.resolved : COLOR[m.severity]);
const heading = (m: NotificationMessage) => `${m.kind === 'resolved' ? '✅' : m.severity === 'critical' ? '🔴' : m.severity === 'warning' ? '🟠' : 'ℹ️'} ${VERB[m.kind]}: ${m.title}`;
function lines(m: NotificationMessage): string[] {
  const shown = m.alerts.slice(0, 10).map((a) => `• ${a.label}${a.message ? ` — ${a.message}` : ''}`);
  if (m.totalAlerts > shown.length) shown.push(`…and ${m.totalAlerts - shown.length} more`);
  return shown;
}
export function plainText(m: NotificationMessage): string {
  return [heading(m), `Project: ${m.project}`, ...lines(m), ...(m.incidentUrl ? [m.incidentUrl] : [])].join('\n');
}
const escapeHtml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function render(c: ChannelConfig, m: NotificationMessage): { url: string; body: unknown; headers?: Record<string, string> } | { subject: string; text: string; html: string } {
  switch (c.type) {
    case 'slack':
      return {
        url: c.webhookUrl,
        body: {
          text: heading(m),
          attachments: [{ color: `#${color(m).toString(16).padStart(6, '0')}`, text: [`*Project:* ${m.project}`, ...lines(m)].join('\n') + (m.incidentUrl ? `\n<${m.incidentUrl}|Open incident>` : ''), mrkdwn_in: ['text'] }],
        },
      };
    case 'discord':
      return {
        url: c.webhookUrl,
        body: {
          username: (m.brand ?? 'Moooni').slice(0, 80),
          embeds: [{ title: heading(m).slice(0, 256), description: lines(m).join('\n').slice(0, 4000) || undefined, color: color(m), url: m.incidentUrl, fields: [{ name: 'Project', value: m.project, inline: true }] }],
          allowed_mentions: { parse: [] },
        },
      };
    case 'teams':
      // Incoming webhooks (Workflows) take an Adaptive Card.
      return {
        url: c.webhookUrl,
        body: {
          type: 'message',
          attachments: [{
            contentType: 'application/vnd.microsoft.card.adaptive',
            content: {
              $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
              type: 'AdaptiveCard',
              version: '1.4',
              body: [
                { type: 'TextBlock', text: heading(m), weight: 'Bolder', size: 'Medium', wrap: true, color: m.kind === 'resolved' ? 'Good' : m.severity === 'critical' ? 'Attention' : 'Warning' },
                { type: 'TextBlock', text: `Project: ${m.project}`, isSubtle: true, wrap: true },
                ...lines(m).map((l) => ({ type: 'TextBlock', text: l, wrap: true, spacing: 'None' })),
              ],
              actions: m.incidentUrl ? [{ type: 'Action.OpenUrl', title: 'Open incident', url: m.incidentUrl }] : [],
            },
          }],
        },
      };
    case 'telegram':
      return {
        url: `https://api.telegram.org/bot${c.botToken}/sendMessage`,
        body: {
          chat_id: c.chatId,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          text: [`<b>${escapeHtml(heading(m))}</b>`, `Project: ${escapeHtml(m.project)}`, ...lines(m).map(escapeHtml), ...(m.incidentUrl ? [`<a href="${escapeHtml(m.incidentUrl)}">Open incident</a>`] : [])].join('\n').slice(0, 4000),
        },
      };
    case 'webhook': {
      const payload = { version: 1, event: m.kind, incident: { id: m.incidentId, title: m.title, severity: m.severity, project: m.project, url: m.incidentUrl, openedAt: m.openedAt, resolvedAt: m.resolvedAt }, alerts: m.alerts.slice(0, 100), totalAlerts: m.totalAlerts };
      return { url: c.url, body: payload, headers: c.headers };
    }
    case 'email': {
      const sentBy = `Sent by ${m.brand ?? 'Moooni'}`;
      const text = `${plainText(m)}\n\n— ${sentBy}`;
      const html = `<div style="font-family:system-ui,sans-serif"><h2 style="color:#${color(m).toString(16).padStart(6, '0')};margin:0 0 8px">${escapeHtml(heading(m))}</h2><p style="color:#666;margin:0 0 12px">Project: ${escapeHtml(m.project)}</p><ul>${lines(m).map((l) => `<li>${escapeHtml(l.replace(/^• /, ''))}</li>`).join('')}</ul>${m.incidentUrl ? `<p><a href="${escapeHtml(m.incidentUrl)}">Open incident</a></p>` : ''}<p style="color:#999;font-size:12px">${escapeHtml(sentBy)}</p></div>`;
      return { subject: heading(m).slice(0, 200), text, html };
    }
  }
}

/** Signature header for webhook channels: `t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. */
export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

export interface SenderOptions {
  guard: SsrfGuard;
  /** smtp(s)://user:pass@host:port — required for e-mail channels. */
  smtpUrl?: string;
  smtpFrom?: string;
  /** Test hook: replaces the SMTP transport. */
  mailTransport?: Transporter;
  timeoutMs?: number;
}

export class DeliveryError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

/** Sends one message to one channel. Throws DeliveryError (retryable or not). */
export class NotificationSender {
  readonly #o: SenderOptions;
  #mail: Transporter | null = null;
  constructor(o: SenderOptions) {
    this.#o = o;
  }

  async send(c: ChannelConfig, m: NotificationMessage): Promise<void> {
    const r = render(c, m);
    if ('subject' in r) {
      const t = this.#transport();
      try {
        await t.sendMail({ from: this.#o.smtpFrom ?? defaultFrom(m.brand), to: (c as { to: string[] }).to, subject: r.subject, text: r.text, html: r.html });
      } catch (err) {
        // No SMTP reply (network) or a 4xx reply is transient; 5xx is permanent.
        const code = (err as { responseCode?: number }).responseCode;
        throw new DeliveryError(`SMTP: ${(err as Error).message.slice(0, 200)}`, code === undefined || code < 500);
      }
      return;
    }
    const body = JSON.stringify(r.body);
    const headers: Record<string, string> = { ...(r.headers ?? {}) };
    if (c.type === 'webhook' && c.secret) headers['x-moooni-signature'] = sign(c.secret, body);
    let res;
    try {
      res = await guardedPost(this.#o.guard, r.url, body, { headers, timeoutMs: this.#o.timeoutMs });
    } catch (err) {
      if (err instanceof SsrfError) throw new DeliveryError(err.message, false);
      // Never echo the URL: it is a secret for Telegram (token) and webhook channels.
      throw new DeliveryError(`request failed: ${(err as NodeJS.ErrnoException).code ?? (err as Error).name}`, true);
    }
    if (res.status >= 200 && res.status < 300) {
      if (c.type === 'telegram' && !/"ok"\s*:\s*true/.test(res.body)) throw new DeliveryError('Telegram rejected the message', false);
      return;
    }
    const retryable = res.status === 429 || res.status >= 500 || res.status === 408;
    throw new DeliveryError(`HTTP ${res.status}${c.type === 'telegram' ? '' : `: ${res.body.slice(0, 200)}`}`, retryable);
  }

  #transport(): Transporter {
    if (this.#o.mailTransport) return this.#o.mailTransport;
    if (!this.#o.smtpUrl) throw new DeliveryError('SMTP is not configured (SMTP_URL)', false);
    this.#mail ??= nodemailer.createTransport(this.#o.smtpUrl);
    return this.#mail;
  }
}

/**
 * Sender when SMTP_FROM is not set: the product name at noreply@localhost. Name and address are passed separately so
 * the name is quoted by nodemailer, never parsed as addresses (a ":" or "," in it would otherwise change the header).
 */
function defaultFrom(brand: string | undefined): { name: string; address: string } {
  return { name: (brand ?? 'Moooni').replace(/[\r\n\t]+/g, ' ').slice(0, 100), address: 'noreply@localhost' };
}

/** One e-mail to one person (account e-mails: invitations, password resets). */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Product name for the default sender name (branding). */
  brand?: string;
}

export interface Mailer {
  send(m: MailMessage): Promise<void>;
}

/** SMTP mailer (SMTP_URL / SMTP_FROM), or null when SMTP is not configured. */
export function smtpMailer(o: { smtpUrl?: string | undefined; smtpFrom?: string | undefined; transport?: Transporter }): Mailer | null {
  if (!o.smtpUrl && !o.transport) return null;
  let t: Transporter | null = o.transport ?? null;
  return {
    async send(m) {
      t ??= nodemailer.createTransport(o.smtpUrl!);
      const from = o.smtpFrom ?? defaultFrom(m.brand);
      await t.sendMail({ from, to: m.to, subject: m.subject, text: m.text, html: m.html });
    },
  };
}
