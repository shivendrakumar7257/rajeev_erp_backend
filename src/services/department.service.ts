import { Department, Prisma, PrismaClient } from '@prisma/client';
import { AuthContext } from '../middleware/auth.middleware';
import { ConflictError, ForbiddenError, NotFoundError } from '../utils/errors';
import { CreateDepartmentInput, UpdateDepartmentInput } from '../utils/validation';
import { recordAuditLog, RequestContext } from './audit.service';
import {
  assertActorHasModulePermissionInAnyDepartment,
  assertDepartmentModulePermission,
  hasFullCompanyAuthority,
} from './permission.service';

export interface DepartmentSummary {
  id: string;
  companyId: string;
  name: string;
  code: string | null;
  description: string | null;
  headEmployeeId?: string | null;
  isActive: boolean;
  employeeCount: number;
  createdById: string | null;
  updatedById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListDepartmentsParams {
  page: number;
  limit: number;
  search?: string;
  isActive?: boolean;
}

type DepartmentWithCount = Department & {
  _count?: { employees?: number; employeeDepartments?: number };
};

export function toDepartmentSummary(department: DepartmentWithCount): DepartmentSummary {
  const rec = department as DepartmentWithCount & { headEmployeeId?: string | null };
  return {
    id: department.id,
    companyId: department.companyId,
    name: department.name,
    code: department.code,
    description: department.description,
    ...(rec.headEmployeeId !== undefined ? { headEmployeeId: rec.headEmployeeId } : {}),
    isActive: department.isActive,
    employeeCount:
      department._count?.employeeDepartments ?? department._count?.employees ?? 0,
    createdById: department.createdById,
    updatedById: department.updatedById,
    createdAt: department.createdAt,
    updatedAt: department.updatedAt,
  };
}

function assertDepartmentCreator(actor: AuthContext): void {
  if (!hasFullCompanyAuthority(actor)) {
    throw new ForbiddenError(
      'Only Super Admin or unrestricted Admin can create departments',
      'INSUFFICIENT_ROLE',
    );
  }
}

async function ensureDepartmentUnique(
  tx: Prisma.TransactionClient,
  companyId: string,
  name?: string,
  code?: string | null,
  excludeDepartmentId?: string,
): Promise<void> {
  if (name !== undefined) {
    const conflictByName = await tx.department.findFirst({
      where: {
        companyId,
        name: { equals: name, mode: 'insensitive' },
        ...(excludeDepartmentId ? { id: { not: excludeDepartmentId } } : {}),
      },
      select: { id: true },
    });
    if (conflictByName) {
      throw new ConflictError(
        `Department "${name}" already exists`,
        'DUPLICATE_DEPARTMENT',
      );
    }
  }

  if (code) {
    const conflictByCode = await tx.department.findFirst({
      where: {
        companyId,
        code: { equals: code, mode: 'insensitive' },
        ...(excludeDepartmentId ? { id: { not: excludeDepartmentId } } : {}),
      },
      select: { id: true },
    });
    if (conflictByCode) {
      throw new ConflictError(
        `Department code "${code}" is already in use`,
        'DUPLICATE_DEPARTMENT',
      );
    }
  }
}

export async function createDepartment(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateDepartmentInput,
  context?: RequestContext,
): Promise<DepartmentSummary> {
  assertDepartmentCreator(actor);

  try {
    const created = await prisma.$transaction(async (tx) => {
      await ensureDepartmentUnique(tx, actor.companyId, input.name, input.code);

      if (input.headEmployeeId) {
        const headEmp = await tx.employee.findFirst({
          where: { id: input.headEmployeeId, companyId: actor.companyId },
          include: { user: { select: { isActive: true } } },
        });
        if (!headEmp || !headEmp.user.isActive) {
          throw new NotFoundError('Active department head employee not found', 'EMPLOYEE_NOT_FOUND');
        }
      }

      const department = await tx.department.create({
        data: {
          companyId: actor.companyId,
          name: input.name,
          code: input.code ?? null,
          description: input.description ?? null,
          ...(input.headEmployeeId !== undefined ? { headEmployeeId: input.headEmployeeId } : {}),
          isActive: true,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
        include: {
          _count: { select: { employeeDepartments: true } },
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'DEPARTMENT_CREATED',
        entityType: 'DEPARTMENT',
        entityId: department.id,
        metadata: {
          name: department.name,
          code: department.code,
          description: department.description,
          companyId: department.companyId,
        },
        context,
      });

      return department;
    });

    return toDepartmentSummary(created);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('Department with this name or code already exists', 'DUPLICATE_DEPARTMENT');
    }
    throw error;
  }
}

export async function listDepartments(
  prisma: PrismaClient,
  actor: AuthContext,
  params: ListDepartmentsParams,
): Promise<{
  items: DepartmentSummary[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const authorizedDeptIds = await assertActorHasModulePermissionInAnyDepartment(
    prisma,
    actor,
    'DEPARTMENTS',
    'READ',
  );

  const where: Prisma.DepartmentWhereInput = {
    companyId: actor.companyId,
    ...(authorizedDeptIds !== null ? { id: { in: authorizedDeptIds } } : {}),
    ...(params.isActive !== undefined ? { isActive: params.isActive } : {}),
    ...(params.search
      ? {
          OR: [
            { name: { contains: params.search, mode: 'insensitive' } },
            { code: { contains: params.search, mode: 'insensitive' } },
            { description: { contains: params.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const skip = (params.page - 1) * params.limit;
  const [total, departments] = await Promise.all([
    prisma.department.count({ where }),
    prisma.department.findMany({
      where,
      include: {
        _count: { select: { employeeDepartments: true } },
      },
      orderBy: { name: 'asc' },
      skip,
      take: params.limit,
    }),
  ]);

  return {
    items: departments.map(toDepartmentSummary),
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.limit)),
    },
  };
}

export async function getDepartmentById(
  prisma: PrismaClient,
  actor: AuthContext,
  departmentId: string,
): Promise<DepartmentSummary> {
  const department = await prisma.department.findFirst({
    where: {
      id: departmentId,
      companyId: actor.companyId,
    },
    include: {
      _count: { select: { employeeDepartments: true } },
    },
  });

  if (!department) {
    throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
  }

  await assertDepartmentModulePermission(prisma, actor, {
    departmentId: department.id,
    moduleCode: 'DEPARTMENTS',
    action: 'READ',
  });

  return toDepartmentSummary(department);
}

export async function updateDepartment(
  prisma: PrismaClient,
  actor: AuthContext,
  departmentId: string,
  input: UpdateDepartmentInput,
  context?: RequestContext,
): Promise<DepartmentSummary> {
  const existing = await prisma.department.findFirst({
    where: {
      id: departmentId,
      companyId: actor.companyId,
    },
  });

  if (!existing) {
    throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
  }

  await assertDepartmentModulePermission(prisma, actor, {
    departmentId: existing.id,
    moduleCode: 'DEPARTMENTS',
    action: 'EDIT',
  });

  try {
    const updated = await prisma.$transaction(async (tx) => {
      await ensureDepartmentUnique(tx, actor.companyId, input.name, input.code, existing.id);

      if (input.headEmployeeId) {
        const headEmp = await tx.employee.findFirst({
          where: { id: input.headEmployeeId, companyId: actor.companyId },
          include: { user: { select: { isActive: true } } },
        });
        if (!headEmp || !headEmp.user.isActive) {
          throw new NotFoundError('Active department head employee not found', 'EMPLOYEE_NOT_FOUND');
        }
      }

      const department = await tx.department.update({
        where: { id: existing.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.headEmployeeId !== undefined ? { headEmployeeId: input.headEmployeeId } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          updatedById: actor.userId,
        },
        include: {
          _count: { select: { employeeDepartments: true } },
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'DEPARTMENT_UPDATED',
        entityType: 'DEPARTMENT',
        entityId: department.id,
        metadata: {
          changes: Object.keys(input),
          previous: {
            name: existing.name,
            code: existing.code,
            description: existing.description,
            isActive: existing.isActive,
          },
          current: {
            name: department.name,
            code: department.code,
            description: department.description,
            isActive: department.isActive,
          },
        },
        context,
      });

      return department;
    });

    return toDepartmentSummary(updated);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('Department with this name or code already exists', 'DUPLICATE_DEPARTMENT');
    }
    throw error;
  }
}

export async function setDepartmentActiveStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  departmentId: string,
  isActive: boolean,
  context?: RequestContext,
): Promise<DepartmentSummary> {
  const existing = await prisma.department.findFirst({
    where: {
      id: departmentId,
      companyId: actor.companyId,
    },
  });

  if (!existing) {
    throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
  }

  await assertDepartmentModulePermission(prisma, actor, {
    departmentId: existing.id,
    moduleCode: 'DEPARTMENTS',
    action: 'EDIT',
  });

  const updated = await prisma.$transaction(async (tx) => {
    const department = await tx.department.update({
      where: { id: existing.id },
      data: {
        isActive,
        updatedById: actor.userId,
      },
      include: {
        _count: { select: { employeeDepartments: true } },
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: isActive ? 'DEPARTMENT_ACTIVATED' : 'DEPARTMENT_DEACTIVATED',
      entityType: 'DEPARTMENT',
      entityId: department.id,
      metadata: {
        name: department.name,
        previousIsActive: existing.isActive,
        isActive: department.isActive,
      },
      context,
    });

    return department;
  });

  return toDepartmentSummary(updated);
}
