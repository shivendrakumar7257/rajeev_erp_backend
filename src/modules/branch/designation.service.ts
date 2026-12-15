import { Prisma, PrismaClient } from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../services/audit.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import {
  assertActorHasModulePermissionInAnyDepartment,
  hasFullCompanyAuthority,
} from '../../services/permission.service';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import {
  CreateDesignationInput,
  ListDesignationsQuery,
  UpdateDesignationInput,
} from './branch.validation';

const designationInclude = {
  department: {
    select: { id: true, name: true, code: true },
  },
  _count: {
    select: { employees: true },
  },
} satisfies Prisma.DesignationInclude;

type DesignationWithRelations = Prisma.DesignationGetPayload<{
  include: typeof designationInclude;
}>;

export function toDesignationSummary(record: DesignationWithRelations) {
  return {
    id: record.id,
    companyId: record.companyId,
    name: record.name,
    code: record.code,
    description: record.description,
    department: record.department,
    isActive: record.isActive,
    employeeCount: record._count.employees,
    createdById: record.createdById,
    updatedById: record.updatedById,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export async function createDesignation(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateDesignationInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.DESIGNATION_MANAGEMENT,
      'WRITE',
    );
  }

  if (input.departmentId) {
    const dept = await prisma.department.findFirst({
      where: { id: input.departmentId, companyId: actor.companyId },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
    if (!dept.isActive) {
      throw new ValidationError('Cannot link designation to an inactive department', 'INACTIVE_DEPARTMENT');
    }
  }

  const conflict = await prisma.designation.findFirst({
    where: {
      companyId: actor.companyId,
      OR: [
        { name: { equals: input.name, mode: 'insensitive' } },
        ...(input.code ? [{ code: { equals: input.code, mode: 'insensitive' as const } }] : []),
      ],
    },
    select: { id: true },
  });

  if (conflict) {
    throw new ConflictError('Designation with this name or code already exists', 'DUPLICATE_DESIGNATION');
  }

  const created = await prisma.$transaction(async (tx) => {
    const designation = await tx.designation.create({
      data: {
        companyId: actor.companyId,
        name: input.name,
        code: input.code ?? null,
        description: input.description ?? null,
        departmentId: input.departmentId ?? null,
        isActive: true,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
      include: designationInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'DESIGNATION_CREATED',
      entityType: 'DESIGNATION',
      entityId: designation.id,
      metadata: {
        name: designation.name,
        code: designation.code,
        departmentId: designation.departmentId,
      },
      context,
    });

    return designation;
  });

  return toDesignationSummary(created);
}

export async function listDesignations(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListDesignationsQuery,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.DESIGNATION_MANAGEMENT,
      'READ',
    );
  }

  const where: Prisma.DesignationWhereInput = {
    companyId: actor.companyId,
    ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(query.search
      ? {
          OR: [
            { name: { contains: query.search, mode: 'insensitive' } },
            { code: { contains: query.search, mode: 'insensitive' } },
            { description: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items] = await Promise.all([
    prisma.designation.count({ where }),
    prisma.designation.findMany({
      where,
      include: designationInclude,
      orderBy: { name: 'asc' },
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: items.map(toDesignationSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getDesignationById(
  prisma: PrismaClient,
  actor: AuthContext,
  designationId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.DESIGNATION_MANAGEMENT,
      'READ',
    );
  }

  const designation = await prisma.designation.findFirst({
    where: { id: designationId, companyId: actor.companyId },
    include: designationInclude,
  });

  if (!designation) {
    throw new NotFoundError('Designation not found', 'DESIGNATION_NOT_FOUND');
  }

  return toDesignationSummary(designation);
}

export async function updateDesignation(
  prisma: PrismaClient,
  actor: AuthContext,
  designationId: string,
  input: UpdateDesignationInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.DESIGNATION_MANAGEMENT,
      'EDIT',
    );
  }

  const existing = await prisma.designation.findFirst({
    where: { id: designationId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Designation not found', 'DESIGNATION_NOT_FOUND');
  }

  if (input.departmentId) {
    const dept = await prisma.department.findFirst({
      where: { id: input.departmentId, companyId: actor.companyId },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
    if (!dept.isActive) {
      throw new ValidationError('Cannot link designation to an inactive department', 'INACTIVE_DEPARTMENT');
    }
  }

  if (input.name !== undefined || input.code !== undefined) {
    const conflict = await prisma.designation.findFirst({
      where: {
        companyId: actor.companyId,
        id: { not: existing.id },
        OR: [
          ...(input.name ? [{ name: { equals: input.name, mode: 'insensitive' as const } }] : []),
          ...(input.code ? [{ code: { equals: input.code, mode: 'insensitive' as const } }] : []),
        ],
      },
      select: { id: true },
    });
    if (conflict) {
      throw new ConflictError(
        'Another designation with this name or code already exists',
        'DUPLICATE_DESIGNATION',
      );
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const designation = await tx.designation.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedById: actor.userId,
      },
      include: designationInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'DESIGNATION_UPDATED',
      entityType: 'DESIGNATION',
      entityId: designation.id,
      metadata: {
        previous: {
          name: existing.name,
          code: existing.code,
          departmentId: existing.departmentId,
          isActive: existing.isActive,
        },
        current: {
          name: designation.name,
          code: designation.code,
          departmentId: designation.departmentId,
          isActive: designation.isActive,
        },
      },
      context,
    });

    return designation;
  });

  return toDesignationSummary(updated);
}

export async function setDesignationStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  designationId: string,
  isActive: boolean,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.DESIGNATION_MANAGEMENT,
      'EDIT',
    );
  }

  const existing = await prisma.designation.findFirst({
    where: { id: designationId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Designation not found', 'DESIGNATION_NOT_FOUND');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const designation = await tx.designation.update({
      where: { id: existing.id },
      data: { isActive, updatedById: actor.userId },
      include: designationInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: isActive ? 'DESIGNATION_ACTIVATED' : 'DESIGNATION_DEACTIVATED',
      entityType: 'DESIGNATION',
      entityId: designation.id,
      metadata: {
        name: designation.name,
        previousIsActive: existing.isActive,
        isActive,
      },
      context,
    });

    return designation;
  });

  return toDesignationSummary(updated);
}
