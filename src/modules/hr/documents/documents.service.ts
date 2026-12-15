import { Prisma, PrismaClient, StorageDriver } from '@prisma/client';
import { AuthContext } from '../../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../../services/audit.service';
import {
  assertActorHasModulePermissionInAnyDepartment,
  hasFullCompanyAuthority,
  hasPrismaModel,
  resolveActorBranchOrDepartmentScope,
} from '../../../services/permission.service';
import { storageService } from '../../../services/storage.service';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../utils/errors';
import {
  ALLOWED_DOCUMENT_MIME_TYPES,
  validateUploadedFileBuffer,
} from '../../../utils/upload';
import { ensureHrBootstrap } from '../hr.bootstrap';
import { HR_MODULE_CODES } from '../hr.constants';
import { getEmployeeDepartmentIds, requireEmployeeForActor } from '../hr.utils';
import {
  CreateDocumentCategoryInput,
  ListEmployeeDocumentsQuery,
  UpdateDocumentCategoryInput,
  UpdateEmployeeDocumentInput,
  UploadEmployeeDocumentInput,
} from './documents.validation';

const documentInclude = {
  category: {
    select: {
      id: true,
      code: true,
      name: true,
      isActive: true,
    },
  },
  employee: {
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          isActive: true,
        },
      },
      department: {
        select: {
          id: true,
          name: true,
          code: true,
        },
      },
      employeeDepartments: {
        select: {
          departmentId: true,
        },
      },
    },
  },
  uploadedBy: {
    select: {
      id: true,
      name: true,
      email: true,
    },
  },
  updatedBy: {
    select: {
      id: true,
      name: true,
      email: true,
    },
  },
} satisfies Prisma.EmployeeDocumentInclude;

type DocumentWithRelations = Prisma.EmployeeDocumentGetPayload<{
  include: typeof documentInclude;
}>;

export function toEmployeeDocumentSummary(record: DocumentWithRelations) {
  return {
    id: record.id,
    companyId: record.companyId,
    employeeId: record.employeeId,
    employeeCode: record.employee.employeeCode,
    employeeName: record.employee.user.name,
    department: record.employee.department,
    category: record.category,
    documentName: record.documentName,
    description: record.description,
    storageKey: record.storageKey,
    storageDriver: record.storageDriver,
    fileUrl: `/api/hr/documents/${record.id}/download`,
    originalFileName: record.originalFileName,
    fileType: record.fileType,
    fileExtension: record.fileExtension,
    fileSize: record.fileSize,
    uploadedBy: record.uploadedBy,
    updatedBy: record.updatedBy,
    uploadDate: record.uploadDate,
    updatedAt: record.updatedAt,
  };
}

async function resolveTargetCategory(
  prisma: PrismaClient,
  companyId: string,
  ref: { categoryId?: string; categoryCode?: string },
) {
  const category = ref.categoryId
    ? await prisma.documentCategory.findFirst({
        where: { id: ref.categoryId, companyId },
      })
    : await prisma.documentCategory.findFirst({
        where: {
          companyId,
          code: { equals: ref.categoryCode!, mode: 'insensitive' },
        },
      });

  if (!category) {
    throw new NotFoundError('Document category not found', 'DOCUMENT_CATEGORY_NOT_FOUND');
  }

  if (!category.isActive) {
    throw new ValidationError('Document category is inactive', 'INACTIVE_DOCUMENT_CATEGORY');
  }

  return category;
}

export async function listDocumentCategories(
  prisma: PrismaClient,
  actor: AuthContext,
  isActive?: boolean,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (isActive === false && !hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.DOCUMENTS,
      'READ',
    );
  }

  const items = await prisma.documentCategory.findMany({
    where: {
      companyId: actor.companyId,
      ...(isActive !== undefined ? { isActive } : { isActive: true }),
    },
    orderBy: [{ isSystem: 'desc' }, { name: 'asc' }],
  });

  return { items };
}

export async function createDocumentCategory(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateDocumentCategoryInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.DOCUMENTS,
      'WRITE',
    );
  }

  const conflict = await prisma.documentCategory.findFirst({
    where: {
      companyId: actor.companyId,
      OR: [
        { code: { equals: input.code, mode: 'insensitive' } },
        { name: { equals: input.name, mode: 'insensitive' } },
      ],
    },
  });

  if (conflict) {
    throw new ConflictError(
      'A document category with this name or code already exists',
      'DUPLICATE_DOCUMENT_CATEGORY',
    );
  }

  const category = await prisma.$transaction(async (tx) => {
    const created = await tx.documentCategory.create({
      data: {
        companyId: actor.companyId,
        name: input.name,
        code: input.code,
        description: input.description ?? null,
        isSystem: false,
        isActive: true,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'DOCUMENT_CATEGORY_CREATED',
      entityType: 'DOCUMENT_CATEGORY',
      entityId: created.id,
      metadata: {
        name: created.name,
        code: created.code,
      },
      context,
    });

    return created;
  });

  return category;
}

export async function updateDocumentCategory(
  prisma: PrismaClient,
  actor: AuthContext,
  categoryId: string,
  input: UpdateDocumentCategoryInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.DOCUMENTS,
      'EDIT',
    );
  }

  const existing = await prisma.documentCategory.findFirst({
    where: { id: categoryId, companyId: actor.companyId },
  });

  if (!existing) {
    throw new NotFoundError('Document category not found', 'DOCUMENT_CATEGORY_NOT_FOUND');
  }

  if (input.name !== undefined || input.code !== undefined) {
    const conflict = await prisma.documentCategory.findFirst({
      where: {
        companyId: actor.companyId,
        id: { not: existing.id },
        OR: [
          ...(input.code ? [{ code: { equals: input.code, mode: 'insensitive' as const } }] : []),
          ...(input.name ? [{ name: { equals: input.name, mode: 'insensitive' as const } }] : []),
        ],
      },
    });
    if (conflict) {
      throw new ConflictError(
        'Another document category with this name or code already exists',
        'DUPLICATE_DOCUMENT_CATEGORY',
      );
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const category = await tx.documentCategory.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'DOCUMENT_CATEGORY_UPDATED',
      entityType: 'DOCUMENT_CATEGORY',
      entityId: category.id,
      metadata: {
        changes: Object.keys(input),
        previous: { name: existing.name, code: existing.code, isActive: existing.isActive },
        current: { name: category.name, code: category.code, isActive: category.isActive },
      },
      context,
    });

    return category;
  });

  return updated;
}

export async function deleteDocumentCategory(
  prisma: PrismaClient,
  actor: AuthContext,
  categoryId: string,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.DOCUMENTS,
      'DELETE',
    );
  }

  const existing = await prisma.documentCategory.findFirst({
    where: { id: categoryId, companyId: actor.companyId },
  });

  if (!existing) {
    throw new NotFoundError('Document category not found', 'DOCUMENT_CATEGORY_NOT_FOUND');
  }

  if (existing.isSystem) {
    throw new ValidationError(
      'Default system document categories cannot be deleted; deactivate it instead',
      'SYSTEM_DOCUMENT_CATEGORY',
    );
  }

  const usageCount = await prisma.employeeDocument.count({
    where: { categoryId: existing.id },
  });

  if (usageCount > 0) {
    throw new ConflictError(
      'Cannot delete document category with existing employee documents',
      'DOCUMENT_CATEGORY_IN_USE',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.documentCategory.delete({ where: { id: existing.id } });
    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'DOCUMENT_CATEGORY_DELETED',
      entityType: 'DOCUMENT_CATEGORY',
      entityId: existing.id,
      metadata: { name: existing.name, code: existing.code },
      context,
    });
  });

  return { deleted: true, categoryId: existing.id };
}

export async function uploadEmployeeDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  file: Express.Multer.File | undefined,
  input: UploadEmployeeDocumentInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!file) {
    throw new ValidationError('Document file is required', 'FILE_REQUIRED');
  }

  const targetEmployee = input.employeeId
    ? await prisma.employee.findFirst({
        where: { id: input.employeeId, companyId: actor.companyId },
        include: {
          user: true,
          department: true,
          employeeDepartments: true,
        },
      })
    : await requireEmployeeForActor(prisma, actor);

  if (!targetEmployee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  const isSelf = targetEmployee.userId === actor.userId;
  if (!isSelf && !hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.DOCUMENTS,
      'WRITE',
      getEmployeeDepartmentIds(targetEmployee),
    );
  }

  const category = await resolveTargetCategory(prisma, actor.companyId, {
    categoryId: input.categoryId,
    categoryCode: input.categoryCode,
  });

  const validated = validateUploadedFileBuffer(file, ALLOWED_DOCUMENT_MIME_TYPES, 'document');

  const stored = await storageService.uploadFile({
    folder: `documents/${actor.companyId}/${targetEmployee.id}`,
    buffer: file.buffer,
    mimeType: validated.mimeType,
    extension: validated.extension,
    originalName: file.originalname,
  });

  try {
    const created = await prisma.$transaction(async (tx) => {
      const doc = await tx.employeeDocument.create({
        data: {
          companyId: actor.companyId,
          employeeId: targetEmployee.id,
          categoryId: category.id,
          documentName: input.documentName,
          description: input.description ?? null,
          storageKey: stored.key,
          storageDriver: stored.driver,
          originalFileName: file.originalname || `${input.documentName}${validated.extension}`,
          fileType: stored.mimeType,
          fileExtension: stored.extension,
          fileSize: stored.size,
          uploadedById: actor.userId,
          updatedById: actor.userId,
        },
        include: documentInclude,
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'EMPLOYEE_DOCUMENT_UPLOADED',
        entityType: 'EMPLOYEE_DOCUMENT',
        entityId: doc.id,
        metadata: {
          employeeId: targetEmployee.id,
          employeeCode: targetEmployee.employeeCode,
          categoryId: category.id,
          categoryCode: category.code,
          documentName: doc.documentName,
          fileType: doc.fileType,
          fileSize: doc.fileSize,
          storageDriver: doc.storageDriver,
          storageKey: doc.storageKey,
        },
        context,
      });

      return doc;
    });

    return toEmployeeDocumentSummary(created);
  } catch (err) {
    try {
      await storageService.deleteFile(stored.key, stored.driver);
    } catch {
      // Ignore rollback cleanup failure
    }
    throw err;
  }
}

export async function listEmployeeDocuments(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListEmployeeDocumentsQuery,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  let selfEmployeeId: string | null = null;
  if (!hasFullCompanyAuthority(actor)) {
    const ownEmp = await prisma.employee.findFirst({
      where: { userId: actor.userId, companyId: actor.companyId },
      select: { id: true },
    });
    selfEmployeeId = ownEmp?.id ?? null;
  }

  let authorizedDeptIds: string[] | null = null;
  let authorizedBranchIds: string[] | null = null;
  const requestingOwnOnly = Boolean(query.employeeId && selfEmployeeId && query.employeeId === selfEmployeeId);

  if (query.departmentId) {
    const dept = await prisma.department.findFirst({
      where: { id: query.departmentId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
  }

  if (!hasFullCompanyAuthority(actor) && !requestingOwnOnly) {
    const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
      moduleCode: HR_MODULE_CODES.DOCUMENTS,
      action: 'READ',
      requestedBranchId: query.branchId,
      requestedDepartmentId: query.departmentId,
    });
    authorizedDeptIds = scope.departmentIds;
    authorizedBranchIds = scope.branchIds;
  } else {
    authorizedDeptIds = query.departmentId ? [query.departmentId] : null;
    authorizedBranchIds = query.branchId ? [query.branchId] : null;
  }

  if (query.employeeId) {
    const targetEmp = await prisma.employee.findFirst({
      where: { id: query.employeeId, companyId: actor.companyId },
      include: {
        employeeDepartments: { select: { departmentId: true } },
        ...(hasPrismaModel(prisma, 'employeeBranchAssignment')
          ? { branchAssignments: { where: { status: 'ACTIVE' as const }, select: { branchId: true } } }
          : {}),
      },
    });
    if (!targetEmp) {
      throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
    }
    if (!hasFullCompanyAuthority(actor) && targetEmp.userId !== actor.userId) {
      const empDepts = getEmployeeDepartmentIds(targetEmp);
      const empBranches: string[] = ((targetEmp as any).branchAssignments ?? []).map(
        (b: any) => b.branchId,
      );
      if (authorizedBranchIds !== null) {
        if (!empBranches.some((b) => authorizedBranchIds!.includes(b))) {
          throw new ForbiddenError(
            'Missing READ permission for HR_DOCUMENTS in this employee branch',
            'INSUFFICIENT_PERMISSION',
          );
        }
      } else if (authorizedDeptIds && !empDepts.some((id) => authorizedDeptIds!.includes(id))) {
        throw new ForbiddenError(
          'Missing READ permission for HR_DOCUMENTS in this employee department',
          'INSUFFICIENT_PERMISSION',
        );
      }
    }
  }

  const deptScopeFilter: Prisma.EmployeeDocumentWhereInput =
    authorizedDeptIds !== null && !requestingOwnOnly
      ? {
          employee: {
            OR: [
              { departmentId: { in: authorizedDeptIds } },
              { employeeDepartments: { some: { departmentId: { in: authorizedDeptIds } } } },
            ],
          },
        }
      : {};

  const branchScopeFilter: Prisma.EmployeeDocumentWhereInput =
    authorizedBranchIds !== null && !requestingOwnOnly
      ? {
          employee: {
            branchAssignments: {
              some: { branchId: { in: authorizedBranchIds }, status: 'ACTIVE' },
            },
          },
        }
      : {};

  const where: Prisma.EmployeeDocumentWhereInput = {
    companyId: actor.companyId,
    ...(query.employeeId ? { employeeId: query.employeeId } : {}),
    ...(query.categoryId ? { categoryId: query.categoryId } : {}),
    ...(query.categoryCode
      ? { category: { code: { equals: query.categoryCode, mode: 'insensitive' } } }
      : {}),
    ...deptScopeFilter,
    ...branchScopeFilter,
    ...(query.search
      ? {
          OR: [
            { documentName: { contains: query.search, mode: 'insensitive' } },
            { originalFileName: { contains: query.search, mode: 'insensitive' } },
            { category: { name: { contains: query.search, mode: 'insensitive' } } },
            { employee: { employeeCode: { contains: query.search, mode: 'insensitive' } } },
            { employee: { user: { name: { contains: query.search, mode: 'insensitive' } } } },
          ],
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, records] = await Promise.all([
    prisma.employeeDocument.count({ where }),
    prisma.employeeDocument.findMany({
      where,
      include: documentInclude,
      orderBy: { uploadDate: 'desc' },
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: records.map(toEmployeeDocumentSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getMyEmployeeDocuments(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListEmployeeDocumentsQuery,
) {
  const employee = await requireEmployeeForActor(prisma, actor);
  return listEmployeeDocuments(prisma, actor, {
    ...query,
    employeeId: employee.id,
  });
}

async function loadAuthorizedDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  documentId: string,
  action: 'READ' | 'EDIT' | 'DELETE',
): Promise<DocumentWithRelations> {
  const doc = await prisma.employeeDocument.findFirst({
    where: { id: documentId, companyId: actor.companyId },
    include: {
      ...documentInclude,
      employee: {
        include: {
          ...documentInclude.employee.include,
          ...(hasPrismaModel(prisma, 'employeeBranchAssignment')
            ? { branchAssignments: { where: { status: 'ACTIVE' as const }, select: { branchId: true } } }
            : {}),
        },
      },
    },
  });

  if (!doc) {
    throw new NotFoundError('Employee document not found', 'DOCUMENT_NOT_FOUND');
  }

  if (hasFullCompanyAuthority(actor)) {
    return doc;
  }

  const isOwnDoc = doc.employee.userId === actor.userId;
  if (action === 'READ' && isOwnDoc) {
    return doc;
  }

  if ((action === 'EDIT' || action === 'DELETE') && isOwnDoc && doc.uploadedById === actor.userId) {
    return doc;
  }

  const empBranches: string[] = ((doc.employee as any).branchAssignments ?? []).map(
    (b: any) => b.branchId,
  );
  await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: HR_MODULE_CODES.DOCUMENTS,
    action,
    candidateBranchIds: empBranches.length > 0 ? empBranches : undefined,
    candidateDepartmentIds: getEmployeeDepartmentIds(doc.employee),
  });

  return doc;
}

export async function getEmployeeDocumentById(
  prisma: PrismaClient,
  actor: AuthContext,
  documentId: string,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const doc = await loadAuthorizedDocument(prisma, actor, documentId, 'READ');
  return toEmployeeDocumentSummary(doc);
}

export async function downloadEmployeeDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  documentId: string,
  options: { delivery: 'stream' | 'url'; expiresInSeconds?: number },
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const doc = await loadAuthorizedDocument(prisma, actor, documentId, 'READ');

  if (options.delivery === 'url') {
    const signed = await storageService.getSignedUrl(
      doc.storageKey,
      {
        expiresInSeconds: options.expiresInSeconds,
        downloadFilename: doc.originalFileName,
        contentType: doc.fileType,
        disposition: 'attachment',
        localFallbackUrl: `/api/hr/documents/${doc.id}/download`,
      },
      doc.storageDriver,
    );

    await recordAuditLog(prisma, {
      actorId: actor.userId,
      action: 'EMPLOYEE_DOCUMENT_DOWNLOADED',
      entityType: 'EMPLOYEE_DOCUMENT',
      entityId: doc.id,
      metadata: {
        employeeId: doc.employeeId,
        employeeCode: doc.employee.employeeCode,
        documentName: doc.documentName,
        delivery: 'url',
        driver: signed.driver,
        expiresInSeconds: signed.expiresInSeconds,
      },
      context,
    });

    return {
      mode: 'url' as const,
      documentId: doc.id,
      documentName: doc.documentName,
      fileName: doc.originalFileName,
      mimeType: doc.fileType,
      fileSize: doc.fileSize,
      downloadUrl: signed.url,
      expiresInSeconds: signed.expiresInSeconds,
      storageDriver: signed.driver,
    };
  }

  const stored = await storageService.getFile(doc.storageKey, doc.storageDriver);

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'EMPLOYEE_DOCUMENT_DOWNLOADED',
    entityType: 'EMPLOYEE_DOCUMENT',
    entityId: doc.id,
    metadata: {
      employeeId: doc.employeeId,
      employeeCode: doc.employee.employeeCode,
      documentName: doc.documentName,
      delivery: 'stream',
      driver: doc.storageDriver,
    },
    context,
  });

  return {
    mode: 'stream' as const,
    buffer: stored.buffer,
    contentType: doc.fileType,
    filename: doc.originalFileName,
  };
}

export async function updateEmployeeDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  documentId: string,
  input: UpdateEmployeeDocumentInput,
  file?: Express.Multer.File,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const existing = await loadAuthorizedDocument(prisma, actor, documentId, 'EDIT');

  if (!file && !Object.values(input).some((v) => v !== undefined)) {
    throw new ValidationError(
      'At least one metadata field or replacement file must be provided',
      'VALIDATION_ERROR',
    );
  }

  let nextCategoryId: string | undefined;
  if (input.categoryId || input.categoryCode) {
    const category = await resolveTargetCategory(prisma, actor.companyId, {
      categoryId: input.categoryId,
      categoryCode: input.categoryCode,
    });
    nextCategoryId = category.id;
  }

  let replacedMeta:
    | {
        driver: StorageDriver;
        key: string;
        size: number;
        mimeType: string;
        extension: string;
        originalFileName: string;
      }
    | undefined;

  if (file) {
    const validated = validateUploadedFileBuffer(file, ALLOWED_DOCUMENT_MIME_TYPES, 'document');
    const uploaded = await storageService.uploadFile({
      folder: `documents/${actor.companyId}/${existing.employeeId}`,
      buffer: file.buffer,
      mimeType: validated.mimeType,
      extension: validated.extension,
      originalName: file.originalname,
    });
    replacedMeta = {
      driver: uploaded.driver,
      key: uploaded.key,
      size: uploaded.size,
      mimeType: uploaded.mimeType,
      extension: uploaded.extension,
      originalFileName:
        file.originalname || `${input.documentName ?? existing.documentName}${validated.extension}`,
    };
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const doc = await tx.employeeDocument.update({
        where: { id: existing.id },
        data: {
          ...(nextCategoryId ? { categoryId: nextCategoryId } : {}),
          ...(input.documentName !== undefined ? { documentName: input.documentName } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(replacedMeta
            ? {
                storageKey: replacedMeta.key,
                storageDriver: replacedMeta.driver,
                originalFileName: replacedMeta.originalFileName,
                fileType: replacedMeta.mimeType,
                fileExtension: replacedMeta.extension,
                fileSize: replacedMeta.size,
                uploadDate: new Date(),
              }
            : {}),
          updatedById: actor.userId,
        },
        include: documentInclude,
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: replacedMeta ? 'EMPLOYEE_DOCUMENT_REPLACED' : 'EMPLOYEE_DOCUMENT_UPDATED',
        entityType: 'EMPLOYEE_DOCUMENT',
        entityId: doc.id,
        metadata: {
          employeeId: doc.employeeId,
          employeeCode: doc.employee.employeeCode,
          previous: {
            documentName: existing.documentName,
            categoryId: existing.categoryId,
            storageKey: existing.storageKey,
            fileSize: existing.fileSize,
          },
          current: {
            documentName: doc.documentName,
            categoryId: doc.categoryId,
            storageKey: doc.storageKey,
            fileSize: doc.fileSize,
          },
          fileReplaced: Boolean(replacedMeta),
        },
        context,
      });

      return doc;
    });

    if (replacedMeta && existing.storageKey !== replacedMeta.key) {
      try {
        await storageService.deleteFile(existing.storageKey, existing.storageDriver);
      } catch {
        // Ignore old file cleanup failure
      }
    }

    return toEmployeeDocumentSummary(updated);
  } catch (err) {
    if (replacedMeta) {
      try {
        await storageService.deleteFile(replacedMeta.key, replacedMeta.driver);
      } catch {
        // Ignore rollback cleanup failure
      }
    }
    throw err;
  }
}

export async function deleteEmployeeDocument(
  prisma: PrismaClient,
  actor: AuthContext,
  documentId: string,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const existing = await loadAuthorizedDocument(prisma, actor, documentId, 'DELETE');

  await prisma.$transaction(async (tx) => {
    await tx.employeeDocument.delete({
      where: { id: existing.id },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_DOCUMENT_DELETED',
      entityType: 'EMPLOYEE_DOCUMENT',
      entityId: existing.id,
      metadata: {
        employeeId: existing.employeeId,
        employeeCode: existing.employee.employeeCode,
        categoryId: existing.categoryId,
        categoryCode: existing.category.code,
        documentName: existing.documentName,
        storageKey: existing.storageKey,
        storageDriver: existing.storageDriver,
      },
      context,
    });
  });

  try {
    await storageService.deleteFile(existing.storageKey, existing.storageDriver);
  } catch {
    // Best-effort storage cleanup after DB commit
  }

  return {
    deleted: true,
    documentId: existing.id,
  };
}
