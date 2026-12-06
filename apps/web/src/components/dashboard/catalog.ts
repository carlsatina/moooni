import type { Component } from 'vue';
import { Activity, BarChart3, Bug, FolderKanban, Gauge, LayoutGrid, ListOrdered, ScrollText, Server, Timer, TrendingUp } from '@lucide/vue';
import { CARD_PERIODS, type CardPeriod, type CardSize, type CardType } from './helpers';

export * from './helpers';

export interface CardInfo {
  label: string;
  description: string;
  icon: Component;
  /** Organization cards ignore the project; project cards pick one (default: the first visible). */
  scope: 'org' | 'project';
  defaultSize: CardSize;
  /** Where "Open" in the card header goes; `?project=` is added for project cards. */
  link: string;
  load: () => Promise<{ default: Component }>;
}

/** Card catalog (ADR 0038); the server's enum is the source of truth for which types exist. */
const CATALOG: Record<CardType, CardInfo> = {
  'org-summary': {
    label: 'Organization summary',
    description: 'Projects, applications, logs and errors in the last 24 h.',
    icon: LayoutGrid,
    scope: 'org',
    defaultSize: 'lg',
    link: '/projects',
    load: () => import('./cards/OrgSummaryCard.vue'),
  },
  projects: {
    label: 'Projects',
    description: 'The projects you can see, with quick links.',
    icon: FolderKanban,
    scope: 'org',
    defaultSize: 'md',
    link: '/projects',
    load: () => import('./cards/ProjectsCard.vue'),
  },
  'log-severity': {
    label: 'Log volume by severity',
    description: 'Log events per severity in the last 24 h, all projects.',
    icon: ScrollText,
    scope: 'org',
    defaultSize: 'sm',
    link: '/logs',
    load: () => import('./cards/LogSeverityCard.vue'),
  },
  issues: {
    label: 'Top issues',
    description: 'Unresolved error issues with the most events.',
    icon: Bug,
    scope: 'project',
    defaultSize: 'md',
    link: '/issues',
    load: () => import('./cards/IssuesCard.vue'),
  },
  'error-trend': {
    label: 'Error trend',
    description: 'ERROR and FATAL log events over time.',
    icon: TrendingUp,
    scope: 'project',
    defaultSize: 'md',
    link: '/logs',
    load: () => import('./cards/ErrorTrendCard.vue'),
  },
  uptime: {
    label: 'Uptime',
    description: 'Monitor status, down ones first.',
    icon: Activity,
    scope: 'project',
    defaultSize: 'sm',
    link: '/uptime',
    load: () => import('./cards/UptimeCard.vue'),
  },
  visitors: {
    label: 'Visitors',
    description: 'Visitors and page views over time.',
    icon: BarChart3,
    scope: 'project',
    defaultSize: 'md',
    link: '/analytics',
    load: () => import('./cards/VisitorsCard.vue'),
  },
  'top-pages': {
    label: 'Top pages',
    description: 'Most visited pages.',
    icon: ListOrdered,
    scope: 'project',
    defaultSize: 'sm',
    link: '/analytics',
    load: () => import('./cards/TopPagesCard.vue'),
  },
  'web-vitals': {
    label: 'Web Vitals',
    description: 'LCP, INP, CLS and TTFB at p75 for the busiest pages.',
    icon: Gauge,
    scope: 'project',
    defaultSize: 'md',
    link: '/performance',
    load: () => import('./cards/WebVitalsCard.vue'),
  },
  'slow-transactions': {
    label: 'Slowest transactions',
    description: 'Transactions with the highest p95 duration.',
    icon: Timer,
    scope: 'project',
    defaultSize: 'md',
    link: '/performance',
    load: () => import('./cards/SlowTransactionsCard.vue'),
  },
  servers: {
    label: 'Server health',
    description: 'CPU, memory and disk per server; offline ones first.',
    icon: Server,
    scope: 'project',
    defaultSize: 'sm',
    link: '/infrastructure',
    load: () => import('./cards/ServersCard.vue'),
  },
};

export const CARDS = Object.fromEntries(
  Object.entries(CATALOG).map(([t, info]) => {
    const periods = CARD_PERIODS[t as CardType] ?? [];
    return [t, { ...info, periods, defaultPeriod: periods[0] }];
  }),
) as Record<CardType, CardInfo & { periods: CardPeriod[]; defaultPeriod: CardPeriod | undefined }>;
