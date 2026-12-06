import type { DashboardCard } from '@/lib/api';

/** Helpers shared by the catalog and the card bodies (kept apart from the catalog to avoid an import cycle). */
export type CardType = DashboardCard['type'];
export type CardSize = DashboardCard['size'];
export type CardPeriod = NonNullable<DashboardCard['period']>;

/** Periods each card type offers; the first is its default. Types without periods are absent. */
export const CARD_PERIODS: Partial<Record<CardType, CardPeriod[]>> = {
  issues: ['24h', '7d', '30d'],
  'error-trend': ['24h', '7d', '30d'],
  visitors: ['7d', '24h', '30d'],
  'top-pages': ['7d', '24h', '30d'],
  'web-vitals': ['24h', '7d'],
  'slow-transactions': ['24h', '7d', '30d'],
};

export const PERIOD_LABEL: Record<CardPeriod, string> = { '24h': 'Last 24 hours', '7d': 'Last 7 days', '30d': 'Last 30 days' };
export const PERIOD_MS: Record<CardPeriod, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };

/** The period a card uses: its own if the type supports it, else the type's default. */
export const periodOf = (c: Pick<DashboardCard, 'type' | 'period'>): CardPeriod | undefined => {
  const allowed = CARD_PERIODS[c.type];
  if (!allowed) return undefined;
  return c.period && allowed.includes(c.period) ? c.period : allowed[0];
};

export const SIZE_LABEL: Record<CardSize, string> = { sm: 'Small', md: 'Medium', lg: 'Wide' };
export const SIZE_CLASS: Record<CardSize, string> = { sm: 'lg:col-span-1', md: 'lg:col-span-2', lg: 'lg:col-span-3' };

/** A `from`/`to` pair ending now (rounded up to the minute); computed at fetch time so polling moves the window. */
export function rangeOf(period: CardPeriod): { from: string; to: string } {
  const to = Math.ceil(Date.now() / 60_000) * 60_000;
  return { from: new Date(to - PERIOD_MS[period]).toISOString(), to: new Date(to).toISOString() };
}

/** Poll while the tab is visible. */
export const poll = (ms: number) => () => (document.hidden ? false : ms);

export const newCardId = () => Math.random().toString(36).slice(2, 10);
