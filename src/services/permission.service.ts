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

export function hasPrismaModel(db: DbClient | PrismaClient, modelName: string): boolean {
  return Boolean((db as unknown as Record<string, unknown>)[modelName]);
}

export function makePermissionKey(departmentId: string, moduleId: string): string {
  return `${departmentId}:${moduleId}`;
}

export function makeBranchPermissionKey(
  branchId: string,
  departmentId: string,
  moduleId: string,
  featureId?: string | null,
): string {
  return `${branchId}:${departmentId}:${moduleId}:${featureId ?? '*'}`;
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

// ============================================================================
// Phase 4: Branch & Feature-Level Permission Resolution
// Company -> Branch -> Department -> Module -> Feature -> Action
// ============================================================================

export interface EffectiveFeaturePermission extends PermissionFlags {
  featureId: string;
  featureCode: string;
  featureName: string;
}

export interface EffectiveBranchDepartmentAccess {
  departmentId: string;
  departmentName: string;
  departmentCode: string | null;
  roles: Array<{
    roleId: string;
    roleName: string;
    roleCode: string | null;
  }>;
  modules: Array<
    EffectiveModulePermission & {
      features: EffectiveFeaturePermission[];
    }
  >;
}

export interface EffectiveBranchAccess {
  branchId: string;
  branchCode: string;
  branchName: string;
  branchType: string;
  isPrimary: boolean;
  isBranchManager: boolean;
  departments: EffectiveBranchDepartmentAccess[];
}

export interface UserBranchEffectiveAccess {
  userId: string;
  companyId: string;
  role: UserRole;
  adminAccessMode: AdminAccessMode;
  isUnrestricted: boolean;
  branches: EffectiveBranchAccess[];
  branchPermissionMap: Map<string, PermissionFlags>;
}

export async function resolveModuleFeature(
  db: DbClient,
  companyId: string,
  moduleId: string,
  ref: { featureId?: string; featureCode?: string },
) {
  if (!hasPrismaModel(db, 'moduleFeature')) {
    return null;
  }
  const repo = (db as PrismaClient).moduleFeature;
  if (ref.featureId) {
    return repo.findFirst({
      where: { id: ref.featureId, companyId, moduleId },
    });
  }
  if (ref.featureCode) {
    return repo.findFirst({
      where: {
        companyId,
        moduleId,
        code: { equals: normalizeModuleCode(ref.featureCode), mode: 'insensitive' },
      },
    });
  }
  return null;
}

export async function getUserBranchEffectiveAccess(
  db: DbClient,
  companyId: string,
  userId: string,
): Promise<UserBranchEffectiveAccess> {
  const prismaClient = db as PrismaClient;
  const user = await prismaClient.user.findFirst({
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
            include: { department: true },
          },
          ...(hasPrismaModel(db, 'employeeBranchAssignment')
            ? {
                branchAssignments: {
                  where: { status: 'ACTIVE' },
                  include: { branch: true },
                },
              }
            : {}),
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

  const branchPermissionMap = new Map<string, PermissionFlags>();

  if (!hasPrismaModel(db, 'branch')) {
    return {
      userId: user.id,
      companyId: user.companyId,
      role: user.role,
      adminAccessMode,
      isUnrestricted,
      branches: [],
      branchPermissionMap,
    };
  }

  if (isUnrestricted) {
    const [activeBranches, activeDepartments, activeModules] = await Promise.all([
      prismaClient.branch.findMany({
        where: { companyId, isActive: true },
        orderBy: { branchCode: 'asc' },
      }),
      prismaClient.department.findMany({
        where: { companyId, isActive: true },
        orderBy: { name: 'asc' },
      }),
      prismaClient.module.findMany({
        where: { companyId, isActive: true },
        include: hasPrismaModel(db, 'moduleFeature')
          ? { features: { where: { isActive: true }, orderBy: { code: 'asc' } } }
          : undefined,
        orderBy: { name: 'asc' },
      }),
    ]);

    const branches: EffectiveBranchAccess[] = activeBranches.map((br) => ({
      branchId: br.id,
      branchCode: br.branchCode,
      branchName: br.name,
      branchType: br.branchType,
      isPrimary: false,
      isBranchManager: Boolean(user.employee && br.branchManagerEmployeeId === user.employee.id),
      departments: activeDepartments.map((dept) => ({
        departmentId: dept.id,
        departmentName: dept.name,
        departmentCode: dept.code,
        roles: [],
        modules: activeModules.map((mod: any) => {
          branchPermissionMap.set(
            makeBranchPermissionKey(br.id, dept.id, mod.id, null),
            { ...FULL_PERMISSION_FLAGS },
          );
          const features: EffectiveFeaturePermission[] = (mod.features ?? []).map((f: any) => {
            branchPermissionMap.set(
              makeBranchPermissionKey(br.id, dept.id, mod.id, f.id),
              { ...FULL_PERMISSION_FLAGS },
            );
            return {
              featureId: f.id,
              featureCode: f.code,
              featureName: f.name,
              ...FULL_PERMISSION_FLAGS,
            };
          });
          return {
            moduleId: mod.id,
            moduleCode: mod.code,
            moduleName: mod.name,
            ...FULL_PERMISSION_FLAGS,
            features,
          };
        }),
      })),
    }));

    return {
      userId: user.id,
      companyId: user.companyId,
      role: user.role,
      adminAccessMode,
      isUnrestricted: true,
      branches,
      branchPermissionMap,
    };
  }

  const [branchRoles, branchGrants] = await Promise.all([
    hasPrismaModel(db, 'branchRoleAssignment')
      ? prismaClient.branchRoleAssignment.findMany({
          where: { userId: user.id, companyId },
          include: {
            branch: true,
            department: true,
            role: {
              include: {
                permissions: {
                  include: {
                    module: true,
                    ...(hasPrismaModel(db, 'moduleFeature') ? { feature: true } : {}),
                  },
                },
              },
            },
          },
        })
      : [],
    hasPrismaModel(db, 'branchPermissionGrant')
      ? prismaClient.branchPermissionGrant.findMany({
          where: { userId: user.id, companyId },
          include: {
            branch: true,
            department: true,
            module: true,
            ...(hasPrismaModel(db, 'moduleFeature') ? { feature: true } : {}),
          },
        })
      : [],
  ]);

  const allowedBranchIds = new Set<string>();
  const primaryBranchIds = new Set<string>();
  const allowedDeptIds = new Set<string>();
  const empBranches = (user.employee as any)?.branchAssignments ?? [];
  for (const eba of empBranches) {
    if (eba.branch?.isActive) {
      allowedBranchIds.add(eba.branchId);
      if (eba.isPrimary) {
        primaryBranchIds.add(eba.branchId);
      }
    }
  }
  if (user.role === UserRole.EMPLOYEE && user.employee) {
    for (const ed of user.employee.employeeDepartments) {
      if (ed.department.isActive) {
        allowedDeptIds.add(ed.departmentId);
      }
    }
  }

  const isBranchAllowed = (branchId: string) =>
    user.role === UserRole.EMPLOYEE ? allowedBranchIds.has(branchId) : true;
  const isDeptAllowed = (departmentId: string) =>
    user.role === UserRole.EMPLOYEE ? allowedDeptIds.has(departmentId) : true;

  type MutableDeptEntry = {
    departmentId: string;
    departmentName: string;
    departmentCode: string | null;
    roles: Map<string, { roleId: string; roleName: string; roleCode: string | null }>;
    modules: Map<
      string,
      EffectiveModulePermission & { featuresMap: Map<string, EffectiveFeaturePermission> }
    >;
  };

  type MutableBranchEntry = {
    branchId: string;
    branchCode: string;
    branchName: string;
    branchType: string;
    isPrimary: boolean;
    isBranchManager: boolean;
    departments: Map<string, MutableDeptEntry>;
  };

  const branchMap = new Map<string, MutableBranchEntry>();

  const ensureBranch = (br: {
    id: string;
    branchCode: string;
    name: string;
    branchType: string;
    branchManagerEmployeeId: string | null;
  }): MutableBranchEntry => {
    let entry = branchMap.get(br.id);
    if (!entry) {
      entry = {
        branchId: br.id,
        branchCode: br.branchCode,
        branchName: br.name,
        branchType: br.branchType,
        isPrimary: primaryBranchIds.has(br.id),
        isBranchManager: Boolean(user.employee && br.branchManagerEmployeeId === user.employee.id),
        departments: new Map(),
      };
      branchMap.set(br.id, entry);
    }
    return entry;
  };

  // Include active employee branch memberships even if no permissions assigned yet
  for (const eba of empBranches) {
    if (eba.branch?.isActive) {
      ensureBranch(eba.branch);
    }
  }

  const ensureDept = (
    branchEntry: MutableBranchEntry,
    dept: { id: string; name: string; code: string | null },
  ): MutableDeptEntry => {
    let dEntry = branchEntry.departments.get(dept.id);
    if (!dEntry) {
      dEntry = {
        departmentId: dept.id,
        departmentName: dept.name,
        departmentCode: dept.code,
        roles: new Map(),
        modules: new Map(),
      };
      branchEntry.departments.set(dept.id, dEntry);
    }
    return dEntry;
  };

  const mergeGrant = (
    branchEntry: MutableBranchEntry,
    deptEntry: MutableDeptEntry,
    mod: { id: string; code: string; name: string },
    feat: { id: string; code: string; name: string } | null | undefined,
    flags: PermissionFlags,
  ) => {
    const permKey = makeBranchPermissionKey(
      branchEntry.branchId,
      deptEntry.departmentId,
      mod.id,
      feat?.id ?? null,
    );
    const merged = mergePermissionFlags(
      branchPermissionMap.get(permKey) ?? EMPTY_PERMISSION_FLAGS,
      flags,
    );
    branchPermissionMap.set(permKey, merged);

    let modEntry = deptEntry.modules.get(mod.id);
    if (!modEntry) {
      modEntry = {
        moduleId: mod.id,
        moduleCode: mod.code,
        moduleName: mod.name,
        ...EMPTY_PERMISSION_FLAGS,
        featuresMap: new Map(),
      };
      deptEntry.modules.set(mod.id, modEntry);
    }

    if (feat) {
      modEntry.featuresMap.set(feat.id, {
        featureId: feat.id,
        featureCode: feat.code,
        featureName: feat.name,
        ...merged,
      });
      // Also reflect whether any feature grants exist in module summary if module-wide isn't set
      const modMerged = mergePermissionFlags(modEntry, merged);
      modEntry.canRead = modMerged.canRead;
      modEntry.canWrite = modMerged.canWrite;
      modEntry.canEdit = modMerged.canEdit;
      modEntry.canDelete = modMerged.canDelete;
      modEntry.canApprove = modMerged.canApprove;
      modEntry.canExport = modMerged.canExport;
    } else {
      const modMerged = mergePermissionFlags(modEntry, merged);
      modEntry.canRead = modMerged.canRead;
      modEntry.canWrite = modMerged.canWrite;
      modEntry.canEdit = modMerged.canEdit;
      modEntry.canDelete = modMerged.canDelete;
      modEntry.canApprove = modMerged.canApprove;
      modEntry.canExport = modMerged.canExport;
    }
  };

  for (const bra of branchRoles as any[]) {
    if (!bra.branch?.isActive || !bra.department?.isActive || !bra.role?.isActive) {
      continue;
    }
    if (!isBranchAllowed(bra.branchId) || !isDeptAllowed(bra.departmentId)) {
      continue;
    }
    if (bra.role.departmentId !== null && bra.role.departmentId !== bra.departmentId) {
      continue;
    }

    const brEntry = ensureBranch(bra.branch);
    const deptEntry = ensureDept(brEntry, bra.department);
    deptEntry.roles.set(bra.role.id, {
      roleId: bra.role.id,
      roleName: bra.role.name,
      roleCode: bra.role.code,
    });

    for (const rp of bra.role.permissions ?? []) {
      if (!rp.module?.isActive) continue;
      if (rp.departmentId !== null && rp.departmentId !== bra.departmentId) continue;
      if (rp.feature && !rp.feature.isActive) continue;

      mergeGrant(brEntry, deptEntry, rp.module, rp.feature, {
        canRead: Boolean(rp.canRead),
        canWrite: Boolean(rp.canWrite),
        canEdit: Boolean(rp.canEdit),
        canDelete: Boolean(rp.canDelete),
        canApprove: Boolean(rp.canApprove),
        canExport: Boolean(rp.canExport),
      });
    }
  }

  for (const bpg of branchGrants as any[]) {
    if (!bpg.branch?.isActive || !bpg.department?.isActive || !bpg.module?.isActive) {
      continue;
    }
    if (bpg.feature && !bpg.feature.isActive) {
      continue;
    }
    if (!isBranchAllowed(bpg.branchId) || !isDeptAllowed(bpg.departmentId)) {
      continue;
    }

    const brEntry = ensureBranch(bpg.branch);
    const deptEntry = ensureDept(brEntry, bpg.department);
    mergeGrant(brEntry, deptEntry, bpg.module, bpg.feature, {
      canRead: Boolean(bpg.canRead),
      canWrite: Boolean(bpg.canWrite),
      canEdit: Boolean(bpg.canEdit),
      canDelete: Boolean(bpg.canDelete),
      canApprove: Boolean(bpg.canApprove),
      canExport: Boolean(bpg.canExport),
    });
  }

  const branches: EffectiveBranchAccess[] = Array.from(branchMap.values())
    .sort((a, b) =>
      a.isPrimary === b.isPrimary
        ? a.branchCode.localeCompare(b.branchCode)
        : a.isPrimary
          ? -1
          : 1,
    )
    .map((br) => ({
      branchId: br.branchId,
      branchCode: br.branchCode,
      branchName: br.branchName,
      branchType: br.branchType,
      isPrimary: br.isPrimary,
      isBranchManager: br.isBranchManager,
      departments: Array.from(br.departments.values())
        .sort((a, b) => a.departmentName.localeCompare(b.departmentName))
        .map((d) => ({
          departmentId: d.departmentId,
          departmentName: d.departmentName,
          departmentCode: d.departmentCode,
          roles: Array.from(d.roles.values()).sort((a, b) => a.roleName.localeCompare(b.roleName)),
          modules: Array.from(d.modules.values())
            .sort((a, b) => a.moduleCode.localeCompare(b.moduleCode))
            .map((m) => ({
              moduleId: m.moduleId,
              moduleCode: m.moduleCode,
              moduleName: m.moduleName,
              canRead: m.canRead,
              canWrite: m.canWrite,
              canEdit: m.canEdit,
              canDelete: m.canDelete,
              canApprove: m.canApprove,
              canExport: m.canExport,
              features: Array.from(m.featuresMap.values()).sort((a, b) =>
                a.featureCode.localeCompare(b.featureCode),
              ),
            })),
        })),
    }));

  return {
    userId: user.id,
    companyId: user.companyId,
    role: user.role,
    adminAccessMode,
    isUnrestricted: false,
    branches,
    branchPermissionMap,
  };
}

export async function checkBranchDepartmentModulePermission(
  db: DbClient,
  companyId: string,
  userId: string,
  params: {
    branchId: string;
    departmentId: string;
    moduleId?: string;
    moduleCode?: string;
    featureId?: string;
    featureCode?: string;
    action: PermissionAction;
  },
): Promise<{
  allowed: boolean;
  reason?: string;
  effective: PermissionFlags;
}> {
  if (!hasPrismaModel(db, 'branch')) {
    return {
      allowed: false,
      reason: 'BRANCH_MODEL_UNAVAILABLE',
      effective: { ...EMPTY_PERMISSION_FLAGS },
    };
  }

  const [branch, department, mod] = await Promise.all([
    (db as PrismaClient).branch.findFirst({
      where: { id: params.branchId, companyId },
      select: { id: true, isActive: true },
    }),
    db.department.findFirst({
      where: { id: params.departmentId, companyId },
      select: { id: true, isActive: true },
    }),
    resolveModule(db, companyId, {
      moduleId: params.moduleId,
      moduleCode: params.moduleCode,
    }),
  ]);

  if (!branch || !branch.isActive) {
    return {
      allowed: false,
      reason: 'BRANCH_NOT_FOUND_OR_INACTIVE',
      effective: { ...EMPTY_PERMISSION_FLAGS },
    };
  }

  if (!department || !department.isActive) {
    return {
      allowed: false,
      reason: 'DEPARTMENT_NOT_FOUND_OR_INACTIVE',
      effective: { ...EMPTY_PERMISSION_FLAGS },
    };
  }

  if (!mod || !mod.isActive) {
    return {
      allowed: false,
      reason: 'MODULE_NOT_FOUND_OR_INACTIVE',
      effective: { ...EMPTY_PERMISSION_FLAGS },
    };
  }

  let featureId: string | null = null;
  if (params.featureId || params.featureCode) {
    const feat = await resolveModuleFeature(db, companyId, mod.id, {
      featureId: params.featureId,
      featureCode: params.featureCode,
    });
    if (!feat || !feat.isActive) {
      return {
        allowed: false,
        reason: 'FEATURE_NOT_FOUND_OR_INACTIVE',
        effective: { ...EMPTY_PERMISSION_FLAGS },
      };
    }
    featureId = feat.id;
  }

  const access = await getUserBranchEffectiveAccess(db, companyId, userId);
  if (access.isUnrestricted) {
    return {
      allowed: true,
      effective: { ...FULL_PERMISSION_FLAGS },
    };
  }

  const moduleWideFlags =
    access.branchPermissionMap.get(
      makeBranchPermissionKey(branch.id, department.id, mod.id, null),
    ) ?? EMPTY_PERMISSION_FLAGS;

  const featureFlags = featureId
    ? access.branchPermissionMap.get(
        makeBranchPermissionKey(branch.id, department.id, mod.id, featureId),
      ) ?? EMPTY_PERMISSION_FLAGS
    : EMPTY_PERMISSION_FLAGS;

  const combined = featureId
    ? mergePermissionFlags(moduleWideFlags, featureFlags)
    : moduleWideFlags;

  const allowed = hasPermissionAction(combined, params.action);
  return {
    allowed,
    ...(allowed ? {} : { reason: 'INSUFFICIENT_BRANCH_PERMISSION' }),
    effective: combined,
  };
}

export async function assertBranchDepartmentModulePermission(
  db: DbClient,
  actor: AuthContext,
  params: {
    branchId: string;
    departmentId: string;
    moduleId?: string;
    moduleCode?: string;
    featureId?: string;
    featureCode?: string;
    action: PermissionAction;
  },
): Promise<void> {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }

  const result = await checkBranchDepartmentModulePermission(
    db,
    actor.companyId,
    actor.userId,
    params,
  );
  if (!result.allowed) {
    throw new ForbiddenError(
      `Missing ${params.action} permission for module ${params.moduleCode ?? params.moduleId} in this branch and department`,
      'INSUFFICIENT_PERMISSION',
    );
  }
}

export async function getAuthorizedBranchIdsForModuleAction(
  db: DbClient,
  actor: AuthContext,
  moduleCode: string,
  action: PermissionAction,
  featureCode?: string,
): Promise<string[] | null> {
  if (hasFullCompanyAuthority(actor)) {
    return null;
  }

  if (!hasPrismaModel(db, 'branch')) {
    return [];
  }

  const mod = await resolveModule(db, actor.companyId, { moduleCode });
  if (!mod || !mod.isActive) {
    return [];
  }

  let featureId: string | null = null;
  if (featureCode) {
    const feat = await resolveModuleFeature(db, actor.companyId, mod.id, { featureCode });
    if (!feat || !feat.isActive) {
      return [];
    }
    featureId = feat.id;
  }

  const access = await getUserBranchEffectiveAccess(db, actor.companyId, actor.userId);
  const authorizedBranchIds: string[] = [];

  for (const br of access.branches) {
    let branchAllowed = false;
    for (const dept of br.departments) {
      const moduleWideFlags =
        access.branchPermissionMap.get(
          makeBranchPermissionKey(br.branchId, dept.departmentId, mod.id, null),
        ) ?? EMPTY_PERMISSION_FLAGS;
      const featFlags = featureId
        ? access.branchPermissionMap.get(
            makeBranchPermissionKey(br.branchId, dept.departmentId, mod.id, featureId),
          ) ?? EMPTY_PERMISSION_FLAGS
        : EMPTY_PERMISSION_FLAGS;

      const combined = featureId
        ? mergePermissionFlags(moduleWideFlags, featFlags)
        : moduleWideFlags;

      if (hasPermissionAction(combined, action)) {
        branchAllowed = true;
        break;
      }
    }
    if (branchAllowed) {
      authorizedBranchIds.push(br.branchId);
    }
  }

  return authorizedBranchIds;
}

export async function assertActorHasBranchModulePermission(
  db: DbClient,
  actor: AuthContext,
  moduleCode: string,
  action: PermissionAction,
  candidateBranchIds?: string[],
  featureCode?: string,
): Promise<string[] | null> {
  const authorizedBranchIds = await getAuthorizedBranchIdsForModuleAction(
    db,
    actor,
    moduleCode,
    action,
    featureCode,
  );

  if (authorizedBranchIds === null) {
    return null;
  }

  if (candidateBranchIds) {
    const allowedSet = new Set(authorizedBranchIds);
    const hasOverlap = candidateBranchIds.some((id) => allowedSet.has(id));
    if (!hasOverlap) {
      throw new ForbiddenError(
        `Missing ${action} permission for module ${moduleCode}${featureCode ? ` (${featureCode})` : ''} in the target branch(es)`,
        'INSUFFICIENT_PERMISSION',
      );
    }
    return authorizedBranchIds;
  }

  if (authorizedBranchIds.length === 0) {
    throw new ForbiddenError(
      `Missing ${action} permission for module ${moduleCode}${featureCode ? ` (${featureCode})` : ''}`,
      'INSUFFICIENT_PERMISSION',
    );
  }

  return authorizedBranchIds;
}

/**
 * Helper for HR & ERP services: resolves whether the actor is restricted to specific branches
 * (because they have branch-level permissions/roles/assignments) vs legacy department-only scope.
 * Returns:
 * - `null` if actor has full company authority (`SUPER_ADMIN` or `FULL` `ADMIN`)
 * - `{ mode: 'BRANCH', branchIds }` if actor has branch-specific access configuration or `requestedBranchId` is specified
 * - `{ mode: 'DEPARTMENT', departmentIds }` if actor has no branch-specific configuration and no `requestedBranchId`
 */
export async function resolveActorBranchOrDepartmentScope(
  db: DbClient,
  actor: AuthContext,
  params: {
    moduleCode: string;
    action: PermissionAction;
    featureCode?: string;
    requestedBranchId?: string;
    requestedDepartmentId?: string;
    candidateBranchIds?: string[];
    candidateDepartmentIds?: string[];
  },
): Promise<{
  branchIds: string[] | null;
  departmentIds: string[] | null;
}> {
  if (hasFullCompanyAuthority(actor)) {
    return {
      branchIds: params.requestedBranchId ? [params.requestedBranchId] : null,
      departmentIds: params.requestedDepartmentId ? [params.requestedDepartmentId] : null,
    };
  }

  const hasBranchModels =
    hasPrismaModel(db, 'branch') &&
    hasPrismaModel(db, 'branchRoleAssignment') &&
    hasPrismaModel(db, 'branchPermissionGrant');

  if (params.requestedBranchId) {
    if (!hasBranchModels) {
      throw new ForbiddenError('Branch authorization is not available', 'INSUFFICIENT_PERMISSION');
    }
    const branch = await (db as PrismaClient).branch.findFirst({
      where: { id: params.requestedBranchId, companyId: actor.companyId },
      select: { id: true, isActive: true },
    });
    if (!branch) {
      throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
    }

    if (params.requestedDepartmentId) {
      await assertBranchDepartmentModulePermission(db, actor, {
        branchId: params.requestedBranchId,
        departmentId: params.requestedDepartmentId,
        moduleCode: params.moduleCode,
        featureCode: params.featureCode,
        action: params.action,
      });
      return {
        branchIds: [params.requestedBranchId],
        departmentIds: [params.requestedDepartmentId],
      };
    }

    const authorizedBranchIds = await assertActorHasBranchModulePermission(
      db,
      actor,
      params.moduleCode,
      params.action,
      [params.requestedBranchId],
      params.featureCode,
    );
    return {
      branchIds: [params.requestedBranchId],
      departmentIds: authorizedBranchIds ? null : null,
    };
  }

  // Check if actor has any branch-level roles or permission grants in this company
  if (hasBranchModels) {
    const prismaClient = db as PrismaClient;
    const [branchRoleCount, branchGrantCount] = await Promise.all([
      prismaClient.branchRoleAssignment.count({
        where: { userId: actor.userId, companyId: actor.companyId },
      }),
      prismaClient.branchPermissionGrant.count({
        where: { userId: actor.userId, companyId: actor.companyId },
      }),
    ]);

    if (branchRoleCount > 0 || branchGrantCount > 0) {
      const authorizedBranchIds = await assertActorHasBranchModulePermission(
        db,
        actor,
        params.moduleCode,
        params.action,
        params.candidateBranchIds,
        params.featureCode,
      );
      return {
        branchIds: authorizedBranchIds,
        departmentIds: params.requestedDepartmentId ? [params.requestedDepartmentId] : null,
      };
    }
  }

  // Fallback to legacy department-level RBAC for Phase 2/3 users without branch-level grants
  if (params.requestedDepartmentId) {
    await assertDepartmentModulePermission(db, actor, {
      departmentId: params.requestedDepartmentId,
      moduleCode: params.moduleCode,
      action: params.action,
    });
    return {
      branchIds: null,
      departmentIds: [params.requestedDepartmentId],
    };
  }

  const departmentIds = await assertActorHasModulePermissionInAnyDepartment(
    db,
    actor,
    params.moduleCode,
    params.action,
    params.candidateDepartmentIds,
  );
  return {
    branchIds: null,
    departmentIds,
  };
}
