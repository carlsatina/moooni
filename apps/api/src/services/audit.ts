import type { FastifyRequest } from 'fastify';
import type { PrismaClient, Prisma } from '@moooni/database';

export interface AuditEntry {
  organizationId: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  metadata?: Prisma.InputJsonValue;
}

/** Records who changed what. Called inside the same request as the mutation. */
export async function audit(
  prisma: PrismaClient | Prisma.TransactionClient,
  req: FastifyRequest,
  e: AuditEntry,
): Promise<void> {
  const p = req.principal;
  await prisma.auditLog.create({
    data: {
      organizationId: e.organizationId,
      actorUserId: p?.kind === 'user' ? p.userId : null,
      actorApiKeyId: p?.kind === 'apiKey' ? p.apiKeyId : null,
      action: e.action,
      targetType: e.targetType,
      targetId: e.targetId ?? null,
      metadata: e.metadata ?? undefined,
      ip: req.ip,
      requestId: req.id,
    },
  });
}
