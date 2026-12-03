import Type, { type Static } from 'typebox';

/** PAGE_VIEW `data` as sent by SDKs. */
export const PageViewDataSchema = Type.Object(
  {
    url: Type.String({ minLength: 1, maxLength: 2048 }),
    path: Type.Optional(Type.String({ maxLength: 1024 })),
    title: Type.Optional(Type.String({ maxLength: 512 })),
    referrer: Type.Optional(Type.String({ maxLength: 2048 })),
    screen: Type.Optional(Type.String({ maxLength: 16 })),
    language: Type.Optional(Type.String({ maxLength: 35 })),
  },
  { additionalProperties: true },
);
export type PageViewData = Static<typeof PageViewDataSchema>;

/** CUSTOM_EVENT `data` as sent by SDKs. */
export const CustomEventDataSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 200 }),
    path: Type.Optional(Type.String({ maxLength: 1024 })),
    url: Type.Optional(Type.String({ maxLength: 2048 })),
    properties: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: true },
);
export type CustomEventData = Static<typeof CustomEventDataSchema>;

/** Server-side enriched analytics payload (what workers store). No IP address. */
export interface AnalyticsEventData {
  visitorHash: string;
  path: string;
  title?: string;
  name?: string;
  referrerDomain?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  country?: string;
  browser?: string;
  os?: string;
  device?: string;
  screen?: string;
  language?: string;
  properties?: Record<string, unknown>;
}
