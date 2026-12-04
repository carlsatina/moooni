import { createHash } from 'node:crypto';
import { Type } from '@fastify/type-provider-typebox';
import { AppError, notFound } from '@moooni/shared';
import type { Prisma } from '@moooni/database';
import type { App, Services } from '../types.ts';
import { Nullable, errorResponses } from '../schemas.ts';
import { requireSuperAdmin } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';
import { ASSET_KINDS, BRANDING_KEY, publicBranding, type AssetKind, type BrandingService } from '../services/branding.ts';

const MAX_ASSET_BYTES = 512 * 1024;
/** Accepted image types, each checked against the file's own signature. */
const IMAGE_TYPES: Record<string, (b: Buffer) => boolean> = {
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  'image/x-icon': (b) => b.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])),
  'image/svg+xml': (b) => /<svg[\s>]/i.test(b.subarray(0, 4096).toString('utf8')),
};
const BrandingSchema = Type.Object({
  productName: Type.String(),
  primaryColor: Nullable(Type.String()),
  supportUrl: Nullable(Type.String()),
  supportEmail: Nullable(Type.String()),
  loginMessage: Nullable(Type.String()),
  showPoweredBy: Type.Boolean(),
  logoUrl: Nullable(Type.String()),
  faviconUrl: Nullable(Type.String()),
});
const KindParams = Type.Object({ kind: Type.Union(ASSET_KINDS.map((k) => Type.Literal(k))) });

/** White-label branding of the installation (ADR 0031). */
export async function brandingRoutes(app: App, s: Services, brand: BrandingService): Promise<void> {
  app.get(
    '/branding',
    {
      config: { public: true },
      schema: { tags: ['branding'], description: 'Product name, colors, images and support links (also used by the login page).', response: { 200: BrandingSchema } },
    },
    async () => publicBranding(await brand.get()),
  );

  app.get(
    '/branding/assets/:kind',
    { config: { public: true }, schema: { tags: ['branding'], params: KindParams } },
    async (req, reply) => {
      const a = await s.prisma.brandingAsset.findUnique({ where: { kind: req.params.kind } });
      if (!a) throw notFound('Image');
      const versioned = (req.query as { v?: string }).v === a.sha256.slice(0, 12);
      return reply
        .type(a.contentType)
        // An SVG opened directly must not run scripts or load anything.
        .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
        .header('cache-control', versioned ? 'public, max-age=31536000, immutable' : 'no-cache')
        .header('etag', `"${a.sha256}"`)
        .send(Buffer.from(a.data));
    },
  );

  app.put(
    '/admin/branding',
    {
      schema: {
        tags: ['admin'],
        description: 'Replace the branding settings (super administrators). Omitted fields return to their defaults.',
        body: Type.Object({
          productName: Type.String({ minLength: 1, maxLength: 60 }),
          primaryColor: Type.Optional(Nullable(Type.String({ pattern: '^#[0-9a-fA-F]{6}$' }))),
          supportUrl: Type.Optional(Nullable(Type.String({ maxLength: 2048, pattern: '^https?://' }))),
          supportEmail: Type.Optional(Nullable(Type.String({ format: 'email', maxLength: 254 }))),
          loginMessage: Type.Optional(Nullable(Type.String({ maxLength: 500 }))),
          showPoweredBy: Type.Optional(Type.Boolean()),
        }),
        response: { 200: BrandingSchema, ...errorResponses },
      },
    },
    async (req) => {
      requireSuperAdmin(req);
      const value = req.body as unknown as Prisma.InputJsonValue;
      await s.prisma.systemSetting.upsert({ where: { key: BRANDING_KEY }, create: { key: BRANDING_KEY, value }, update: { value } });
      brand.invalidate();
      await audit(s.prisma, req, { organizationId: null, action: 'platform.branding_updated', targetType: 'platform', targetId: null, metadata: { ...req.body } });
      return publicBranding(await brand.get());
    },
  );

  // Raw image bodies, only in this context.
  await app.register(async (images) => {
    for (const type of Object.keys(IMAGE_TYPES))
      images.addContentTypeParser(type, { parseAs: 'buffer', bodyLimit: MAX_ASSET_BYTES }, (_req, body, done) => done(null, body));

    images.put(
      '/admin/branding/assets/:kind',
      {
        schema: {
          tags: ['admin'],
          description: `Upload the logo or favicon as the raw request body (PNG, JPEG, WebP, ICO or SVG; at most ${MAX_ASSET_BYTES / 1024} KiB).`,
          params: KindParams,
          response: { 200: BrandingSchema, ...errorResponses },
        },
      },
      async (req) => {
        requireSuperAdmin(req);
        const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
        const body = req.body as Buffer;
        if (!Buffer.isBuffer(body) || !IMAGE_TYPES[type]?.(body)) throw new AppError('VALIDATION_FAILED', 'The file is not a valid PNG, JPEG, WebP, ICO or SVG image of the stated type');
        const kind = (req.params as { kind: AssetKind }).kind;
        const sha256 = createHash('sha256').update(body).digest('hex');
        await s.prisma.brandingAsset.upsert({ where: { kind }, create: { kind, contentType: type, data: new Uint8Array(body), sha256 }, update: { contentType: type, data: new Uint8Array(body), sha256 } });
        brand.invalidate();
        await audit(s.prisma, req, { organizationId: null, action: 'platform.branding_asset_updated', targetType: 'platform', targetId: null, metadata: { kind, contentType: type, bytes: body.length } });
        return publicBranding(await brand.get());
      },
    );
  });

  app.delete(
    '/admin/branding/assets/:kind',
    { schema: { tags: ['admin'], params: KindParams, response: { 200: BrandingSchema, ...errorResponses } } },
    async (req) => {
      requireSuperAdmin(req);
      await s.prisma.brandingAsset.deleteMany({ where: { kind: req.params.kind } });
      brand.invalidate();
      await audit(s.prisma, req, { organizationId: null, action: 'platform.branding_asset_removed', targetType: 'platform', targetId: null, metadata: { kind: req.params.kind } });
      return publicBranding(await brand.get());
    },
  );
}
