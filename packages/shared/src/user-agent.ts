/**
 * Small, dependency-free user-agent classifier for analytics breakdowns.
 * Deliberately coarse (family names only, no versions) to limit cardinality and fingerprinting.
 */
export interface UserAgentInfo {
  browser: string;
  os: string;
  device: 'desktop' | 'mobile' | 'tablet';
}

const BROWSERS: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\b(?:OPR|Opera)\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\bYaBrowser\//, 'Yandex'],
  [/\bVivaldi\//, 'Vivaldi'],
  [/\bBrave\//, 'Brave'],
  [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
  [/\bCriOS\//, 'Chrome'],
  [/\b(?:Chrome|Chromium)\//, 'Chrome'],
  [/\bVersion\/[\d.]+.*Safari\//, 'Safari'],
  [/\b(?:MSIE |Trident\/)/, 'Internet Explorer'],
];

const OSES: [RegExp, string][] = [
  [/\biPad\b/, 'iPadOS'],
  [/\b(?:iPhone|iPod)\b/, 'iOS'],
  [/\bAndroid\b/, 'Android'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bWindows\b/, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macOS'],
  [/\bLinux\b/, 'Linux'],
];

export function parseUserAgent(ua: string | undefined | null): UserAgentInfo {
  const s = ua ?? '';
  const browser = BROWSERS.find(([re]) => re.test(s))?.[1] ?? (s ? 'Other' : 'Unknown');
  const os = OSES.find(([re]) => re.test(s))?.[1] ?? (s ? 'Other' : 'Unknown');
  const tablet = /\biPad\b|\bTablet\b/i.test(s) || (/\bAndroid\b/.test(s) && !/\bMobile\b/.test(s));
  const mobile = !tablet && /\bMobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test(s);
  return { browser, os, device: tablet ? 'tablet' : mobile ? 'mobile' : 'desktop' };
}

/** IPv4/IPv6 exact match or CIDR containment. Invalid entries never match. */
export function ipMatches(ip: string, rule: string): boolean {
  const [base, bitsStr] = rule.split('/');
  if (!base) return false;
  const a = toBytes(ip);
  const b = toBytes(base);
  if (!a || !b || a.length !== b.length) return false;
  const bits = bitsStr === undefined ? a.length * 8 : Number(bitsStr);
  if (!Number.isInteger(bits) || bits < 0 || bits > a.length * 8) return false;
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if ((a[byte]! & mask) !== (b[byte]! & mask)) return false;
  }
  return true;
}

function toBytes(ip: string): number[] | null {
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4mapped) ip = v4mapped[1]!;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    const parts = ip.split('.').map(Number);
    return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
  }
  if (!ip.includes(':')) return null;
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  if (ip.split('::').length > 2) return null;
  const fill = ip.includes('::') ? 8 - h.length - t.length : 0;
  const groups = [...h, ...Array(fill).fill('0'), ...t];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.flatMap((g) => {
    const n = parseInt(g, 16);
    return [n >> 8, n & 0xff];
  });
}
