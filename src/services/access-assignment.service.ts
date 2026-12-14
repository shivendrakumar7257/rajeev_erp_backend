import { AdminAccessMode, Prisma, PrismaClient, UserRole } from '@prisma/client';
import { AuthContext } from '../middleware/auth.middleware';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors';
import {
  RolePermissionInput,
  SyncEmployeeDepartmentsInput,
  UpdateAdminAccessInput,
} from '../utils/validation';
import { DbClient, recordAuditLog, RequestContext } from './audit.service';
import {
  assertActorCanGrantPermissions,
  assertActorHasModulePermissionInAnyDepartment,
  assertCanManageTargetUserAccess,
  assertDepartmentModulePermission,
  DepartmentModuleGrant,
  expandRoleGrantsForDepartment,
  getUserEffectiveAccess,
  hasFullCompanyAuthority,
  normalizeModuleCode,
  UserEffectiveAccess,
} from './permission.service';

async function loadEmployeeOrThrow(
  db: DbClient,
  companyId: string,
  employeeId: string,
) {
  const employee = await db.employee.findFirst({
    where: { id: employeeId, companyId },
    include: {
      user: true,
      department: true,
      employeeDepartments: {
        include: {
          department: true,
        },
      },
    },
  });

  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  return employee;
}

async function ensureActiveDepartments(
  db: DbClient,
  companyId: string,
  departmentIds: string[],
) {
  const uniqueIds = Array.from(new Set(departmentIds));
  const departments = await db.department.findMany({
    where: {
      companyId,
      id: { in: uniqueIds },
    },
  });

  if (departments.length !== uniqueIds.length) {
    throw new NotFoundError('One or more departments were not found', 'DEPARTMENT_NOT_FOUND');
  }

  for (const dept of departments) {
    if (!dept.isActive) {
      throw new ValidationError(
        `Cannot assign inactive department "${dept.name}"`,
        'INACTIVE_DEPARTMENT',
      );
    }
  }

  return uniqueIds;
}

async function assertEmployeeIsInDepartment(
  db: DbClient,
  employeeId: string,
  departmentId: string,
): Promise<void> {
  const membership = await db.employeeDepartment.findFirst({
    where: { employeeId, departmentId },
    select: { id: true },
  });

  if (!membership) {
    throw new ValidationError(
      'Employee is not assigned to the specified department',
      'EMPLOYEE_NOT_IN_DEPARTMENT',
    );
  }
}

async function assertCanModifyEmployeeDepartment(
  db: DbClient,
  actor: AuthContext,
  departmentIds: string[],
): Promise<void> {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }

  for (const deptId of departmentIds) {
    await assertDepartmentModulePermission(db, actor, {
      departmentId: deptId,
      moduleCode: 'EMPLOYEES',
      action: 'EDIT',
    });
  }
}

async function assertActorCanRevokeExistingDepartmentAccess(
  db: DbClient,
  actor: AuthContext,
  userId: string,
  departmentId: string,
): Promise<void> {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }

  const [existingRoles, existingPerms] = await Promise.all([
    db.userDepartmentRole.findMany({
      where: { userId, departmentId, companyId: actor.companyId },
    }),
    db.userDepartmentPermission.findMany({
      where: { userId, departmentId, companyId: actor.companyId },
    }),
  ]);

  const grants: DepartmentModuleGrant[] = [];
  for (const r of existingRoles) {
    const expanded = await expandRoleGrantsForDepartment(
      db,
      actor.companyId,
      r.roleId,
      departmentId,
    ).catch(() => []);
    grants.push(...expanded);
  }
  for (const p of existingPerms) {
    grants.push({
      departmentId,
      moduleId: p.moduleId,
      canRead: Boolean(p.canRead),
      canWrite: Boolean(p.canWrite),
      canEdit: Boolean(p.canEdit),
      canDelete: Boolean(p.canDelete),
      canApprove: Boolean((p as { canApprove?: boolean }).canApprove),
      canExport: Boolean((p as { canExport?: boolean }).canExport),
    });
  }

  if (grants.length > 0) {
    await assertActorCanGrantPermissions(db, actor, grants);
  }
}

export async function syncEmployeeDepartments(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  input: SyncEmployeeDepartmentsInput,
  context?: RequestContext,
): Promise<UserEffectiveAccess> {
  const employee = await loadEmployeeOrThrow(prisma, actor.companyId, employeeId);
  assertCanManageTargetUserAccess(actor, employee.user);

  const nextIds = await ensureActiveDepartments(prisma, actor.companyId, input.departmentIds);
  const nextSet = new Set(nextIds);
  const currentIds = employee.employeeDepartments.map((ed) => ed.departmentId);
  const currentSet = new Set(currentIds);

  const addedIds = nextIds.filter((id) => !currentSet.has(id));
  const removedIds = currentIds.filter((id) => !nextSet.has(id));

  let primaryDeptId = input.primaryDepartmentId;
  if (primaryDeptId) {
    if (!nextSet.has(primaryDeptId)) {
      throw new ValidationError(
        'primaryDepartmentId must be included in departmentIds',
        'INVALID_PRIMARY_DEPARTMENT',
      );
    }
  } else if (nextSet.has(employee.departmentId)) {
    primaryDeptId = employee.departmentId;
  } else {
    primaryDeptId = nextIds[0];
  }

  await assertCanModifyEmployeeDepartment(
    prisma,
    actor,
    Array.from(new Set([...addedIds, ...removedIds, primaryDeptId])),
  );

  for (const removedDeptId of removedIds) {
    await assertActorCanRevokeExistingDepartmentAccess(
      prisma,
      actor,
      employee.userId,
      removedDeptId,
    );
  }

  await prisma.$transaction(async (tx) => {
    if (removedIds.length > 0) {
      await tx.userDepartmentRole.deleteMany({
        where: {
          userId: employee.userId,
          companyId: actor.companyId,
          departmentId: { in: removedIds },
        },
      });
      await tx.userDepartmentPermission.deleteMany({
        where: {
          userId: employee.userId,
          companyId: actor.companyId,
          departmentId: { in: removedIds },
        },
      });
      await tx.employeeDepartment.deleteMany({
        where: {
          employeeId: employee.id,
          departmentId: { in: removedIds },
        },
      });
    }

    for (const deptId of nextIds) {
      const existingMembership = employee.employeeDepartments.find(
        (ed) => ed.departmentId === deptId,
      );
      if (existingMembership) {
        if (existingMembership.isPrimary !== (deptId === primaryDeptId)) {
          await tx.employeeDepartment.update({
            where: { id: existingMembership.id },
            data: { isPrimary: deptId === primaryDeptId },
          });
        }
      } else {
        await tx.employeeDepartment.create({
          data: {
            companyId: actor.companyId,
            employeeId: employee.id,
            departmentId: deptId,
            isPrimary: deptId === primaryDeptId,
            assignedById: actor.userId,
          },
        });
      }
    }

    if (employee.departmentId !== primaryDeptId) {
      await tx.employee.update({
        where: { id: employee.id },
        data: {
          departmentId: primaryDeptId,
          updatedById: actor.userId,
        },
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_DEPARTMENTS_UPDATED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        previousDepartmentIds: currentIds,
        currentDepartmentIds: nextIds,
        primaryDepartmentId: primaryDeptId,
        addedDepartmentIds: addedIds,
        removedDepartmentIds: removedIds,
      },
      context,
    });
  });

  return getUserEffectiveAccess(prisma, actor.companyId, employee.userId);
}

export async function addEmployeeDepartments(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  input: SyncEmployeeDepartmentsInput,
  context?: RequestContext,
): Promise<UserEffectiveAccess> {
  const employee = await loadEmployeeOrThrow(prisma, actor.companyId, employeeId);
  const existingIds = employee.employeeDepartments.map((ed) => ed.departmentId);
  const mergedIds = Array.from(new Set([...existingIds, ...input.departmentIds]));

  return syncEmployeeDepartments(
    prisma,
    actor,
    employeeId,
    {
      departmentIds: mergedIds,
      primaryDepartmentId: input.primaryDepartmentId ?? employee.departmentId,
    },
    context,
  );
}

export async function removeEmployeeDepartment(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  departmentId: string,
  context?: RequestContext,
): Promise<UserEffectiveAccess> {
  const employee = await loadEmployeeOrThrow(prisma, actor.companyId, employeeId);
  const currentIds = employee.employeeDepartments.map((ed) => ed.departmentId);

  if (!currentIds.includes(departmentId)) {
    throw new NotFoundError(
      'Employee is not assigned to this department',
      'EMPLOYEE_NOT_IN_DEPARTMENT',
    );
  }

  const remainingIds = currentIds.filter((id) => id !== departmentId);
  if (remainingIds.length === 0) {
    throw new ValidationError(
      'An employee must belong to at least one department',
      'CANNOT_REMOVE_LAST_DEPARTMENT',
    );
  }

  return syncEmployeeDepartments(
    prisma,
    actor,
    employeeId,
    {
      departmentIds: remainingIds,
      primaryDepartmentId:
        employee.departmentId === departmentId ? remainingIds[0] : employee.departmentId,
    },
    context,
  );
}

export async function assignEmployeeRolesInDepartment(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  departmentId: string,
  roleIds: string[],
  context?: RequestContext,
): Promise<UserEffectiveAccess> {
  const employee = await loadEmployeeOrThrow(prisma, actor.companyId, employeeId);
  assertCanManageTargetUserAccess(actor, employee.user);

  await ensureActiveDepartments(prisma, actor.companyId, [departmentId]);
  await assertEmployeeIsInDepartment(prisma, employee.id, departmentId);

  const uniqueRoleIds = Array.from(new Set(roleIds));
  const grantsToVerify: DepartmentModuleGrant[] = [];
  for (const roleId of uniqueRoleIds) {
    const grants = await expandRoleGrantsForDepartment(
      prisma,
      actor.companyId,
      roleId,
      departmentId,
    );
    grantsToVerify.push(...grants);
  }

  await assertActorCanGrantPermissions(prisma, actor, grantsToVerify);

  await prisma.$transaction(async (tx) => {
    const existing = await tx.userDepartmentRole.findMany({
      where: {
        userId: employee.userId,
        departmentId,
        companyId: actor.companyId,
      },
      select: { roleId: true },
    });
    const existingSet = new Set(existing.map((e) => e.roleId));
    const newlyAssigned: string[] = [];

    for (const roleId of uniqueRoleIds) {
      if (!existingSet.has(roleId)) {
        await tx.userDepartmentRole.create({
          data: {
            companyId: actor.companyId,
            userId: employee.userId,
            departmentId,
            roleId,
            assignedById: actor.userId,
          },
        });
        newlyAssigned.push(roleId);
      }
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_ROLES_ASSIGNED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        userId: employee.userId,
        departmentId,
        requestedRoleIds: uniqueRoleIds,
        newlyAssignedRoleIds: newlyAssigned,
      },
      context,
    });
  });

  return getUserEffectiveAccess(prisma, actor.companyId, employee.userId);
}

export async function replaceEmployeeRolesInDepartment(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  departmentId: string,
  roleIds: string[],
  context?: RequestContext,
): Promise<UserEffectiveAccess> {
  const employee = await loadEmployeeOrThrow(prisma, actor.companyId, employeeId);
  assertCanManageTargetUserAccess(actor, employee.user);

  await ensureActiveDepartments(prisma, actor.companyId, [departmentId]);
  await assertEmployeeIsInDepartment(prisma, employee.id, departmentId);

  const uniqueRoleIds = Array.from(new Set(roleIds));
  const grantsToVerify: DepartmentModuleGrant[] = [];

  // Verify authority over existing roles being replaced (prevent revoking higher roles)
  const currentRoles = await prisma.userDepartmentRole.findMany({
    where: {
      userId: employee.userId,
      departmentId,
      companyId: actor.companyId,
    },
  });
  for (const cr of currentRoles) {
    const grants = await expandRoleGrantsForDepartment(
      prisma,
      actor.companyId,
      cr.roleId,
      departmentId,
    ).catch(() => []);
    grantsToVerify.push(...grants);
  }

  for (const roleId of uniqueRoleIds) {
    const grants = await expandRoleGrantsForDepartment(
      prisma,
      actor.companyId,
      roleId,
      departmentId,
    );
    grantsToVerify.push(...grants);
  }

  await assertActorCanGrantPermissions(prisma, actor, grantsToVerify);

  await prisma.$transaction(async (tx) => {
    await tx.userDepartmentRole.deleteMany({
      where: {
        userId: employee.userId,
        departmentId,
        companyId: actor.companyId,
      },
    });

    for (const roleId of uniqueRoleIds) {
      await tx.userDepartmentRole.create({
        data: {
          companyId: actor.companyId,
          userId: employee.userId,
          departmentId,
          roleId,
          assignedById: actor.userId,
        },
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_DEPARTMENT_ROLES_UPDATED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        userId: employee.userId,
        departmentId,
        previousRoleIds: currentRoles.map((r) => r.roleId),
        currentRoleIds: uniqueRoleIds,
      },
      context,
    });
  });

  return getUserEffectiveAccess(prisma, actor.companyId, employee.userId);
}

export async function removeEmployeeRoleInDepartment(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  departmentId: string,
  roleId: string,
  context?: RequestContext,
): Promise<UserEffectiveAccess> {
  const employee = await loadEmployeeOrThrow(prisma, actor.companyId, employeeId);
  assertCanManageTargetUserAccess(actor, employee.user);

  const assignment = await prisma.userDepartmentRole.findFirst({
    where: {
      userId: employee.userId,
      departmentId,
      roleId,
      companyId: actor.companyId,
    },
  });

  if (!assignment) {
    throw new NotFoundError('Role assignment not found in this department', 'ROLE_ASSIGNMENT_NOT_FOUND');
  }

  const grants = await expandRoleGrantsForDepartment(
    prisma,
    actor.companyId,
    roleId,
    departmentId,
  ).catch(() => []);
  if (grants.length > 0) {
    await assertActorCanGrantPermissions(prisma, actor, grants);
  }

  await prisma.$transaction(async (tx) => {
    await tx.userDepartmentRole.delete({
      where: { id: assignment.id },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_ROLE_REVOKED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        userId: employee.userId,
        departmentId,
        roleId,
      },
      context,
    });
  });

  return getUserEffectiveAccess(prisma, actor.companyId, employee.userId);
}

export async function setEmployeeDepartmentPermissions(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  departmentId: string,
  entries: RolePermissionInput[],
  context?: RequestContext,
): Promise<UserEffectiveAccess> {
  const employee = await loadEmployeeOrThrow(prisma, actor.companyId, employeeId);
  assertCanManageTargetUserAccess(actor, employee.user);

  await ensureActiveDepartments(prisma, actor.companyId, [departmentId]);
  await assertEmployeeIsInDepartment(prisma, employee.id, departmentId);

  const existingPerms = await prisma.userDepartmentPermission.findMany({
    where: {
      userId: employee.userId,
      departmentId,
      companyId: actor.companyId,
    },
  });

  const grantsToVerify: DepartmentModuleGrant[] = existingPerms.map((p) => ({
    departmentId,
    moduleId: p.moduleId,
    canRead: Boolean(p.canRead),
    canWrite: Boolean(p.canWrite),
    canEdit: Boolean(p.canEdit),
    canDelete: Boolean(p.canDelete),
    canApprove: Boolean((p as { canApprove?: boolean }).canApprove),
    canExport: Boolean((p as { canExport?: boolean }).canExport),
  }));

  const resolvedEntries: Array<{
    moduleId: string;
    moduleCode: string;
    canRead: boolean;
    canWrite: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canApprove: boolean;
    canExport: boolean;
  }> = [];
  const seenModules = new Set<string>();

  for (const entry of entries) {
    if (entry.departmentId && entry.departmentId !== departmentId) {
      throw new ValidationError(
        'Permission departmentId must match the route departmentId',
        'DEPARTMENT_MISMATCH',
      );
    }

    const mod = entry.moduleId
      ? await prisma.module.findFirst({
          where: { id: entry.moduleId, companyId: actor.companyId },
        })
      : await prisma.module.findFirst({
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
        `Cannot assign permissions for inactive module "${mod.code}"`,
        'INACTIVE_MODULE',
      );
    }
    if (seenModules.has(mod.id)) {
      throw new ValidationError(
        `Duplicate module entry "${mod.code}"`,
        'DUPLICATE_PERMISSION_ENTRY',
      );
    }
    seenModules.add(mod.id);

    grantsToVerify.push({
      departmentId,
      moduleId: mod.id,
      canRead: entry.canRead,
      canWrite: entry.canWrite,
      canEdit: entry.canEdit,
      canDelete: entry.canDelete,
      canApprove: entry.canApprove,
      canExport: entry.canExport,
    });
    resolvedEntries.push({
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

  await assertActorCanGrantPermissions(prisma, actor, grantsToVerify);

  await prisma.$transaction(async (tx) => {
    await tx.userDepartmentPermission.deleteMany({
      where: {
        userId: employee.userId,
        departmentId,
        companyId: actor.companyId,
      },
    });

    for (const perm of resolvedEntries) {
      await tx.userDepartmentPermission.create({
        data: {
          companyId: actor.companyId,
          userId: employee.userId,
          departmentId,
          moduleId: perm.moduleId,
          canRead: perm.canRead,
          canWrite: perm.canWrite,
          canEdit: perm.canEdit,
          canDelete: perm.canDelete,
          canApprove: perm.canApprove,
          canExport: perm.canExport,
          assignedById: actor.userId,
        },
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_PERMISSIONS_UPDATED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        userId: employee.userId,
        departmentId,
        permissions: resolvedEntries,
      },
      context,
    });
  });

  return getUserEffectiveAccess(prisma, actor.companyId, employee.userId);
}

export async function getEmployeeAccessSummary(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
): Promise<UserEffectiveAccess> {
  const employee = await loadEmployeeOrThrow(prisma, actor.companyId, employeeId);

  if (employee.userId !== actor.userId && !hasFullCompanyAuthority(actor)) {
    const deptIds = employee.employeeDepartments.map((ed) => ed.departmentId);
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      'EMPLOYEES',
      'READ',
      deptIds.length > 0 ? deptIds : [employee.departmentId],
    );
  }

  return getUserEffectiveAccess(prisma, actor.companyId, employee.userId);
}

export async function getAdminAccessSummary(
  prisma: PrismaClient,
  actor: AuthContext,
  adminId: string,
): Promise<UserEffectiveAccess> {
  if (actor.role !== UserRole.SUPER_ADMIN) {
    throw new ForbiddenError('Only Super Admin can inspect Admin access permissions', 'INSUFFICIENT_ROLE');
  }

  const admin = await prisma.user.findFirst({
    where: { id: adminId, companyId: actor.companyId, role: UserRole.ADMIN },
    select: { id: true },
  });

  if (!admin) {
    throw new NotFoundError('Admin account not found', 'ADMIN_NOT_FOUND');
  }

  return getUserEffectiveAccess(prisma, actor.companyId, admin.id);
}

export async function applyAdminAccessPolicyTx(
  tx: Prisma.TransactionClient,
  actor: AuthContext,
  adminUserId: string,
  input: UpdateAdminAccessInput,
  context?: RequestContext,
): Promise<void> {
  const accessMode =
    input.accessMode === 'SCOPED'
      ? AdminAccessMode.SCOPED
      : AdminAccessMode.FULL;

  const deptRoles = input.departmentRoles ?? [];
  const directPerms = input.permissions ?? [];

  // Validate departments, roles, and modules before mutating
  const allDeptIds = [
    ...deptRoles.map((dr) => dr.departmentId),
    ...directPerms.map((p) => p.departmentId),
  ];
  if (allDeptIds.length > 0) {
    await ensureActiveDepartments(tx, actor.companyId, allDeptIds);
  }

  for (const dr of deptRoles) {
    for (const roleId of Array.from(new Set(dr.roleIds))) {
      await expandRoleGrantsForDepartment(tx, actor.companyId, roleId, dr.departmentId);
    }
  }

  const resolvedDirectPerms: Array<{
    departmentId: string;
    moduleId: string;
    moduleCode: string;
    canRead: boolean;
    canWrite: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canApprove: boolean;
    canExport: boolean;
  }> = [];
  const seenDirect = new Set<string>();

  for (const perm of directPerms) {
    const mod = perm.moduleId
      ? await tx.module.findFirst({
          where: { id: perm.moduleId, companyId: actor.companyId },
        })
      : await tx.module.findFirst({
          where: {
            companyId: actor.companyId,
            code: { equals: normalizeModuleCode(perm.moduleCode!), mode: 'insensitive' },
          },
        });

    if (!mod) {
      throw new NotFoundError(
        `Module "${perm.moduleCode ?? perm.moduleId}" not found`,
        'MODULE_NOT_FOUND',
      );
    }
    if (!mod.isActive) {
      throw new ValidationError(
        `Cannot grant permissions for inactive module "${mod.code}"`,
        'INACTIVE_MODULE',
      );
    }
    const key = `${perm.departmentId}:${mod.id}`;
    if (seenDirect.has(key)) {
      throw new ValidationError(
        `Duplicate direct permission for module "${mod.code}" in the same department`,
        'DUPLICATE_PERMISSION_ENTRY',
      );
    }
    seenDirect.add(key);

    resolvedDirectPerms.push({
      departmentId: perm.departmentId,
      moduleId: mod.id,
      moduleCode: mod.code,
      canRead: perm.canRead,
      canWrite: perm.canWrite,
      canEdit: perm.canEdit,
      canDelete: perm.canDelete,
      canApprove: perm.canApprove,
      canExport: perm.canExport,
    });
  }

  await tx.user.update({
    where: { id: adminUserId },
    data: {
      adminAccessMode: accessMode,
      updatedById: actor.userId,
    },
  });

  await tx.userDepartmentRole.deleteMany({
    where: { userId: adminUserId, companyId: actor.companyId },
  });
  await tx.userDepartmentPermission.deleteMany({
    where: { userId: adminUserId, companyId: actor.companyId },
  });

  if (accessMode === AdminAccessMode.SCOPED) {
    for (const dr of deptRoles) {
      for (const roleId of Array.from(new Set(dr.roleIds))) {
        await tx.userDepartmentRole.create({
          data: {
            companyId: actor.companyId,
            userId: adminUserId,
            departmentId: dr.departmentId,
            roleId,
            assignedById: actor.userId,
          },
        });
      }
    }

    for (const perm of resolvedDirectPerms) {
      await tx.userDepartmentPermission.create({
        data: {
          companyId: actor.companyId,
          userId: adminUserId,
          departmentId: perm.departmentId,
          moduleId: perm.moduleId,
          canRead: perm.canRead,
          canWrite: perm.canWrite,
          canEdit: perm.canEdit,
          canDelete: perm.canDelete,
          canApprove: perm.canApprove,
          canExport: perm.canExport,
          assignedById: actor.userId,
        },
      });
    }
  }

  await recordAuditLog(tx, {
    actorId: actor.userId,
    action: 'ADMIN_ACCESS_UPDATED',
    entityType: 'USER',
    entityId: adminUserId,
    metadata: {
      accessMode,
      departmentRoles: deptRoles,
      permissions: resolvedDirectPerms,
    },
    context,
  });
}

export async function updateAdminAccess(
  prisma: PrismaClient,
  actor: AuthContext,
  adminId: string,
  input: UpdateAdminAccessInput,
  context?: RequestContext,
): Promise<UserEffectiveAccess> {
  if (actor.role !== UserRole.SUPER_ADMIN) {
    throw new ForbiddenError('Only Super Admin can configure Admin access permissions', 'INSUFFICIENT_ROLE');
  }

  const admin = await prisma.user.findFirst({
    where: { id: adminId, companyId: actor.companyId, role: UserRole.ADMIN },
    select: { id: true },
  });

  if (!admin) {
    throw new NotFoundError('Admin account not found', 'ADMIN_NOT_FOUND');
  }

  await prisma.$transaction(async (tx) => {
    await applyAdminAccessPolicyTx(tx, actor, admin.id, input, context);
  });

  return getUserEffectiveAccess(prisma, actor.companyId, admin.id);
}

export async function listAuditLogs(
  prisma: PrismaClient,
  actor: AuthContext,
  params: {
    page: number;
    limit: number;
    action?: string;
    entityType?: string;
    entityId?: string;
    actorId?: string;
  },
) {
  if (!hasFullCompanyAuthority(actor)) {
    throw new ForbiddenError(
      'Only Super Admin or unrestricted Admin can view audit logs',
      'INSUFFICIENT_ROLE',
    );
  }

  const where: Prisma.AuditLogWhereInput = {
    ...(params.action ? { action: params.action } : {}),
    ...(params.entityType ? { entityType: params.entityType } : {}),
    ...(params.entityId ? { entityId: params.entityId } : {}),
    ...(params.actorId ? { actorId: params.actorId } : {}),
    actor: {
      companyId: actor.companyId,
    },
  };

  const skip = (params.page - 1) * params.limit;
  const [total, logs] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: params.limit,
    }),
  ]);

  return {
    items: logs,
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.limit)),
    },
  };
}
