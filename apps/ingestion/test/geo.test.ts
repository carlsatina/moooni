import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLogger } from '@moooni/shared';
import { GeoLookup } from '../src/geo.ts';
import { buildMmdb } from './mmdb-fixture.ts';

const dir = mkdtempSync(join(tmpdir(), 'moooni-geo-'));
const logger = createLogger('test', 'silent');
const db = join(dir, 'country.mmdb');
writeFileSync(db, buildMmdb({
  '203.0.113.0/24': { country: { iso_code: 'NL' } },
  '198.51.100.0/25': { registered_country: { iso_code: 'JP' } },
  '192.0.2.7/32': { country: { iso_code: 'DE' }, registered_country: { iso_code: 'FR' } },
}));

describe('GeoLookup (local .mmdb, no network)', () => {
  it('resolves countries from the database', async () => {
    const g = await GeoLookup.open(db, logger);
    expect(g.country('203.0.113.42')).toBe('NL');
    expect(g.country('192.0.2.7')).toBe('DE'); // country wins over registered_country
    expect(g.country('198.51.100.3')).toBe('JP'); // falls back to registered_country
    expect(g.country('198.51.100.200')).toBeUndefined(); // outside the /25
    expect(g.country('8.8.8.8')).toBeUndefined();
  });

  it('never throws: invalid addresses, IPv6 against an IPv4 database, no or broken database', async () => {
    const g = await GeoLookup.open(db, logger);
    expect(g.country('not-an-ip')).toBeUndefined();
    expect(g.country('2001:db8::1')).toBeUndefined();
    expect((await GeoLookup.open(undefined, logger)).country('203.0.113.42')).toBeUndefined();
    expect((await GeoLookup.open(join(dir, 'missing.mmdb'), logger)).country('203.0.113.42')).toBeUndefined();
    const broken = join(dir, 'broken.mmdb');
    writeFileSync(broken, 'not a database');
    expect((await GeoLookup.open(broken, logger)).country('203.0.113.42')).toBeUndefined();
  });
});
