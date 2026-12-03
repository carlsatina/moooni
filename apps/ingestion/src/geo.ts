import { existsSync } from 'node:fs';
import type { Logger } from '@moooni/shared';

/**
 * Optional local GeoIP lookup (MaxMind/DB-IP country .mmdb). No external API calls.
 * Without GEOIP_DB_PATH the country is simply unknown.
 */
export class GeoLookup {
  #reader: { get(ip: string): { country?: { iso_code?: string }; registered_country?: { iso_code?: string } } | null } | null = null;

  static async open(path: string | undefined, logger: Logger): Promise<GeoLookup> {
    const g = new GeoLookup();
    if (!path) return g;
    if (!existsSync(path)) {
      logger.warn({ path }, 'GEOIP_DB_PATH does not exist; country lookup disabled');
      return g;
    }
    try {
      const maxmind = await import('maxmind');
      g.#reader = (await maxmind.default.open(path)) as never;
      logger.info({ path }, 'GeoIP database loaded');
    } catch (err) {
      logger.error({ err, path }, 'failed to open GeoIP database');
    }
    return g;
  }

  country(ip: string): string | undefined {
    if (!this.#reader) return undefined;
    try {
      const r = this.#reader.get(ip);
      return r?.country?.iso_code ?? r?.registered_country?.iso_code ?? undefined;
    } catch {
      return undefined;
    }
  }
}
