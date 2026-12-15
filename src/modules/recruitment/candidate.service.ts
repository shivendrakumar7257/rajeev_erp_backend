import {
  CandidateDocumentType,
  Prisma,
  PrismaClient,
  StorageDriver,
} from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../services/audit.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import { isProductionStorageMode, storageService } from '../../services/storage.service';
import { ConflictError, NotFoundError } from '../../utils/errors';
import { ALLOWED_DOCUMENT_MIME_TYPES, validateUploadedFileBuffer } from '../../utils/upload';
import { parseCalendarDate } from '../hr/hr.utils';
import {
  allocateNextCandidateCode,
  assertRecruitmentFeaturePermission,
  canViewRecruitmentSalary,
  ensureDefaultCandidateSources,
  normalizeCandidateEmail,
  normalizeCandidateMobile,
  RECRUITMENT_FEATURES,
} from './recruitment.shared';
import { CreateCandidateInput, UpdateCandidateInput } from './recruitment.validation';

export async function listCandidateSources(prisma: PrismaClient, actor: AuthContext) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await ensureDefaultCandidateSources(prisma, actor.companyId);
  return prisma.candidateSource.findMany({
    where: { companyId: actor.companyId },
    orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
  });
}

export async function createCandidateSource(
  prisma: PrismaClient,
  actor: AuthContext,
  input: { name: string; code: string; description?: string },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(prisma, actor, RECRUITMENT_FEATURES.CANDIDATE, 'WRITE');

  try {
    return await prisma.candidateSource.create({
      data: {
        companyId: actor.companyId,
        name: input.name,
        code: input.code,
        description: input.description ?? null,
        isActive: true,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new ConflictError('Candidate source code already exists', 'DUPLICATE_SOURCE_CODE');
    }
    throw err;
  }
}

export async function findPotentialDuplicateCandidates(
  db: PrismaClient | Prisma.TransactionClient,
  params: {
    companyId: string;
    email: string;
    mobileNumber: string;
    fullName?: string;
    excludeCandidateId?: string;
  },
) {
  const normEmail = normalizeCandidateEmail(params.email);
  const normMobile = normalizeCandidateMobile(params.mobileNumber);

  return db.candidate.findMany({
    where: {
      companyId: params.companyId,
      ...(params.excludeCandidateId ? { id: { not: params.excludeCandidateId } } : {}),
      OR: [
        { email: normEmail },
        { mobileNumber: normMobile },
        ...(params.fullName
          ? [{ fullName: { equals: params.fullName.trim(), mode: 'insensitive' as const } }]
          : []),
      ],
    },
    select: {
      id: true,
      candidateCode: true,
      fullName: true,
      email: true,
      mobileNumber: true,
      isArchived: true,
      createdAt: true,
    },
  });
}

function serializeCandidate(c: any, includeSalary: boolean) {
  return {
    ...c,
    totalExperienceYears:
      c.totalExperienceYears !== null && c.totalExperienceYears !== undefined
        ? Number(c.totalExperienceYears)
        : null,
    currentSalary:
      includeSalary && c.currentSalary !== null && c.currentSalary !== undefined
        ? Number(c.currentSalary)
        : null,
    expectedSalary:
      includeSalary && c.expectedSalary !== null && c.expectedSalary !== undefined
        ? Number(c.expectedSalary)
        : null,
  };
}

export async function createCandidate(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateCandidateInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await ensureDefaultCandidateSources(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(prisma, actor, RECRUITMENT_FEATURES.CANDIDATE, 'WRITE');

  const normEmail = normalizeCandidateEmail(input.email);
  const normMobile = normalizeCandidateMobile(input.mobileNumber);

  return prisma.$transaction(async (tx) => {
    let resolvedSourceName = input.sourceName ?? null;
    if (input.sourceId) {
      const src = await tx.candidateSource.findFirst({
        where: { id: input.sourceId, companyId: actor.companyId },
      });
      if (!src) throw new NotFoundError('Candidate source not found', 'CANDIDATE_SOURCE_NOT_FOUND');
      resolvedSourceName = resolvedSourceName ?? src.name;
    }

    const potentialDuplicates = await findPotentialDuplicateCandidates(tx, {
      companyId: actor.companyId,
      email: normEmail,
      mobileNumber: normMobile,
      fullName: input.fullName,
    });

    const candidateCode = await allocateNextCandidateCode(tx, actor.companyId);
    const created = await tx.candidate.create({
      data: {
        companyId: actor.companyId,
        candidateCode,
        fullName: input.fullName,
        email: normEmail,
        mobileNumber: normMobile,
        alternateContactNumber: input.alternateContactNumber
          ? normalizeCandidateMobile(input.alternateContactNumber)
          : null,
        address: input.address ?? null,
        city: input.city ?? null,
        state: input.state ?? null,
        qualification: input.qualification ?? null,
        specialization: input.specialization ?? null,
        totalExperienceYears:
          input.totalExperienceYears !== undefined && input.totalExperienceYears !== null
            ? new Prisma.Decimal(input.totalExperienceYears)
            : null,
        currentCompany: input.currentCompany ?? null,
        currentDesignation: input.currentDesignation ?? null,
        currentSalary:
          input.currentSalary !== undefined && input.currentSalary !== null
            ? new Prisma.Decimal(input.currentSalary)
            : null,
        expectedSalary:
          input.expectedSalary !== undefined && input.expectedSalary !== null
            ? new Prisma.Decimal(input.expectedSalary)
            : null,
        noticePeriodDays: input.noticePeriodDays ?? null,
        ...(input.skills ? { skills: input.skills as Prisma.InputJsonValue } : {}),
        sourceId: input.sourceId ?? null,
        sourceName: resolvedSourceName,
        consentGiven: input.consentGiven,
        consentRecordedAt: input.consentGiven ? new Date() : null,
        retentionUntil: input.retentionUntil ? parseCalendarDate(input.retentionUntil) : null,
        duplicateFlagged: potentialDuplicates.length > 0,
        duplicateReviewNotes:
          input.duplicateReviewNotes ??
          (potentialDuplicates.length > 0
            ? `Potential matches detected: ${potentialDuplicates.map((d) => d.candidateCode).join(', ')}`
            : null),
        createdById: actor.userId,
        updatedById: actor.userId,
      },
      include: { source: { select: { id: true, code: true, name: true } } },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'CANDIDATE_CREATED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: created.id,
      metadata: {
        candidateCode: created.candidateCode,
        duplicateFlagged: created.duplicateFlagged,
        potentialDuplicateCount: potentialDuplicates.length,
      },
      context,
    });

    return {
      candidate: serializeCandidate(created, true),
      potentialDuplicates,
    };
  });
}

export async function listCandidates(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    page: number;
    limit: number;
    search?: string;
    sourceId?: string;
    city?: string;
    isArchived?: boolean;
    duplicateFlagged?: boolean;
  },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(prisma, actor, RECRUITMENT_FEATURES.CANDIDATE, 'READ');

  const canSalary = await canViewRecruitmentSalary(prisma, actor);
  const where: Prisma.CandidateWhereInput = {
    companyId: actor.companyId,
    ...(query.sourceId ? { sourceId: query.sourceId } : {}),
    ...(query.city ? { city: { contains: query.city, mode: 'insensitive' } } : {}),
    ...(query.isArchived !== undefined ? { isArchived: query.isArchived } : { isArchived: false }),
    ...(query.duplicateFlagged !== undefined ? { duplicateFlagged: query.duplicateFlagged } : {}),
    ...(query.search
      ? {
          OR: [
            { candidateCode: { contains: query.search, mode: 'insensitive' } },
            { fullName: { contains: query.search, mode: 'insensitive' } },
            { email: { contains: query.search, mode: 'insensitive' } },
            { mobileNumber: { contains: query.search } },
          ],
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items] = await prisma.$transaction([
    prisma.candidate.count({ where }),
    prisma.candidate.findMany({
      where,
      include: {
        source: { select: { id: true, code: true, name: true } },
        _count: { select: { applications: true, documents: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: items.map((c) => serializeCandidate(c, canSalary)),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getCandidateById(
  prisma: PrismaClient,
  actor: AuthContext,
  candidateId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(prisma, actor, RECRUITMENT_FEATURES.CANDIDATE, 'READ');

  const candidate = await prisma.candidate.findFirst({
    where: { id: candidateId, companyId: actor.companyId },
    include: {
      source: { select: { id: true, code: true, name: true } },
      documents: { where: { isActive: true }, orderBy: { uploadedAt: 'desc' } },
      applications: {
        orderBy: { createdAt: 'desc' },
        include: {
          vacancy: { select: { id: true, vacancyCode: true, jobTitle: true, status: true } },
          branch: { select: { id: true, branchCode: true, name: true } },
          department: { select: { id: true, name: true, code: true } },
        },
      },
      employeeLinks: {
        include: {
          employee: { select: { id: true, employeeCode: true, designation: true } },
        },
      },
    },
  });
  if (!candidate) throw new NotFoundError('Candidate not found', 'CANDIDATE_NOT_FOUND');

  const [canSalary, potentialDuplicates] = await Promise.all([
    canViewRecruitmentSalary(prisma, actor),
    findPotentialDuplicateCandidates(prisma, {
      companyId: actor.companyId,
      email: candidate.email,
      mobileNumber: candidate.mobileNumber,
      fullName: candidate.fullName,
      excludeCandidateId: candidate.id,
    }),
  ]);

  return {
    candidate: serializeCandidate(candidate, canSalary),
    potentialDuplicates,
  };
}

export async function updateCandidate(
  prisma: PrismaClient,
  actor: AuthContext,
  candidateId: string,
  input: UpdateCandidateInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(prisma, actor, RECRUITMENT_FEATURES.CANDIDATE, 'EDIT');

  const existing = await prisma.candidate.findFirst({
    where: { id: candidateId, companyId: actor.companyId },
  });
  if (!existing) throw new NotFoundError('Candidate not found', 'CANDIDATE_NOT_FOUND');

  const nextEmail = input.email ? normalizeCandidateEmail(input.email) : existing.email;
  const nextMobile = input.mobileNumber ? normalizeCandidateMobile(input.mobileNumber) : existing.mobileNumber;

  const updated = await prisma.candidate.update({
    where: { id: existing.id },
    data: {
      ...(input.fullName !== undefined ? { fullName: input.fullName } : {}),
      ...(input.email !== undefined ? { email: nextEmail } : {}),
      ...(input.mobileNumber !== undefined ? { mobileNumber: nextMobile } : {}),
      ...(input.alternateContactNumber !== undefined
        ? {
            alternateContactNumber: input.alternateContactNumber
              ? normalizeCandidateMobile(input.alternateContactNumber)
              : null,
          }
        : {}),
      ...(input.address !== undefined ? { address: input.address } : {}),
      ...(input.city !== undefined ? { city: input.city } : {}),
      ...(input.state !== undefined ? { state: input.state } : {}),
      ...(input.qualification !== undefined ? { qualification: input.qualification } : {}),
      ...(input.specialization !== undefined ? { specialization: input.specialization } : {}),
      ...(input.totalExperienceYears !== undefined
        ? {
            totalExperienceYears:
              input.totalExperienceYears === null
                ? null
                : new Prisma.Decimal(input.totalExperienceYears),
          }
        : {}),
      ...(input.currentCompany !== undefined ? { currentCompany: input.currentCompany } : {}),
      ...(input.currentDesignation !== undefined ? { currentDesignation: input.currentDesignation } : {}),
      ...(input.currentSalary !== undefined
        ? {
            currentSalary:
              input.currentSalary === null ? null : new Prisma.Decimal(input.currentSalary),
          }
        : {}),
      ...(input.expectedSalary !== undefined
        ? {
            expectedSalary:
              input.expectedSalary === null ? null : new Prisma.Decimal(input.expectedSalary),
          }
        : {}),
      ...(input.noticePeriodDays !== undefined ? { noticePeriodDays: input.noticePeriodDays } : {}),
      ...(input.skills !== undefined ? { skills: input.skills as Prisma.InputJsonValue } : {}),
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
      ...(input.sourceName !== undefined ? { sourceName: input.sourceName } : {}),
      ...(input.consentGiven !== undefined
        ? {
            consentGiven: input.consentGiven,
            consentRecordedAt: input.consentGiven ? new Date() : existing.consentRecordedAt,
          }
        : {}),
      ...(input.retentionUntil !== undefined
        ? { retentionUntil: input.retentionUntil ? parseCalendarDate(input.retentionUntil) : null }
        : {}),
      ...(input.isArchived !== undefined ? { isArchived: input.isArchived } : {}),
      ...(input.duplicateFlagged !== undefined ? { duplicateFlagged: input.duplicateFlagged } : {}),
      ...(input.duplicateReviewNotes !== undefined
        ? { duplicateReviewNotes: input.duplicateReviewNotes }
        : {}),
      updatedById: actor.userId,
    },
    include: { source: { select: { id: true, code: true, name: true } } },
  });

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: input.isArchived ? 'CANDIDATE_ARCHIVED' : 'CANDIDATE_UPDATED',
    entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    entityId: updated.id,
    metadata: { candidateCode: updated.candidateCode, changes: Object.keys(input) },
    context,
  });

  const canSalary = await canViewRecruitmentSalary(prisma, actor);
  return serializeCandidate(updated, canSalary);
}

export async function uploadCandidateDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  candidateId: string,
  file: Express.Multer.File,
  input: {
    documentType: CandidateDocumentType;
    documentName?: string;
    isConfidential?: boolean;
    retentionUntil?: string;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(prisma, actor, RECRUITMENT_FEATURES.CANDIDATE_DOCS, 'WRITE');

  const candidate = await prisma.candidate.findFirst({
    where: { id: candidateId, companyId: actor.companyId },
  });
  if (!candidate) throw new NotFoundError('Candidate not found', 'CANDIDATE_NOT_FOUND');

  const validated = validateUploadedFileBuffer(
    file,
    ALLOWED_DOCUMENT_MIME_TYPES,
    'candidate document',
  );

  const stored = await storageService.uploadFile({
    folder: `recruitment/candidates/${actor.companyId}/${candidate.id}`,
    buffer: file.buffer,
    mimeType: validated.mimeType,
    extension: validated.extension,
    originalName: file.originalname,
  });

  try {
    return await prisma.$transaction(async (tx) => {
      const doc = await tx.candidateDocument.create({
        data: {
          companyId: actor.companyId,
          candidateId: candidate.id,
          documentType: input.documentType,
          documentName: input.documentName ?? file.originalname,
          originalFileName: file.originalname,
          mimeType: validated.mimeType,
          fileSize: stored.size,
          storageKey: stored.key,
          storageDriver: stored.driver === 'S3' ? StorageDriver.S3 : StorageDriver.LOCAL,
          isConfidential: input.isConfidential ?? false,
          retentionUntil: input.retentionUntil ? parseCalendarDate(input.retentionUntil) : null,
          uploadedById: actor.userId,
        },
      });

      if (input.documentType === CandidateDocumentType.RESUME) {
        await tx.candidate.update({
          where: { id: candidate.id },
          data: {
            resumeKey: stored.key,
            resumeDriver: doc.storageDriver,
          },
        });
      }

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'CANDIDATE_DOCUMENT_UPLOADED',
        entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
        entityId: candidate.id,
        metadata: {
          documentId: doc.id,
          documentType: doc.documentType,
          originalFileName: doc.originalFileName,
        },
        context,
      });

      return doc;
    });
  } catch (err) {
    await storageService.deleteFile(stored.key, stored.driver).catch(() => undefined);
    throw err;
  }
}

export async function getCandidateDocumentDownload(
  prisma: PrismaClient,
  actor: AuthContext,
  candidateId: string,
  documentId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(prisma, actor, RECRUITMENT_FEATURES.CANDIDATE_DOCS, 'READ');

  const doc = await prisma.candidateDocument.findFirst({
    where: {
      id: documentId,
      candidateId,
      companyId: actor.companyId,
      isActive: true,
    },
  });
  if (!doc) throw new NotFoundError('Candidate document not found', 'CANDIDATE_DOCUMENT_NOT_FOUND');

  if (isProductionStorageMode() || doc.storageDriver === StorageDriver.S3) {
    const signedUrl = await storageService.getSignedUrl(
      doc.storageKey,
      {
        downloadFilename: doc.originalFileName,
        contentType: doc.mimeType,
        expiresInSeconds: 300,
      },
      doc.storageDriver,
    );
    return { mode: 'SIGNED_URL' as const, signedUrl, document: doc };
  }

  const file = await storageService.getFile(doc.storageKey, doc.storageDriver);
  return { mode: 'BUFFER' as const, buffer: file.buffer, document: doc };
}
