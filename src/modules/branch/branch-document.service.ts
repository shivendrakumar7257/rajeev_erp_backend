import { Prisma, PrismaClient } from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../services/audit.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import {
  assertActorHasBranchModulePermission,
  assertActorHasModulePermissionInAnyDepartment,
  hasFullCompanyAuthority,
} from '../../services/permission.service';
import { storageService } from '../../services/storage.service';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { ALLOWED_DOCUMENT_MIME_TYPES, validateUploadedFileBuffer } from '../../utils/upload';
import { formatCalendarDate, getCompanyCalendarDate, parseCalendarDate } from '../hr/hr.utils';
import {
  ListBranchDocumentsQuery,
  UpdateBranchDocumentInput,
  UploadBranchDocumentInput,
} from './branch.validation';

const branchDocInclude = {
  branch: {
    select: { id: true, branchCode: true, name: true, city: true, isActive: true },
  },
  uploadedBy: {
    select: { id: true, name: true, email: true },
  },
  updatedBy: {
    select: { id: true, name: true, email: true },
  },
} satisfies Prisma.BranchDocumentInclude;

type BranchDocWithRelations = Prisma.BranchDocumentGetPayload<{
  include: typeof branchDocInclude;
}>;

export function computeDocumentExpiryStatus(
  expiryDate: Date | null,
  expiringWithinDays = 30,
): 'ACTIVE' | 'EXPIRING_SOON' | 'EXPIRED' | 'NO_EXPIRY' {
  if (!expiryDate) {
    return 'NO_EXPIRY';
  }
  const today = getCompanyCalendarDate(new Date(), 330);
  const diffDays = Math.floor((expiryDate.getTime() - today.getTime()) / 86_400_000);
  if (diffDays < 0) return 'EXPIRED';
  if (diffDays <= expiringWithinDays) return 'EXPIRING_SOON';
  return 'ACTIVE';
}

export function toBranchDocumentSummary(record: BranchDocWithRelations, expiringWithinDays = 30) {
  return {
    id: record.id,
    companyId: record.companyId,
    branchId: record.branchId,
    branch: record.branch,
    documentName: record.documentName,
    documentCategory: record.documentCategory,
    documentNumber: record.documentNumber,
    issueDate: record.issueDate ? formatCalendarDate(record.issueDate) : null,
    expiryDate: record.expiryDate ? formatCalendarDate(record.expiryDate) : null,
    expiryStatus: computeDocumentExpiryStatus(record.expiryDate, expiringWithinDays),
    storageKey: record.storageKey,
    storageDriver: record.storageDriver,
    downloadUrl: `/api/branches/${record.branchId}/documents/${record.id}/download`,
    originalFileName: record.originalFileName,
    fileType: record.fileType,
    fileExtension: record.fileExtension,
    fileSize: record.fileSize,
    notes: record.notes,
    isActive: record.isActive,
    uploadedBy: record.uploadedBy,
    updatedBy: record.updatedBy,
    uploadedAt: record.uploadedAt,
    updatedAt: record.updatedAt,
  };
}

async function authorizeBranchDocumentAction(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  action: 'READ' | 'WRITE' | 'EDIT' | 'DELETE',
  featureCode?: string,
) {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }
  try {
    await assertActorHasBranchModulePermission(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_DOCUMENTS,
      action,
      [branchId],
      featureCode,
    );
    return;
  } catch {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_DOCUMENTS,
      action,
    );
  }
}

export async function uploadBranchDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  file: Express.Multer.File | undefined,
  input: UploadBranchDocumentInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchDocumentAction(prisma, actor, branchId, 'WRITE', 'DOCUMENT_UPLOAD');

  if (!file) {
    throw new ValidationError('Document file is required', 'FILE_REQUIRED');
  }

  const issueDate = input.issueDate ? parseCalendarDate(input.issueDate) : null;
  const expiryDate = input.expiryDate ? parseCalendarDate(input.expiryDate) : null;
  if (issueDate && expiryDate && expiryDate < issueDate) {
    throw new ValidationError('expiryDate cannot be earlier than issueDate', 'INVALID_DATE_RANGE');
  }

  const validated = validateUploadedFileBuffer(file, ALLOWED_DOCUMENT_MIME_TYPES, 'branch document');
  const stored = await storageService.uploadFile({
    folder: `branches/${actor.companyId}/${branch.id}/documents`,
    buffer: file.buffer,
    mimeType: validated.mimeType,
    extension: validated.extension,
    originalName: file.originalname,
  });

  try {
    const created = await prisma.$transaction(async (tx) => {
      const doc = await tx.branchDocument.create({
        data: {
          companyId: actor.companyId,
          branchId: branch.id,
          documentName: input.documentName,
          documentCategory: input.documentCategory,
          documentNumber: input.documentNumber ?? null,
          issueDate,
          expiryDate,
          storageKey: stored.key,
          storageDriver: stored.driver,
          originalFileName: file.originalname || `${input.documentName}${validated.extension}`,
          fileType: stored.mimeType,
          fileExtension: stored.extension,
          fileSize: stored.size,
          notes: input.notes ?? null,
          isActive: true,
          uploadedById: actor.userId,
          updatedById: actor.userId,
        },
        include: branchDocInclude,
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'BRANCH_DOCUMENT_UPLOADED',
        entityType: 'BRANCH_DOCUMENT',
        entityId: doc.id,
        metadata: {
          branchId: branch.id,
          branchCode: branch.branchCode,
          documentName: doc.documentName,
          documentCategory: doc.documentCategory,
          documentNumber: doc.documentNumber,
          expiryDate: input.expiryDate ?? null,
          storageDriver: doc.storageDriver,
          storageKey: doc.storageKey,
        },
        context,
      });

      return doc;
    });

    return toBranchDocumentSummary(created);
  } catch (err) {
    try {
      await storageService.deleteFile(stored.key, stored.driver);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export async function listBranchDocuments(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  query: ListBranchDocumentsQuery,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
    select: { id: true },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchDocumentAction(prisma, actor, branchId, 'READ', 'DOCUMENT_VIEW');

  const today = getCompanyCalendarDate(new Date(), 330);
  const soonCutoff = new Date(today.getTime() + query.expiringWithinDays * 86_400_000);

  let expiryFilter: Prisma.BranchDocumentWhereInput = {};
  if (query.expiryStatus === 'EXPIRED') {
    expiryFilter = { expiryDate: { lt: today } };
  } else if (query.expiryStatus === 'EXPIRING_SOON') {
    expiryFilter = { expiryDate: { gte: today, lte: soonCutoff } };
  } else if (query.expiryStatus === 'ACTIVE') {
    expiryFilter = { expiryDate: { gt: soonCutoff } };
  } else if (query.expiryStatus === 'NO_EXPIRY') {
    expiryFilter = { expiryDate: null };
  }

  const where: Prisma.BranchDocumentWhereInput = {
    companyId: actor.companyId,
    branchId,
    ...(query.isActive !== undefined ? { isActive: query.isActive } : { isActive: true }),
    ...(query.category
      ? { documentCategory: { equals: query.category, mode: 'insensitive' } }
      : {}),
    ...expiryFilter,
    ...(query.search
      ? {
          OR: [
            { documentName: { contains: query.search, mode: 'insensitive' } },
            { documentCategory: { contains: query.search, mode: 'insensitive' } },
            { documentNumber: { contains: query.search, mode: 'insensitive' } },
            { originalFileName: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items] = await Promise.all([
    prisma.branchDocument.count({ where }),
    prisma.branchDocument.findMany({
      where,
      include: branchDocInclude,
      orderBy: [{ uploadedAt: 'desc' }],
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: items.map((doc) => toBranchDocumentSummary(doc, query.expiringWithinDays)),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function listExpiringOrExpiredBranchDocuments(
  prisma: PrismaClient,
  actor: AuthContext,
  options: { branchId?: string; status: 'EXPIRING_SOON' | 'EXPIRED'; withinDays?: number },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  let authorizedBranchIds: string[] | null = null;
  if (options.branchId) {
    await authorizeBranchDocumentAction(prisma, actor, options.branchId, 'READ', 'DOCUMENT_VIEW');
    authorizedBranchIds = [options.branchId];
  } else if (!hasFullCompanyAuthority(actor)) {
    try {
      authorizedBranchIds = await assertActorHasBranchModulePermission(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.BRANCH_DOCUMENTS,
        'READ',
        undefined,
        'DOCUMENT_VIEW',
      );
    } catch {
      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.BRANCH_DOCUMENTS,
        'READ',
      );
    }
  }

  const today = getCompanyCalendarDate(new Date(), 330);
  const withinDays = options.withinDays ?? 30;
  const soonCutoff = new Date(today.getTime() + withinDays * 86_400_000);

  const items = await prisma.branchDocument.findMany({
    where: {
      companyId: actor.companyId,
      isActive: true,
      ...(authorizedBranchIds !== null ? { branchId: { in: authorizedBranchIds } } : {}),
      expiryDate:
        options.status === 'EXPIRED'
          ? { lt: today }
          : { gte: today, lte: soonCutoff },
    },
    include: branchDocInclude,
    orderBy: [{ expiryDate: 'asc' }],
  });

  return {
    status: options.status,
    withinDays,
    items: items.map((doc) => toBranchDocumentSummary(doc, withinDays)),
  };
}

export async function getBranchDocumentById(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  documentId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const doc = await prisma.branchDocument.findFirst({
    where: { id: documentId, branchId, companyId: actor.companyId },
    include: branchDocInclude,
  });
  if (!doc) {
    throw new NotFoundError('Branch document not found', 'BRANCH_DOCUMENT_NOT_FOUND');
  }

  await authorizeBranchDocumentAction(prisma, actor, branchId, 'READ', 'DOCUMENT_VIEW');
  return toBranchDocumentSummary(doc);
}

export async function downloadBranchDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  documentId: string,
  options: { delivery: 'stream' | 'url'; expiresInSeconds?: number },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const doc = await prisma.branchDocument.findFirst({
    where: { id: documentId, branchId, companyId: actor.companyId },
    include: branchDocInclude,
  });
  if (!doc) {
    throw new NotFoundError('Branch document not found', 'BRANCH_DOCUMENT_NOT_FOUND');
  }

  await authorizeBranchDocumentAction(prisma, actor, branchId, 'READ', 'DOCUMENT_DOWNLOAD');

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'BRANCH_DOCUMENT_DOWNLOADED',
    entityType: 'BRANCH_DOCUMENT',
    entityId: doc.id,
    metadata: {
      branchId,
      documentName: doc.documentName,
      delivery: options.delivery,
    },
    context,
  });

  if (options.delivery === 'url') {
    const signed = await storageService.getSignedUrl(
      doc.storageKey,
      {
        expiresInSeconds: options.expiresInSeconds,
        downloadFilename: doc.originalFileName,
        contentType: doc.fileType,
        disposition: 'attachment',
        localFallbackUrl: `/api/branches/${branchId}/documents/${doc.id}/download`,
      },
      doc.storageDriver,
    );
    return {
      mode: 'url' as const,
      documentId: doc.id,
      fileName: doc.originalFileName,
      mimeType: doc.fileType,
      downloadUrl: signed.url,
      expiresInSeconds: signed.expiresInSeconds,
      storageDriver: signed.driver,
    };
  }

  const stored = await storageService.getFile(doc.storageKey, doc.storageDriver);
  return {
    mode: 'stream' as const,
    buffer: stored.buffer,
    contentType: stored.contentType ?? doc.fileType,
    filename: doc.originalFileName,
  };
}

export async function updateBranchDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  documentId: string,
  input: UpdateBranchDocumentInput,
  file?: Express.Multer.File,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const existing = await prisma.branchDocument.findFirst({
    where: { id: documentId, branchId, companyId: actor.companyId },
    include: branchDocInclude,
  });
  if (!existing) {
    throw new NotFoundError('Branch document not found', 'BRANCH_DOCUMENT_NOT_FOUND');
  }

  await authorizeBranchDocumentAction(prisma, actor, branchId, 'EDIT', 'DOCUMENT_UPDATE');

  const nextIssueDate =
    input.issueDate === undefined
      ? existing.issueDate
      : input.issueDate === null
        ? null
        : parseCalendarDate(input.issueDate);
  const nextExpiryDate =
    input.expiryDate === undefined
      ? existing.expiryDate
      : input.expiryDate === null
        ? null
        : parseCalendarDate(input.expiryDate);

  if (nextIssueDate && nextExpiryDate && nextExpiryDate < nextIssueDate) {
    throw new ValidationError('expiryDate cannot be earlier than issueDate', 'INVALID_DATE_RANGE');
  }

  let newFileMeta:
    | {
        key: string;
        driver: typeof existing.storageDriver;
        mimeType: string;
        extension: string;
        size: number;
        originalName: string;
      }
    | undefined;

  if (file) {
    const validated = validateUploadedFileBuffer(file, ALLOWED_DOCUMENT_MIME_TYPES, 'branch document');
    const uploaded = await storageService.replaceFile(
      existing.storageKey,
      {
        folder: `branches/${actor.companyId}/${branchId}/documents`,
        buffer: file.buffer,
        mimeType: validated.mimeType,
        extension: validated.extension,
        originalName: file.originalname,
      },
      existing.storageDriver,
    );
    newFileMeta = {
      key: uploaded.key,
      driver: uploaded.driver,
      mimeType: uploaded.mimeType,
      extension: uploaded.extension,
      size: uploaded.size,
      originalName: file.originalname || `${existing.documentName}${uploaded.extension}`,
    };
  }

  const updated = await prisma.$transaction(async (tx) => {
    const doc = await tx.branchDocument.update({
      where: { id: existing.id },
      data: {
        ...(input.documentName !== undefined ? { documentName: input.documentName } : {}),
        ...(input.documentCategory !== undefined ? { documentCategory: input.documentCategory } : {}),
        ...(input.documentNumber !== undefined ? { documentNumber: input.documentNumber } : {}),
        issueDate: nextIssueDate,
        expiryDate: nextExpiryDate,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(newFileMeta
          ? {
              storageKey: newFileMeta.key,
              storageDriver: newFileMeta.driver,
              fileType: newFileMeta.mimeType,
              fileExtension: newFileMeta.extension,
              fileSize: newFileMeta.size,
              originalFileName: newFileMeta.originalName,
            }
          : {}),
        updatedById: actor.userId,
      },
      include: branchDocInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: file ? 'BRANCH_DOCUMENT_REPLACED' : 'BRANCH_DOCUMENT_UPDATED',
      entityType: 'BRANCH_DOCUMENT',
      entityId: doc.id,
      metadata: {
        branchId,
        documentName: doc.documentName,
        documentCategory: doc.documentCategory,
        replacedFile: Boolean(file),
      },
      context,
    });

    return doc;
  });

  return toBranchDocumentSummary(updated);
}

export async function deleteBranchDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  documentId: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const existing = await prisma.branchDocument.findFirst({
    where: { id: documentId, branchId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Branch document not found', 'BRANCH_DOCUMENT_NOT_FOUND');
  }

  await authorizeBranchDocumentAction(prisma, actor, branchId, 'DELETE', 'DOCUMENT_DELETE');

  await prisma.$transaction(async (tx) => {
    await tx.branchDocument.delete({ where: { id: existing.id } });
    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_DOCUMENT_DELETED',
      entityType: 'BRANCH_DOCUMENT',
      entityId: existing.id,
      metadata: {
        branchId,
        documentName: existing.documentName,
        documentCategory: existing.documentCategory,
        storageKey: existing.storageKey,
      },
      context,
    });
  });

  try {
    await storageService.deleteFile(existing.storageKey, existing.storageDriver);
  } catch {
    // Best-effort storage cleanup
  }

  return { deleted: true, id: existing.id };
}
