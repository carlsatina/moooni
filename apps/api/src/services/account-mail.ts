import { randomBytes } from 'node:crypto';
import { sha256Hex } from '@moooni/shared';

/** Invitation links work for 7 days, password reset links for 1 hour (ADR 0037). */
export const INVITE_TTL_MS = 7 * 24 * 3600_000;
export const RESET_TTL_MS = 3600_000;

/** A link token (256 bits, URL-safe) and the hash that is stored instead of it. */
export function linkToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: sha256Hex(token) };
}
/** Only well-formed tokens are looked up. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Names typed by users go into subjects and plain text: no line breaks, bounded length. */
const plain = (v: string) => v.replace(/[\r\n\t]+/g, ' ').slice(0, 100);

function html(paragraphs: string[], button: { label: string; url: string }, footer: string): string {
  const p = (t: string) => `<p style="margin:0 0 16px;font:15px/1.5 -apple-system,'Segoe UI',sans-serif;color:#16213e">${t}</p>`;
  return `<!doctype html><html><body style="margin:0;padding:32px;background:#f6f8fb">
<div style="max-width:520px;margin:0 auto;padding:32px;background:#fff;border-radius:8px">
${paragraphs.map(p).join('\n')}
<p style="margin:24px 0"><a href="${esc(button.url)}" style="display:inline-block;padding:11px 20px;border-radius:6px;background:#16213e;color:#fff;font:600 15px -apple-system,'Segoe UI',sans-serif;text-decoration:none">${esc(button.label)}</a></p>
<p style="margin:0;font:13px/1.5 -apple-system,'Segoe UI',sans-serif;color:#56627a">${footer}<br>${esc(button.url)}</p>
</div></body></html>`;
}

export function invitationMail(o: { brand: string; organization: string; inviter: string | null; url: string }) {
  const who = o.inviter ? `${plain(o.inviter)} invited you` : 'You are invited';
  const subject = `${who} to ${plain(o.organization)} on ${plain(o.brand)}`;
  const text = [
    `${who} to join ${plain(o.organization)} on ${plain(o.brand)}.`,
    '',
    `Accept the invitation: ${o.url}`,
    '',
    'The link works for 7 days. If you did not expect this invitation, ignore this e-mail.',
  ].join('\n');
  return {
    subject,
    text,
    html: html(
      [`${esc(who)} to join <strong>${esc(plain(o.organization))}</strong> on ${esc(plain(o.brand))}.`],
      { label: 'Accept invitation', url: o.url },
      'The link works for 7 days. If you did not expect this invitation, ignore this e-mail. Link:',
    ),
  };
}

export function passwordResetMail(o: { brand: string; url: string }) {
  const text = [
    `Someone asked to reset the password of your ${plain(o.brand)} account.`,
    '',
    `Choose a new password: ${o.url}`,
    '',
    'The link works for one hour and only once. If you did not ask for this, ignore this e-mail: your password stays as it is.',
  ].join('\n');
  return {
    subject: `Reset your ${plain(o.brand)} password`,
    text,
    html: html(
      [`Someone asked to reset the password of your ${esc(plain(o.brand))} account.`],
      { label: 'Choose a new password', url: o.url },
      'The link works for one hour and only once. If you did not ask for this, ignore this e-mail: your password stays as it is. Link:',
    ),
  };
}
