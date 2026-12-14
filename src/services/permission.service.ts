import { AdminAccessMode, Prisma, PrismaClient, UserRole } from '@prisma/client';
import { AuthContext } from '../middleware/auth.middleware';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors';
import { DbClient } from './audit.service';

export type PermissionAction = 'READ' | 'WRITE' | 'EDIT' | 'DELETE' | 'APPROVE' | 'EXPORT';

export interface PermissionFlags {
  canRead: boolean;
  canWrite: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canApprove: boolean;
  canExport: boolean;
}

export interface DepartmentModuleGrant extends PermissionFlags {
  departmentId: string;
  moduleId: string;
}

export interface EffectiveModulePermission extends PermissionFlags {
  moduleId: string;
  moduleCode: string;
  moduleName: string;
}

export interface EffectiveDepartmentAccess {
  departmentId: string;
  departmentName: string;
  departmentCode: string | null;
  isPrimary: boolean;
  roles: Array<{
    roleId: string;
    roleName: string;
    roleCode: string | null;
  }>;
  modules: EffectiveModulePermission[];
}

export interface UserEffectiveAccess {
  userId: string;
  companyId: string;
  role: UserRole;
  adminAccessMode: AdminAccessMode;
  isUnrestricted: boolean;
  departments: EffectiveDepartmentAccess[];
  permissionMap: Map<string, PermissionFlags>;
}

export const EMPTY_PERMISSION_FLAGS: PermissionFlags = {
  canRead: false,
  canWrite: false,
  canEdit: false,
  canDelete: false,
  canApprove: false,
  canExport: false,
};

export const FULL_PERMISSION_FLAGS: PermissionFlags = {
  canRead: true,
  canWrite: true,
  canEdit: true,
  canDelete: true,
  canApprove: true,
  canExport: true,
};

export function hasFullCompanyAuthority(actor: AuthContext): boolean {
  return (
    actor.role === UserRole.SUPER_ADMIN ||
    (actor.role === UserRole.ADMIN && actor.adminAccessMode === AdminAccessMode.FULL)
  );
}

export function mergePermissionFlags(a: PermissionFlags, b: PermissionFlags): PermissionFlags {
  return {
    canRead: Boolean(a.canRead) || Boolean(b.canRead),
    canWrite: Boolean(a.canWrite) || Boolean(b.canWrite),
    canEdit: Boolean(a.canEdit) || Boolean(b.canEdit),
    canDelete: Boolean(a.canDelete) || Boolean(b.canDelete),
    canApprove: Boolean(a.canApprove) || Boolean(b.canApprove),
    canExport: Boolean(a.canExport) || Boolean(b.canExport),
  };
}

export function hasAnyPermissionFlag(flags: PermissionFlags): boolean {
  return (
    flags.canRead ||
    flags.canWrite ||
    flags.canEdit ||
    flags.canDelete ||
    flags.canApprove ||
    flags.canExport
  );
}

export function hasPermissionAction(flags: PermissionFlags, action: PermissionAction): boolean {
  switch (action) {
    case 'READ':
      return Boolean(flags.canRead);
    case 'WRITE':
      return Boolean(flags.canWrite);
    case 'EDIT':
      return Boolean(flags.canEdit);
    case 'DELETE':
      return Boolean(flags.canDelete);
    case 'APPROVE':
      return Boolean(flags.canApprove);
    case 'EXPORT':
      return Boolean(flags.canExport);
  }
}

export function isSubsetPermission(
  requested: PermissionFlags,
  allowed: PermissionFlags,
): boolean {
  return (
    (!requested.canRead || Boolean(allowed.canRead)) &&
    (!requested.canWrite || Boolean(allowed.canWrite)) &&
    (!requested.canEdit || Boolean(allowed.canEdit)) &&
    (!requested.canDelete || Boolean(allowed.canDelete)) &&
    (!requested.canApprove || Boolean(allowed.canApprove)) &&
    (!requested.canExport || Boolean(allowed.canExport))
  );
}

function makePermissionKey(departmentId: string, moduleId: string): string {
  return `${departmentId}:${moduleId}`;
}

export function normalizeModuleCode(code: string): string {
  return code.trim().toUpperCase();
}

export async function resolveModule(
  db: DbClient,
  companyId: string,
  ref: { moduleId?: string; moduleCode?: string },
) {
  if (ref.moduleId) {
    return db.module.findFirst({
      where: { id: ref.moduleId, companyId },
    });
  }
  if (ref.moduleCode) {
    return db.module.findFirst({
      where: {
        companyId,
        code: { equals: normalizeModuleCode(ref.moduleCode), mode: 'insensitive' },
      },
    });
  }
  return null;
}

export async function getUserEffectiveAccess(
  db: DbClient,
  companyId: string,
  userId: string,
): Promise<UserEffectiveAccess> {
  const user = await db.user.findFirst({
    where: { id: userId, companyId },
    select: {
      id: true,
      companyId: true,
      role: true,
      adminAccessMode: true,
      isActive: true,
      employee: {
        select: {
          id: true,
          departmentId: true,
          employeeDepartments: {
            include: {
              department: true,
            },
          },
        },
      },
    },
  });

  if (!user) {
    throw new NotFoundError('User not found', 'USER_NOT_FOUND');
  }

  const adminAccessMode = user.adminAccessMode ?? AdminAccessMode.FULL;
  const isUnrestricted =
    user.role === UserRole.SUPER_ADMIN ||
    (user.role === UserRole.ADMIN && adminAccessMode === AdminAccessMode.FULL);

  const permissionMap = new Map<string, PermissionFlags>();

  if (isUnrestricted) {
    const [activeDepartments, activeModules] = await Promise.all([
      db.department.findMany({
        where: { companyId, isActive: true },
        orderBy: { name: 'asc' },
      }),
      db.module.findMany({
        where: { companyId, isActive: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    const departments: EffectiveDepartmentAccess[] = activeDepartments.map((dept) => ({
      departmentId: dept.id,
      departmentName: dept.name,
      departmentCode: dept.code,
      isPrimary: false,
      roles: [],
      modules: activeModules.map((mod) => {
        permissionMap.set(makePermissionKey(dept.id, mod.id), { ...FULL_PERMISSION_FLAGS });
        return {
          moduleId: mod.id,
          moduleCode: mod.code,
          moduleName: mod.name,
          ...FULL_PERMISSION_FLAGS,
        };
      }),
    }));

    return {
      userId: user.id,
      companyId: user.companyId,
      role: user.role,
      adminAccessMode,
      isUnrestricted: true,
      departments,
      permissionMap,
    };
  }

  const [deptRoles, directPerms] = await Promise.all([
    db.userDepartmentRole.findMany({
      where: { userId: user.id, companyId },
      include: {
        department: true,
        role: {
          include: {
            permissions: {
              include: {
                module: true,
              },
            },
          },
        },
      },
    }),
    db.userDepartmentPermission.findMany({
      where: { userId: user.id, companyId },
      include: {
        department: true,
        module: true,
      },
    }),
  ]);

  const allowedEmployeeDeptIds = new Set<string>();
  const primaryDeptId = user.employee?.departmentId ?? null;
  const departmentMetaMap = new Map<
    string,
    {
      departmentId: string;
      departmentName: string;
      departmentCode: string | null;
      isPrimary: boolean;
      roles: Map<string, { roleId: string; roleName: string; roleCode: string | null }>;
      modules: Map<string, EffectiveModulePermission>;
    }
  >();

  const ensureDeptEntry = (dept: { id: string; name: string; code: string | null }) => {
    let entry = departmentMetaMap.get(dept.id);
    if (!entry) {
      entry = {
        departmentId: dept.id,
        departmentName: dept.name,
        departmentCode: dept.code,
        isPrimary: primaryDeptId === dept.id,
        roles: new Map(),
        modules: new Map(),
      };
      departmentMetaMap.set(dept.id, entry);
    }
    return entry;
  };

  if (user.role === UserRole.EMPLOYEE && user.employee) {
    for (const ed of user.employee.employeeDepartments) {
      if (ed.department.isActive) {
        allowedEmployeeDeptIds.add(ed.departmentId);
        const entry = ensureDeptEntry(ed.department);
        if (ed.isPrimary) {
          entry.isPrimary = true;
        }
      }
    }
  }

  const isDepartmentAllowedForUser = (departmentId: string): boolean => {
    if (user.role === UserRole.EMPLOYEE) {
      return allowedEmployeeDeptIds.has(departmentId);
    }
    return true;
  };

  const mergeModuleEntry = (
    deptEntry: ReturnType<typeof ensureDeptEntry>,
    mod: { id: string; code: string; name: string },
    flags: PermissionFlags,
  ) => {
    const key = makePermissionKey(deptEntry.departmentId, mod.id);
    const merged = mergePermissionFlags(
      permissionMap.get(key) ?? EMPTY_PERMISSION_FLAGS,
      flags,
    );
    permissionMap.set(key, merged);
    deptEntry.modules.set(mod.id, {
      moduleId: mod.id,
      moduleCode: mod.code,
      moduleName: mod.name,
      ...merged,
    });
  };

  for (const udr of deptRoles) {
    if (!udr.department.isActive || !udr.role.isActive) {
      continue;
    }
    if (!isDepartmentAllowedForUser(udr.departmentId)) {
      continue;
    }
    if (udr.role.departmentId !== null && udr.role.departmentId !== udr.departmentId) {
      continue;
    }

    const deptEntry = ensureDeptEntry(udr.department);
    deptEntry.roles.set(udr.role.id, {
      roleId: udr.role.id,
      roleName: udr.role.name,
      roleCode: udr.role.code,
    });

    for (const rp of udr.role.permissions) {
      if (!rp.module.isActive) {
        continue;
      }
      if (rp.departmentId !== null && rp.departmentId !== udr.departmentId) {
        continue;
      }
      mergeModuleEntry(deptEntry, rp.module, {
        canRead: Boolean(rp.canRead),
        canWrite: Boolean(rp.canWrite),
        canEdit: Boolean(rp.canEdit),
        canDelete: Boolean(rp.canDelete),
        canApprove: Boolean((rp as { canApprove?: boolean }).canApprove),
        canExport: Boolean((rp as { canExport?: boolean }).canExport),
      });
    }
  }

  for (const udp of directPerms) {
    if (!udp.department.isActive || !udp.module.isActive) {
      continue;
    }
    if (!isDepartmentAllowedForUser(udp.departmentId)) {
      continue;
    }

    const deptEntry = ensureDeptEntry(udp.department);
    mergeModuleEntry(deptEntry, udp.module, {
      canRead: Boolean(udp.canRead),
      canWrite: Boolean(udp.canWrite),
      canEdit: Boolean(udp.canEdit),
      canDelete: Boolean(udp.canDelete),
      canApprove: Boolean((udp as { canApprove?: boolean }).canApprove),
      canExport: Boolean((udp as { canExport?: boolean }).canExport),
    });
  }

  const departments: EffectiveDepartmentAccess[] = Array.from(departmentMetaMap.values())
    .sort((a, b) => a.departmentName.localeCompare(b.departmentName))
    .map((entry) => ({
      departmentId: entry.departmentId,
      departmentName: entry.departmentName,
      departmentCode: entry.departmentCode,
      isPrimary: entry.isPrimary,
      roles: Array.from(entry.roles.values()).sort((a, b) =>
        a.roleName.localeCompare(b.roleName),
      ),
      modules: Array.from(entry.modules.values()).sort((a, b) =>
        a.moduleCode.localeCompare(b.moduleCode),
      ),
    }));

  return {
    userId: user.id,
    companyId: user.companyId,
    role: user.role,
    adminAccessMode,
    isUnrestricted: false,
    departments,
    permissionMap,
  };
}

export async function checkDepartmentModulePermission(
  db: DbClient,
  companyId: string,
  userId: string,
  params: {
    departmentId: string;
    moduleId?: string;
    moduleCode?: string;
    action: PermissionAction;
  },
): Promise<{
  allowed: boolean;
  reason?: string;
  effective: PermissionFlags;
  department: { id: string; name: string; code: string | null } | null;
  module: { id: string; code: string; name: string } | null;
}> {
  const [department, mod] = await Promise.all([
    db.department.findFirst({
      where: { id: params.departmentId, companyId },
      select: { id: true, name: true, code: true, isActive: true },
    }),
    resolveModule(db, companyId, {
      moduleId: params.moduleId,
      moduleCode: params.moduleCode,
    }),
  ]);

  if (!department || !department.isActive) {
    return {
      allowed: false,
      reason: 'DEPARTMENT_NOT_FOUND_OR_INACTIVE',
      effective: { ...EMPTY_PERMISSION_FLAGS },
      department: department
        ? { id: department.id, name: department.name, code: department.code }
        : null,
      module: mod ? { id: mod.id, code: mod.code, name: mod.name } : null,
    };
  }

  if (!mod || !mod.isActive) {
    return {
      allowed: false,
      reason: 'MODULE_NOT_FOUND_OR_INACTIVE',
      effective: { ...EMPTY_PERMISSION_FLAGS },
      department: { id: department.id, name: department.name, code: department.code },
      module: mod ? { id: mod.id, code: mod.code, name: mod.name } : null,
    };
  }

  const access = await getUserEffectiveAccess(db, companyId, userId);
  if (access.isUnrestricted) {
    return {
      allowed: true,
      effective: { ...FULL_PERMISSION_FLAGS },
      department: { id: department.id, name: department.name, code: department.code },
      module: { id: mod.id, code: mod.code, name: mod.name },
    };
  }

  const flags =
    access.permissionMap.get(makePermissionKey(department.id, mod.id)) ??
    EMPTY_PERMISSION_FLAGS;
  const allowed = hasPermissionAction(flags, params.action);

  return {
    allowed,
    ...(allowed ? {} : { reason: 'INSUFFICIENT_PERMISSION' }),
    effective: { ...flags },
    department: { id: department.id, name: department.name, code: department.code },
    module: { id: mod.id, code: mod.code, name: mod.name },
  };
}

export async function assertDepartmentModulePermission(
  db: DbClient,
  actor: AuthContext,
  params: {
    departmentId: string;
    moduleId?: string;
    moduleCode?: string;
    action: PermissionAction;
  },
): Promise<void> {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }

  const result = await checkDepartmentModulePermission(db, actor.companyId, actor.userId, params);
  if (!result.allowed) {
    throw new ForbiddenError(
      `Missing ${params.action} permission for module ${params.moduleCode ?? params.moduleId} in this department`,
      'INSUFFICIENT_PERMISSION',
    );
  }
}

export async function getAuthorizedDepartmentIdsForModuleAction(
  db: DbClient,
  actor: AuthContext,
  moduleCode: string,
  action: PermissionAction,
): Promise<string[] | null> {
  if (hasFullCompanyAuthority(actor)) {
    return null;
  }

  const mod = await resolveModule(db, actor.companyId, { moduleCode });
  if (!mod || !mod.isActive) {
    return [];
  }

  const access = await getUserEffectiveAccess(db, actor.companyId, actor.userId);
  const authorizedDeptIds: string[] = [];

  for (const dept of access.departments) {
    const flags = access.permissionMap.get(makePermissionKey(dept.departmentId, mod.id));
    if (flags && hasPermissionAction(flags, action)) {
      authorizedDeptIds.push(dept.departmentId);
    }
  }

  return authorizedDeptIds;
}

export async function assertActorHasModulePermissionInAnyDepartment(
  db: DbClient,
  actor: AuthContext,
  moduleCode: string,
  action: PermissionAction,
  candidateDepartmentIds?: string[],
): Promise<string[] | null> {
  const authorizedDeptIds = await getAuthorizedDepartmentIdsForModuleAction(
    db,
    actor,
    moduleCode,
    action,
  );

  if (authorizedDeptIds === null) {
    return null;
  }

  if (candidateDepartmentIds) {
    const allowedSet = new Set(authorizedDeptIds);
    const hasOverlap = candidateDepartmentIds.some((id) => allowedSet.has(id));
    if (!hasOverlap) {
      throw new ForbiddenError(
        `Missing ${action} permission for module ${moduleCode} in the target department(s)`,
        'INSUFFICIENT_PERMISSION',
      );
    }
    return authorizedDeptIds;
  }

  if (authorizedDeptIds.length === 0) {
    throw new ForbiddenError(
      `Missing ${action} permission for module ${moduleCode}`,
      'INSUFFICIENT_PERMISSION',
    );
  }

  return authorizedDeptIds;
}

export function assertCanManageTargetUserAccess(
  actor: AuthContext,
  targetUser: { id: string; role: UserRole },
): void {
  if (actor.role === UserRole.SUPER_ADMIN) {
    return;
  }

  if (targetUser.id === actor.userId) {
    throw new ForbiddenError(
      'You cannot modify your own roles or access permissions',
      'SELF_ESCALATION_DENIED',
    );
  }

  if (targetUser.role !== UserRole.EMPLOYEE) {
    throw new ForbiddenError(
      'Only Super Admin can manage Admin or Super Admin roles and permissions',
      'INSUFFICIENT_ROLE',
    );
  }
}

export async function assertActorCanGrantPermissions(
  db: DbClient,
  actor: AuthContext,
  grants: DepartmentModuleGrant[],
): Promise<void> {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }

  if (actor.role === UserRole.EMPLOYEE) {
    await assertActorHasModulePermissionInAnyDepartment(db, actor, 'ROLES', 'EDIT');
  }

  const actorAccess = await getUserEffectiveAccess(db, actor.companyId, actor.userId);

  for (const grant of grants) {
    if (!hasAnyPermissionFlag(grant)) {
      continue;
    }

    const actorFlags =
      actorAccess.permissionMap.get(makePermissionKey(grant.departmentId, grant.moduleId)) ??
      EMPTY_PERMISSION_FLAGS;

    if (!isSubsetPermission(grant, actorFlags)) {
      throw new ForbiddenError(
        'Cannot grant or manage permissions higher than your own authority',
        'PRIVILEGE_ESCALATION_DENIED',
      );
    }
  }
}

export async function assertActorHasDepartmentAuthority(
  db: DbClient,
  actor: AuthContext,
  departmentId: string,
): Promise<void> {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }

  const access = await getUserEffectiveAccess(db, actor.companyId, actor.userId);
  const hasDept = access.departments.some(
    (d) =>
      d.departmentId === departmentId &&
      (d.modules.some((m) => hasAnyPermissionFlag(m)) || d.roles.length > 0),
  );

  if (!hasDept) {
    throw new ForbiddenError(
      'You do not have authority in the specified department',
      'DEPARTMENT_ACCESS_DENIED',
    );
  }
}

export async function expandRoleGrantsForDepartment(
  db: DbClient,
  companyId: string,
  roleId: string,
  departmentId: string,
): Promise<DepartmentModuleGrant[]> {
  const role = await db.role.findFirst({
    where: { id: roleId, companyId },
    include: {
      permissions: true,
    },
  });

  if (!role) {
    throw new NotFoundError('Role not found', 'ROLE_NOT_FOUND');
  }

  if (!role.isActive) {
    throw new ValidationError('Cannot assign an inactive role', 'INACTIVE_ROLE');
  }

  if (role.departmentId !== null && role.departmentId !== departmentId) {
    throw new ValidationError(
      'This role is scoped to a different department and cannot be assigned here',
      'ROLE_DEPARTMENT_MISMATCH',
    );
  }

  return role.permissions
    .filter((rp) => rp.departmentId === null || rp.departmentId === departmentId)
    .map((rp) => ({
      departmentId,
      moduleId: rp.moduleId,
      canRead: Boolean(rp.canRead),
      canWrite: Boolean(rp.canWrite),
      canEdit: Boolean(rp.canEdit),
      canDelete: Boolean(rp.canDelete),
      canApprove: Boolean((rp as { canApprove?: boolean }).canApprove),
      canExport: Boolean((rp as { canExport?: boolean }).canExport),
    }));
}

export async function assertActorCanManageRoleObject(
  db: DbClient,
  actor: AuthContext,
  role: {
    id: string;
    departmentId: string | null;
    permissions: Array<{
      departmentId: string | null;
      moduleId: string;
      canRead: boolean;
      canWrite: boolean;
      canEdit: boolean;
      canDelete: boolean;
      canApprove?: boolean;
      canExport?: boolean;
    }>;
  },
): Promise<void> {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }

  if (actor.role === UserRole.EMPLOYEE) {
    await assertActorHasModulePermissionInAnyDepartment(db, actor, 'ROLES', 'EDIT');
  }

  const grants: DepartmentModuleGrant[] = [];
  for (const rp of role.permissions) {
    const resolvedDeptId = rp.departmentId ?? role.departmentId;
    if (!resolvedDeptId) {
      throw new ForbiddenError(
        'Scoped Admins cannot manage company-wide un-scoped role permissions',
        'PRIVILEGE_ESCALATION_DENIED',
      );
    }
    grants.push({
      departmentId: resolvedDeptId,
      moduleId: rp.moduleId,
      canRead: Boolean(rp.canRead),
      canWrite: Boolean(rp.canWrite),
      canEdit: Boolean(rp.canEdit),
      canDelete: Boolean(rp.canDelete),
      canApprove: Boolean(rp.canApprove),
      canExport: Boolean(rp.canExport),
    });
  }

  if (grants.length === 0) {
    if (!role.departmentId) {
      throw new ForbiddenError(
        'Scoped Admins can only manage roles scoped to their authorized departments',
        'DEPARTMENT_ACCESS_DENIED',
      );
    }
    await assertActorHasDepartmentAuthority(db, actor, role.departmentId);
    return;
  }

  await assertActorCanGrantPermissions(db, actor, grants);
}

export async function verifyPermissionsCheckService(
  prisma: PrismaClient,
  actor: AuthContext,
  input: {
    userId?: string;
    departmentId: string;
    moduleId?: string;
    moduleCode?: string;
    action: PermissionAction;
  },
) {
  const targetUserId = input.userId ?? actor.userId;

  if (targetUserId !== actor.userId) {
    if (!hasFullCompanyAuthority(actor)) {
      await assertActorHasDepartmentAuthority(prisma, actor, input.departmentId);
    }
  }

  return checkDepartmentModulePermission(prisma, actor.companyId, targetUserId, {
    departmentId: input.departmentId,
    moduleId: input.moduleId,
    moduleCode: input.moduleCode,
    action: input.action,
  });
}
