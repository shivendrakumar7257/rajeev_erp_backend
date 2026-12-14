import { Department, Module, Prisma, PrismaClient, Role, RolePermission, UserRole } from '@prisma/client';
import { AuthContext } from '../middleware/auth.middleware';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../utils/errors';
import { CreateRoleInput, RolePermissionInput, UpdateRoleInput } from '../utils/validation';
import { DbClient, recordAuditLog, RequestContext } from './audit.service';
import {
  assertActorCanGrantPermissions,
  assertActorCanManageRoleObject,
  assertActorHasDepartmentAuthority,
  assertActorHasModulePermissionInAnyDepartment,
  DepartmentModuleGrant,
  getUserEffectiveAccess,
  hasFullCompanyAuthority,
  normalizeModuleCode,
} from './permission.service';

export interface RolePermissionSummary {
  id: string;
  departmentId: string | null;
  departmentName: string | null;
  departmentCode: string | null;
  moduleId: string;
  moduleCode: string;
  moduleName: string;
  canRead: boolean;
  canWrite: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canApprove: boolean;
  canExport: boolean;
}

export interface RoleSummary {
  id: string;
  companyId: string;
  departmentId: string | null;
  department: {
    id: string;
    name: string;
    code: string | null;
  } | null;
  name: string;
  code: string | null;
  description: string | null;
  isActive: boolean;
  permissions: RolePermissionSummary[];
  assignedUserCount: number;
  createdById: string | null;
  updatedById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListRolesParams {
  page: number;
  limit: number;
  search?: string;
  departmentId?: string;
  isActive?: boolean;
}

type RolePermissionWithRelations = RolePermission & {
  department: Department | null;
  module: Module;
};

type RoleWithRelations = Role & {
  department: Department | null;
  permissions: RolePermissionWithRelations[];
  _count?: { userDepartmentRoles: number };
};

export function toRoleSummary(role: RoleWithRelations): RoleSummary {
  return {
    id: role.id,
    companyId: role.companyId,
    departmentId: role.departmentId,
    department: role.department
      ? {
          id: role.department.id,
          name: role.department.name,
          code: role.department.code,
        }
      : null,
    name: role.name,
    code: role.code,
    description: role.description,
    isActive: role.isActive,
    permissions: role.permissions
      .map((rp) => ({
        id: rp.id,
        departmentId: rp.departmentId,
        departmentName: rp.department?.name ?? null,
        departmentCode: rp.department?.code ?? null,
        moduleId: rp.moduleId,
        moduleCode: rp.module.code,
        moduleName: rp.module.name,
        canRead: Boolean(rp.canRead),
        canWrite: Boolean(rp.canWrite),
        canEdit: Boolean(rp.canEdit),
        canDelete: Boolean(rp.canDelete),
        canApprove: Boolean((rp as { canApprove?: boolean }).canApprove),
        canExport: Boolean((rp as { canExport?: boolean }).canExport),
      }))
      .sort((a, b) => {
        const deptCmp = (a.departmentName ?? '').localeCompare(b.departmentName ?? '');
        return deptCmp !== 0 ? deptCmp : a.moduleCode.localeCompare(b.moduleCode);
      }),
    assignedUserCount: role._count?.userDepartmentRoles ?? 0,
    createdById: role.createdById,
    updatedById: role.updatedById,
    createdAt: role.createdAt,
    updatedAt: role.updatedAt,
  };
}

const roleInclude = {
  department: true,
  permissions: {
    include: {
      department: true,
      module: true,
    },
  },
  _count: {
    select: {
      userDepartmentRoles: true,
    },
  },
} satisfies Prisma.RoleInclude;

async function ensureRoleUnique(
  tx: Prisma.TransactionClient,
  companyId: string,
  name: string | undefined,
  code: string | null | undefined,
  departmentId: string | null,
  excludeRoleId?: string,
): Promise<void> {
  if (name !== undefined) {
    const conflictByName = await tx.role.findFirst({
      where: {
        companyId,
        departmentId,
        name: { equals: name, mode: 'insensitive' },
        ...(excludeRoleId ? { id: { not: excludeRoleId } } : {}),
      },
      select: { id: true },
    });
    if (conflictByName) {
      throw new ConflictError(`Role "${name}" already exists in this scope`, 'DUPLICATE_ROLE');
    }
  }

  if (code) {
    const conflictByCode = await tx.role.findFirst({
      where: {
        companyId,
        code: { equals: code, mode: 'insensitive' },
        ...(excludeRoleId ? { id: { not: excludeRoleId } } : {}),
      },
      select: { id: true },
    });
    if (conflictByCode) {
      throw new ConflictError(`Role code "${code}" is already in use`, 'DUPLICATE_ROLE');
    }
  }
}

type ResolvedPermissionSpec = {
  departmentId: string | null;
  moduleId: string;
  moduleCode: string;
  canRead: boolean;
  canWrite: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canApprove: boolean;
  canExport: boolean;
};

async function resolveAndValidateRolePermissions(
  db: DbClient,
  actor: AuthContext,
  roleDepartmentId: string | null,
  entries: RolePermissionInput[],
): Promise<ResolvedPermissionSpec[]> {
  const seenKeys = new Set<string>();
  const resolved: ResolvedPermissionSpec[] = [];
  const grantsToVerify: DepartmentModuleGrant[] = [];

  for (const entry of entries) {
    const effectiveDeptId =
      entry.departmentId !== undefined ? entry.departmentId : roleDepartmentId;

    if (roleDepartmentId !== null && effectiveDeptId !== roleDepartmentId) {
      throw new ValidationError(
        'Permissions on a department-scoped role must match that department',
        'ROLE_DEPARTMENT_MISMATCH',
      );
    }

    if (effectiveDeptId !== null) {
      const dept = await db.department.findFirst({
        where: { id: effectiveDeptId, companyId: actor.companyId },
        select: { id: true, isActive: true },
      });
      if (!dept) {
        throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
      }
      if (!dept.isActive) {
        throw new ValidationError(
          'Cannot configure permissions for an inactive department',
          'INACTIVE_DEPARTMENT',
        );
      }
    }

    const mod = entry.moduleId
      ? await db.module.findFirst({
          where: { id: entry.moduleId, companyId: actor.companyId },
        })
      : await db.module.findFirst({
          where: {
            companyId: actor.companyId,
            code: { equals: normalizeModuleCode(entry.moduleCode!), mode: 'insensitive' },
          },
        });

    if (!mod) {
      throw new NotFoundError(
        `Module "${entry.moduleCode ?? entry.moduleId}" not found`,
        'MODULE_NOT_FOUND',
      );
    }
    if (!mod.isActive) {
      throw new ValidationError(
        `Cannot configure permissions for inactive module "${mod.code}"`,
        'INACTIVE_MODULE',
      );
    }

    const dedupeKey = `${effectiveDeptId ?? 'GLOBAL'}:${mod.id}`;
    if (seenKeys.has(dedupeKey)) {
      throw new ValidationError(
        `Duplicate permission entry for module "${mod.code}" in the same department scope`,
        'DUPLICATE_PERMISSION_ENTRY',
      );
    }
    seenKeys.add(dedupeKey);

    if (!hasFullCompanyAuthority(actor)) {
      if (effectiveDeptId === null) {
        throw new ForbiddenError(
          'Scoped Admins must specify a department for role permissions',
          'PRIVILEGE_ESCALATION_DENIED',
        );
      }
      grantsToVerify.push({
        departmentId: effectiveDeptId,
        moduleId: mod.id,
        canRead: entry.canRead,
        canWrite: entry.canWrite,
        canEdit: entry.canEdit,
        canDelete: entry.canDelete,
        canApprove: entry.canApprove,
        canExport: entry.canExport,
      });
    }

    resolved.push({
      departmentId: effectiveDeptId,
      moduleId: mod.id,
      moduleCode: mod.code,
      canRead: entry.canRead,
      canWrite: entry.canWrite,
      canEdit: entry.canEdit,
      canDelete: entry.canDelete,
      canApprove: entry.canApprove,
      canExport: entry.canExport,
    });
  }

  if (!hasFullCompanyAuthority(actor) && grantsToVerify.length > 0) {
    await assertActorCanGrantPermissions(db, actor, grantsToVerify);
  }

  return resolved;
}

function assertRoleReadOrManageAccess(actor: AuthContext): void {
  if (actor.role === UserRole.SUPER_ADMIN || actor.role === UserRole.ADMIN) {
    return;
  }
  // Employee role access is checked dynamically via ROLES module permissions
}

export async function createRole(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateRoleInput,
  context?: RequestContext,
): Promise<RoleSummary> {
  assertRoleReadOrManageAccess(actor);

  if (actor.role === UserRole.EMPLOYEE) {
    await assertActorHasModulePermissionInAnyDepartment(dbClientOrPrisma(prisma), actor, 'ROLES', 'WRITE');
  }

  const roleDeptId = input.departmentId ?? null;
  if (roleDeptId !== null) {
    const dept = await prisma.department.findFirst({
      where: { id: roleDeptId, companyId: actor.companyId },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
    if (!dept.isActive) {
      throw new ValidationError('Cannot scope role to an inactive department', 'INACTIVE_DEPARTMENT');
    }
    if (!hasFullCompanyAuthority(actor)) {
      await assertActorHasDepartmentAuthority(prisma, actor, roleDeptId);
    }
  } else if (!hasFullCompanyAuthority(actor) && (!input.permissions || input.permissions.length === 0)) {
    throw new ForbiddenError(
      'Scoped Admins must either scope the role to an authorized department or provide department permissions within their authority',
      'DEPARTMENT_ACCESS_DENIED',
    );
  }

  const resolvedPermissions = await resolveAndValidateRolePermissions(
    prisma,
    actor,
    roleDeptId,
    input.permissions ?? [],
  );

  try {
    const created = await prisma.$transaction(async (tx) => {
      await ensureRoleUnique(tx, actor.companyId, input.name, input.code, roleDeptId);

      const role = await tx.role.create({
        data: {
          companyId: actor.companyId,
          departmentId: roleDeptId,
          name: input.name,
          code: input.code ?? null,
          description: input.description ?? null,
          isActive: true,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });

      for (const perm of resolvedPermissions) {
        await tx.rolePermission.create({
          data: {
            companyId: actor.companyId,
            roleId: role.id,
            departmentId: perm.departmentId,
            moduleId: perm.moduleId,
            canRead: perm.canRead,
            canWrite: perm.canWrite,
            canEdit: perm.canEdit,
            canDelete: perm.canDelete,
            canApprove: perm.canApprove,
            canExport: perm.canExport,
            createdById: actor.userId,
            updatedById: actor.userId,
          },
        });
      }

      const hydrated = await tx.role.findFirst({
        where: { id: role.id },
        include: roleInclude,
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'ROLE_CREATED',
        entityType: 'ROLE',
        entityId: role.id,
        metadata: {
          name: role.name,
          code: role.code,
          departmentId: role.departmentId,
          permissions: resolvedPermissions,
        },
        context,
      });

      return hydrated!;
    });

    return toRoleSummary(created);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('Role with this name or code already exists', 'DUPLICATE_ROLE');
    }
    throw error;
  }
}

function dbClientOrPrisma(prisma: PrismaClient): PrismaClient {
  return prisma;
}

export async function listRoles(
  prisma: PrismaClient,
  actor: AuthContext,
  params: ListRolesParams,
): Promise<{
  items: RoleSummary[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  if (actor.role === UserRole.EMPLOYEE) {
    await assertActorHasModulePermissionInAnyDepartment(prisma, actor, 'ROLES', 'READ');
  }

  let scopedDeptIds: string[] | null = null;
  if (!hasFullCompanyAuthority(actor)) {
    const access = await getUserEffectiveAccess(prisma, actor.companyId, actor.userId);
    scopedDeptIds = access.departments.map((d) => d.departmentId);

    if (params.departmentId && !scopedDeptIds.includes(params.departmentId)) {
      throw new ForbiddenError(
        'You do not have access to roles in the specified department',
        'DEPARTMENT_ACCESS_DENIED',
      );
    }
  }

  const where: Prisma.RoleWhereInput = {
    companyId: actor.companyId,
    ...(params.isActive !== undefined ? { isActive: params.isActive } : {}),
    ...(params.departmentId ? { departmentId: params.departmentId } : {}),
    ...(scopedDeptIds !== null && !params.departmentId
      ? {
          OR: [
            { departmentId: { in: scopedDeptIds } },
            {
              departmentId: null,
              permissions: {
                some: {
                  departmentId: { in: scopedDeptIds },
                },
              },
            },
          ],
        }
      : {}),
    ...(params.search
      ? {
          AND: [
            {
              OR: [
                { name: { contains: params.search, mode: 'insensitive' } },
                { code: { contains: params.search, mode: 'insensitive' } },
                { description: { contains: params.search, mode: 'insensitive' } },
              ],
            },
          ],
        }
      : {}),
  };

  const skip = (params.page - 1) * params.limit;
  const [total, roles] = await Promise.all([
    prisma.role.count({ where }),
    prisma.role.findMany({
      where,
      include: roleInclude,
      orderBy: { name: 'asc' },
      skip,
      take: params.limit,
    }),
  ]);

  return {
    items: roles.map(toRoleSummary),
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.limit)),
    },
  };
}

export async function getRoleById(
  prisma: PrismaClient,
  actor: AuthContext,
  roleId: string,
): Promise<RoleSummary> {
  if (actor.role === UserRole.EMPLOYEE) {
    await assertActorHasModulePermissionInAnyDepartment(prisma, actor, 'ROLES', 'READ');
  }

  const role = await prisma.role.findFirst({
    where: { id: roleId, companyId: actor.companyId },
    include: roleInclude,
  });

  if (!role) {
    throw new NotFoundError('Role not found', 'ROLE_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    const access = await getUserEffectiveAccess(prisma, actor.companyId, actor.userId);
    const allowedDepts = new Set(access.departments.map((d) => d.departmentId));
    const roleDepts = [
      ...(role.departmentId ? [role.departmentId] : []),
      ...role.permissions.map((p) => p.departmentId).filter((id): id is string => Boolean(id)),
    ];
    if (roleDepts.length > 0 && !roleDepts.some((d) => allowedDepts.has(d))) {
      throw new ForbiddenError(
        'You do not have access to view this role',
        'DEPARTMENT_ACCESS_DENIED',
      );
    }
  }

  return toRoleSummary(role);
}

export async function updateRole(
  prisma: PrismaClient,
  actor: AuthContext,
  roleId: string,
  input: UpdateRoleInput,
  context?: RequestContext,
): Promise<RoleSummary> {
  const existing = await prisma.role.findFirst({
    where: { id: roleId, companyId: actor.companyId },
    include: roleInclude,
  });

  if (!existing) {
    throw new NotFoundError('Role not found', 'ROLE_NOT_FOUND');
  }

  await assertActorCanManageRoleObject(prisma, actor, existing);

  const nextDepartmentId =
    input.departmentId !== undefined ? input.departmentId : existing.departmentId;

  if (nextDepartmentId !== null) {
    const dept = await prisma.department.findFirst({
      where: { id: nextDepartmentId, companyId: actor.companyId },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
    if (!dept.isActive) {
      throw new ValidationError('Cannot scope role to an inactive department', 'INACTIVE_DEPARTMENT');
    }
    if (!hasFullCompanyAuthority(actor)) {
      await assertActorHasDepartmentAuthority(prisma, actor, nextDepartmentId);
    }

    const conflictingPerm = existing.permissions.find(
      (p) => p.departmentId !== null && p.departmentId !== nextDepartmentId,
    );
    if (conflictingPerm) {
      throw new ValidationError(
        'Existing role permissions belong to a different department; update permissions first',
        'ROLE_DEPARTMENT_MISMATCH',
      );
    }
  } else if (!hasFullCompanyAuthority(actor) && existing.permissions.length === 0) {
    throw new ForbiddenError(
      'Scoped Admins cannot remove department scope from an empty role',
      'DEPARTMENT_ACCESS_DENIED',
    );
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      await ensureRoleUnique(
        tx,
        actor.companyId,
        input.name ?? existing.name,
        input.code === undefined ? existing.code : input.code,
        nextDepartmentId,
        existing.id,
      );

      const role = await tx.role.update({
        where: { id: existing.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          updatedById: actor.userId,
        },
        include: roleInclude,
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'ROLE_UPDATED',
        entityType: 'ROLE',
        entityId: role.id,
        metadata: {
          changes: Object.keys(input),
          previous: {
            name: existing.name,
            code: existing.code,
            description: existing.description,
            departmentId: existing.departmentId,
            isActive: existing.isActive,
          },
          current: {
            name: role.name,
            code: role.code,
            description: role.description,
            departmentId: role.departmentId,
            isActive: role.isActive,
          },
        },
        context,
      });

      return role;
    });

    return toRoleSummary(updated);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('Role with this name or code already exists', 'DUPLICATE_ROLE');
    }
    throw error;
  }
}

export async function setRoleActiveStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  roleId: string,
  isActive: boolean,
  context?: RequestContext,
): Promise<RoleSummary> {
  const existing = await prisma.role.findFirst({
    where: { id: roleId, companyId: actor.companyId },
    include: roleInclude,
  });

  if (!existing) {
    throw new NotFoundError('Role not found', 'ROLE_NOT_FOUND');
  }

  await assertActorCanManageRoleObject(prisma, actor, existing);

  const updated = await prisma.$transaction(async (tx) => {
    const role = await tx.role.update({
      where: { id: existing.id },
      data: {
        isActive,
        updatedById: actor.userId,
      },
      include: roleInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: isActive ? 'ROLE_ACTIVATED' : 'ROLE_DEACTIVATED',
      entityType: 'ROLE',
      entityId: role.id,
      metadata: {
        name: role.name,
        previousIsActive: existing.isActive,
        isActive: role.isActive,
      },
      context,
    });

    return role;
  });

  return toRoleSummary(updated);
}

export async function setRolePermissions(
  prisma: PrismaClient,
  actor: AuthContext,
  roleId: string,
  entries: RolePermissionInput[],
  context?: RequestContext,
): Promise<RoleSummary> {
  const existing = await prisma.role.findFirst({
    where: { id: roleId, companyId: actor.companyId },
    include: roleInclude,
  });

  if (!existing) {
    throw new NotFoundError('Role not found', 'ROLE_NOT_FOUND');
  }

  await assertActorCanManageRoleObject(prisma, actor, existing);

  const resolvedPermissions = await resolveAndValidateRolePermissions(
    prisma,
    actor,
    existing.departmentId,
    entries,
  );

  const updated = await prisma.$transaction(async (tx) => {
    await tx.rolePermission.deleteMany({
      where: { roleId: existing.id },
    });

    for (const perm of resolvedPermissions) {
      await tx.rolePermission.create({
        data: {
          companyId: actor.companyId,
          roleId: existing.id,
          departmentId: perm.departmentId,
          moduleId: perm.moduleId,
          canRead: perm.canRead,
          canWrite: perm.canWrite,
          canEdit: perm.canEdit,
          canDelete: perm.canDelete,
          canApprove: perm.canApprove,
          canExport: perm.canExport,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });
    }

    const hydrated = await tx.role.update({
      where: { id: existing.id },
      data: { updatedById: actor.userId },
      include: roleInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'ROLE_PERMISSIONS_UPDATED',
      entityType: 'ROLE',
      entityId: existing.id,
      metadata: {
        roleName: existing.name,
        previous: existing.permissions.map((p) => ({
          departmentId: p.departmentId,
          moduleId: p.moduleId,
          moduleCode: p.module.code,
          canRead: p.canRead,
          canWrite: p.canWrite,
          canEdit: p.canEdit,
          canDelete: p.canDelete,
          canApprove: Boolean((p as { canApprove?: boolean }).canApprove),
          canExport: Boolean((p as { canExport?: boolean }).canExport),
        })),
        current: resolvedPermissions,
      },
      context,
    });

    return hydrated;
  });

  return toRoleSummary(updated);
}

export async function setRoleDepartmentPermissions(
  prisma: PrismaClient,
  actor: AuthContext,
  roleId: string,
  departmentId: string,
  entries: RolePermissionInput[],
  context?: RequestContext,
): Promise<RoleSummary> {
  const existing = await prisma.role.findFirst({
    where: { id: roleId, companyId: actor.companyId },
    include: roleInclude,
  });

  if (!existing) {
    throw new NotFoundError('Role not found', 'ROLE_NOT_FOUND');
  }

  if (existing.departmentId !== null && existing.departmentId !== departmentId) {
    throw new ValidationError(
      'Role is scoped to a different department',
      'ROLE_DEPARTMENT_MISMATCH',
    );
  }

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasDepartmentAuthority(prisma, actor, departmentId);
    const existingDeptOnly = {
      ...existing,
      permissions: existing.permissions.filter(
        (p) => p.departmentId === departmentId || p.departmentId === null,
      ),
    };
    await assertActorCanManageRoleObject(prisma, actor, existingDeptOnly);
  }

  const scopedEntries = entries.map((e) => ({
    ...e,
    departmentId,
  }));

  const resolvedPermissions = await resolveAndValidateRolePermissions(
    prisma,
    actor,
    existing.departmentId,
    scopedEntries,
  );

  const updated = await prisma.$transaction(async (tx) => {
    await tx.rolePermission.deleteMany({
      where: { roleId: existing.id, departmentId },
    });

    for (const perm of resolvedPermissions) {
      await tx.rolePermission.create({
        data: {
          companyId: actor.companyId,
          roleId: existing.id,
          departmentId: perm.departmentId,
          moduleId: perm.moduleId,
          canRead: perm.canRead,
          canWrite: perm.canWrite,
          canEdit: perm.canEdit,
          canDelete: perm.canDelete,
          canApprove: perm.canApprove,
          canExport: perm.canExport,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });
    }

    const hydrated = await tx.role.update({
      where: { id: existing.id },
      data: { updatedById: actor.userId },
      include: roleInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'ROLE_DEPARTMENT_PERMISSIONS_UPDATED',
      entityType: 'ROLE',
      entityId: existing.id,
      metadata: {
        roleName: existing.name,
        departmentId,
        permissions: resolvedPermissions,
      },
      context,
    });

    return hydrated;
  });

  return toRoleSummary(updated);
}
