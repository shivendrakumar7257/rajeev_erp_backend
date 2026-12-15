import {
  Department,
  Employee,
  EmployeeDepartment,
  Prisma,
  PrismaClient,
  Role,
  User,
  UserDepartmentRole,
  UserRole,
} from '@prisma/client';
import { getEnv } from '../config/env';
import { AuthContext } from '../middleware/auth.middleware';
import { generateTemporaryPassword, hashPassword } from '../utils/crypto';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../utils/errors';
import { removeStoredPhotoSafe } from '../utils/upload';
import { CreateEmployeeInput, UpdateEmployeeInput } from '../utils/validation';
import { recordAuditLog, RequestContext } from './audit.service';
import { EmailSender } from './email.service';
import { buildEmployeeWelcomeEmail, buildPasswordResetEmail } from './email-templates';
import {
  assertActorHasModulePermissionInAnyDepartment,
  assertDepartmentModulePermission,
  hasFullCompanyAuthority,
  hasPrismaModel,
  resolveActorBranchOrDepartmentScope,
} from './permission.service';
import { buildEmployeeCredentialsSms, buildPasswordResetSms, SmsSender } from './sms.service';
import { extractManagedStorageKey, storageService } from './storage.service';

export interface EmployeeDepartmentRoleSummary {
  id: string;
  name: string;
  code: string | null;
}

export interface EmployeeDepartmentAssignmentSummary {
  id: string;
  name: string;
  code: string | null;
  isActive: boolean;
  isPrimary: boolean;
  roles: EmployeeDepartmentRoleSummary[];
}

export interface EmployeeBranchAssignmentSummary {
  id: string;
  branchCode: string;
  name: string;
  branchType: string;
  city: string;
  state: string;
  isActive: boolean;
  isPrimary: boolean;
}

export interface EmployeeSummary {
  id: string;
  employeeId: string;
  userId: string;
  companyId: string;
  name: string;
  email: string;
  phoneNumber: string;
  address: string | null;
  designationId?: string | null;
  designation: string;
  bloodGroup: string;
  photoUrl: string | null;
  joiningDate: Date;
  reportingManagerId?: string | null;
  department: {
    id: string;
    name: string;
    code: string | null;
    isActive: boolean;
  };
  departments: EmployeeDepartmentAssignmentSummary[];
  primaryBranch?: EmployeeBranchAssignmentSummary | null;
  branches?: EmployeeBranchAssignmentSummary[];
  isActive: boolean;
  mustChangePassword: boolean;
  mfaEnabled: boolean;
  lastLoginAt: Date | null;
  createdById: string | null;
  updatedById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListEmployeesParams {
  page: number;
  limit: number;
  search?: string;
  departmentId?: string;
  branchId?: string;
  isActive?: boolean;
  designation?: string;
  bloodGroup?: string;
  joiningFrom?: Date;
  joiningTo?: Date;
}

type EmployeeWithRelations = Employee & {
  user: User & {
    departmentRoles?: Array<UserDepartmentRole & { role: Role }>;
  };
  department: Department;
  employeeDepartments?: Array<EmployeeDepartment & { department: Department }>;
  branchAssignments?: Array<{
    isPrimary: boolean;
    status: string;
    branch?: {
      id: string;
      branchCode: string;
      name: string;
      branchType: string;
      city: string;
      state: string;
      isActive: boolean;
    };
  }>;
};

const employeeInclude = {
  user: {
    include: {
      departmentRoles: {
        include: {
          role: true,
        },
      },
    },
  },
  department: true,
  employeeDepartments: {
    include: {
      department: true,
    },
  },
  branchAssignments: {
    where: { status: 'ACTIVE' as const },
    include: {
      branch: {
        select: {
          id: true,
          branchCode: true,
          name: true,
          branchType: true,
          city: true,
          state: true,
          isActive: true,
        },
      },
    },
  },
} satisfies Prisma.EmployeeInclude;

function buildEmployeeInclude(db: PrismaClient | Prisma.TransactionClient): typeof employeeInclude {
  return {
    user: {
      include: {
        departmentRoles: {
          include: {
            role: true,
          },
        },
      },
    },
    department: true,
    employeeDepartments: {
      include: {
        department: true,
      },
    },
    ...(hasPrismaModel(db, 'employeeBranchAssignment')
      ? { branchAssignments: employeeInclude.branchAssignments }
      : {}),
  } as typeof employeeInclude;
}

export function formatEmployeeCode(sequenceNumber: number): string {
  return `EMP-${String(sequenceNumber).padStart(4, '0')}`;
}

export function toEmployeeSummary(record: EmployeeWithRelations): EmployeeSummary {
  const deptRolesByDept = new Map<string, EmployeeDepartmentRoleSummary[]>();
  for (const udr of record.user.departmentRoles ?? []) {
    if (!udr.role.isActive) continue;
    const list = deptRolesByDept.get(udr.departmentId) ?? [];
    list.push({
      id: udr.role.id,
      name: udr.role.name,
      code: udr.role.code,
    });
    deptRolesByDept.set(udr.departmentId, list);
  }

  const assignedDepartments: EmployeeDepartmentAssignmentSummary[] =
    record.employeeDepartments && record.employeeDepartments.length > 0
      ? record.employeeDepartments.map((ed) => ({
          id: ed.department.id,
          name: ed.department.name,
          code: ed.department.code,
          isActive: ed.department.isActive,
          isPrimary: ed.isPrimary,
          roles: (deptRolesByDept.get(ed.departmentId) ?? []).sort((a, b) =>
            a.name.localeCompare(b.name),
          ),
        }))
      : [
          {
            id: record.department.id,
            name: record.department.name,
            code: record.department.code,
            isActive: record.department.isActive,
            isPrimary: true,
            roles: (deptRolesByDept.get(record.department.id) ?? []).sort((a, b) =>
              a.name.localeCompare(b.name),
            ),
          },
        ];

  const assignedBranches: EmployeeBranchAssignmentSummary[] = (record.branchAssignments ?? [])
    .filter((ba) => Boolean(ba.branch))
    .map((ba) => ({
      id: ba.branch!.id,
      branchCode: ba.branch!.branchCode,
      name: ba.branch!.name,
      branchType: ba.branch!.branchType,
      city: ba.branch!.city,
      state: ba.branch!.state,
      isActive: ba.branch!.isActive,
      isPrimary: ba.isPrimary,
    }))
    .sort((a, b) =>
      a.isPrimary === b.isPrimary ? a.branchCode.localeCompare(b.branchCode) : a.isPrimary ? -1 : 1,
    );
  const primaryBranch = assignedBranches.find((b) => b.isPrimary) ?? assignedBranches[0] ?? null;

  return {
    id: record.id,
    employeeId: record.employeeCode,
    userId: record.userId,
    companyId: record.companyId,
    name: record.user.name,
    email: record.user.email,
    phoneNumber: record.user.mobileNumber,
    address: record.user.address,
    ...(record.designationId !== undefined ? { designationId: record.designationId } : {}),
    designation: record.designation,
    bloodGroup: record.bloodGroup,
    photoUrl: record.photoUrl,
    joiningDate: record.joiningDate ?? record.createdAt,
    ...(record.reportingManagerId !== undefined
      ? { reportingManagerId: record.reportingManagerId }
      : {}),
    department: {
      id: record.department.id,
      name: record.department.name,
      code: record.department.code,
      isActive: record.department.isActive,
    },
    departments: assignedDepartments.sort((a, b) =>
      a.isPrimary === b.isPrimary ? a.name.localeCompare(b.name) : a.isPrimary ? -1 : 1,
    ),
    ...(record.branchAssignments !== undefined
      ? {
          primaryBranch,
          branches: assignedBranches,
        }
      : {}),
    isActive: record.user.isActive,
    mustChangePassword: record.user.mustChangePassword,
    mfaEnabled: record.user.mfaEnabled,
    lastLoginAt: record.user.lastLoginAt,
    createdById: record.createdById,
    updatedById: record.updatedById,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function getEmployeeDepartmentIds(record: {
  departmentId: string;
  employeeDepartments?: Array<{ departmentId: string }>;
}): string[] {
  if (record.employeeDepartments && record.employeeDepartments.length > 0) {
    return Array.from(new Set(record.employeeDepartments.map((ed) => ed.departmentId)));
  }
  return [record.departmentId];
}

export async function allocateNextEmployeeCode(
  tx: Prisma.TransactionClient,
  companyId: string,
): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ last_value: number | bigint }>>`
    INSERT INTO "employee_sequences" ("company_id", "last_value", "updated_at")
    VALUES (${companyId}::uuid, 1, NOW())
    ON CONFLICT ("company_id")
    DO UPDATE SET
      "last_value" = "employee_sequences"."last_value" + 1,
      "updated_at" = NOW()
    RETURNING "last_value"
  `;

  if (!rows.length || rows[0].last_value === undefined || rows[0].last_value === null) {
    throw new Error('Failed to allocate sequential employee ID');
  }

  return formatEmployeeCode(Number(rows[0].last_value));
}

async function sendEmployeeNotifications(params: {
  prisma: PrismaClient;
  emailSender: EmailSender;
  smsSender: SmsSender;
  actorId: string;
  employeeId: string;
  emailMessage: Parameters<EmailSender['sendEmail']>[0];
  mobileNumber: string;
  smsText: string;
  context?: RequestContext;
}): Promise<{ emailSent: boolean; smsSent: boolean }> {
  let emailSent = false;
  let smsSent = false;

  try {
    await params.emailSender.sendEmail(params.emailMessage);
    emailSent = true;
  } catch (err) {
    await recordAuditLog(params.prisma, {
      actorId: params.actorId,
      action: 'EMPLOYEE_EMAIL_NOTIFICATION_FAILED',
      entityType: 'EMPLOYEE',
      entityId: params.employeeId,
      metadata: {
        email: params.emailMessage.to,
        error: err instanceof Error ? err.message : 'Unknown email error',
      },
      context: params.context,
    });
  }

  try {
    await params.smsSender.sendSms(params.mobileNumber, params.smsText);
    smsSent = true;
  } catch (err) {
    await recordAuditLog(params.prisma, {
      actorId: params.actorId,
      action: 'EMPLOYEE_SMS_NOTIFICATION_FAILED',
      entityType: 'EMPLOYEE',
      entityId: params.employeeId,
      metadata: {
        mobileNumber: params.mobileNumber,
        error: err instanceof Error ? err.message : 'Unknown SMS error',
      },
      context: params.context,
    });
  }

  return { emailSent, smsSent };
}

export async function createEmployee(
  prisma: PrismaClient,
  emailSender: EmailSender,
  smsSender: SmsSender,
  actor: AuthContext,
  input: CreateEmployeeInput,
  context?: RequestContext,
): Promise<{
  employee: EmployeeSummary;
  notifications: { emailSent: boolean; smsSent: boolean };
}> {
  const primaryDepartmentId = input.departmentId ?? input.departmentIds![0];
  const allDepartmentIds = Array.from(
    new Set([primaryDepartmentId, ...(input.departmentIds ?? [])]),
  );

  const [company, departments] = await Promise.all([
    prisma.company.findUnique({
      where: { id: actor.companyId },
      select: { id: true, name: true },
    }),
    prisma.department.findMany({
      where: { id: { in: allDepartmentIds }, companyId: actor.companyId },
    }),
  ]);

  if (!company) {
    throw new NotFoundError('Company not found', 'COMPANY_NOT_FOUND');
  }
  if (departments.length !== allDepartmentIds.length) {
    throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
  }
  for (const dept of departments) {
    if (!dept.isActive) {
      throw new ValidationError(
        'Cannot assign employee to an inactive department',
        'INACTIVE_DEPARTMENT',
      );
    }
  }

  if (!hasFullCompanyAuthority(actor)) {
    for (const deptId of allDepartmentIds) {
      await assertDepartmentModulePermission(prisma, actor, {
        departmentId: deptId,
        moduleCode: 'EMPLOYEES',
        action: 'WRITE',
      });
    }
  }

  let resolvedDesignationName = input.designation ?? '';
  let resolvedDesignationId: string | null = null;
  if (input.designationId && hasPrismaModel(prisma, 'designation')) {
    const desig = await prisma.designation.findFirst({
      where: { id: input.designationId, companyId: actor.companyId },
    });
    if (!desig) {
      throw new NotFoundError('Designation not found', 'DESIGNATION_NOT_FOUND');
    }
    if (!desig.isActive) {
      throw new ValidationError('Cannot assign an inactive designation', 'INACTIVE_DESIGNATION');
    }
    resolvedDesignationId = desig.id;
    resolvedDesignationName = input.designation ?? desig.name;
  } else if (input.designation && hasPrismaModel(prisma, 'designation')) {
    const matchedDesig = await prisma.designation.findFirst({
      where: {
        companyId: actor.companyId,
        name: { equals: input.designation, mode: 'insensitive' },
        isActive: true,
      },
      select: { id: true },
    });
    resolvedDesignationId = matchedDesig?.id ?? null;
  }

  const branchIdsToAssign = Array.from(
    new Set([
      ...(input.primaryBranchId ? [input.primaryBranchId] : []),
      ...(input.branchId ? [input.branchId] : []),
      ...(input.branchIds ?? []),
    ]),
  );
  const primaryBranchId =
    input.primaryBranchId ?? input.branchId ?? (branchIdsToAssign.length > 0 ? branchIdsToAssign[0] : null);

  if (branchIdsToAssign.length > 0 && hasPrismaModel(prisma, 'branch')) {
    const branches = await prisma.branch.findMany({
      where: { id: { in: branchIdsToAssign }, companyId: actor.companyId },
    });
    if (branches.length !== branchIdsToAssign.length) {
      throw new NotFoundError('One or more branches were not found', 'BRANCH_NOT_FOUND');
    }
    for (const b of branches) {
      if (!b.isActive) {
        throw new ValidationError(`Cannot assign employee to inactive branch "${b.name}"`, 'INACTIVE_BRANCH');
      }
    }
  }

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);

  let created: EmployeeWithRelations;
  try {
    created = await prisma.$transaction(async (tx) => {
      const targetDepartments = await tx.department.findMany({
        where: { id: { in: allDepartmentIds }, companyId: actor.companyId },
      });
      if (targetDepartments.length !== allDepartmentIds.length) {
        throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
      }
      for (const dept of targetDepartments) {
        if (!dept.isActive) {
          throw new ValidationError(
            'Cannot assign employee to an inactive department',
            'INACTIVE_DEPARTMENT',
          );
        }
      }
      const primaryDept = targetDepartments.find((d) => d.id === primaryDepartmentId)!;

      const employeeCode = await allocateNextEmployeeCode(tx, actor.companyId);

      const user = await tx.user.create({
        data: {
          companyId: actor.companyId,
          role: UserRole.EMPLOYEE,
          name: input.name,
          email: input.email,
          mobileNumber: input.mobileNumber,
          address: input.address,
          passwordHash,
          mustChangePassword: true,
          mfaEnabled: false,
          isActive: true,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });

      if (input.reportingManagerId) {
        const managerEmp = await tx.employee.findFirst({
          where: { id: input.reportingManagerId, companyId: actor.companyId },
          include: { user: { select: { isActive: true } } },
        });
        if (!managerEmp || !managerEmp.user.isActive) {
          throw new NotFoundError('Active reporting manager employee not found', 'MANAGER_NOT_FOUND');
        }
      }

      const employee = await tx.employee.create({
        data: {
          companyId: actor.companyId,
          userId: user.id,
          departmentId: primaryDept.id,
          employeeCode,
          ...(resolvedDesignationId ? { designationId: resolvedDesignationId } : {}),
          designation: resolvedDesignationName,
          bloodGroup: input.bloodGroup,
          photoUrl: input.photoUrl ?? null,
          ...(input.joiningDate !== undefined ? { joiningDate: input.joiningDate } : {}),
          ...(input.reportingManagerId !== undefined ? { reportingManagerId: input.reportingManagerId } : {}),
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });

      for (const deptId of allDepartmentIds) {
        await tx.employeeDepartment.create({
          data: {
            companyId: actor.companyId,
            employeeId: employee.id,
            departmentId: deptId,
            isPrimary: deptId === primaryDept.id,
            assignedById: actor.userId,
          },
        });
      }

      if (branchIdsToAssign.length > 0 && hasPrismaModel(tx, 'employeeBranchAssignment')) {
        for (const bId of branchIdsToAssign) {
          await tx.employeeBranchAssignment.create({
            data: {
              companyId: actor.companyId,
              employeeId: employee.id,
              branchId: bId,
              isPrimary: bId === primaryBranchId,
              status: 'ACTIVE',
              assignedById: actor.userId,
            },
          });
        }
      }

      const hydrated = await tx.employee.findFirst({
        where: { id: employee.id },
        include: buildEmployeeInclude(prisma),
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'EMPLOYEE_CREATED',
        entityType: 'EMPLOYEE',
        entityId: employee.id,
        metadata: {
          userId: user.id,
          employeeCode: employee.employeeCode,
          name: user.name,
          email: user.email,
          mobileNumber: user.mobileNumber,
          address: user.address,
          designation: employee.designation,
          bloodGroup: employee.bloodGroup,
          departmentId: primaryDept.id,
          departmentIds: allDepartmentIds,
          departmentName: primaryDept.name,
          photoUrl: employee.photoUrl,
        },
        context,
      });

      return hydrated!;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError(
        'An account with this email or phone number already exists',
        'DUPLICATE_USER',
      );
    }
    throw error;
  }

  const env = getEnv();
  const notifications = await sendEmployeeNotifications({
    prisma,
    emailSender,
    smsSender,
    actorId: actor.userId,
    employeeId: created.id,
    emailMessage: buildEmployeeWelcomeEmail({
      appName: env.APP_NAME,
      companyName: company.name,
      employeeName: created.user.name,
      employeeCode: created.employeeCode,
      departmentName: created.department.name,
      designation: created.designation,
      email: created.user.email,
      temporaryPassword,
      loginUrl: env.APP_LOGIN_URL,
    }),
    mobileNumber: created.user.mobileNumber,
    smsText: buildEmployeeCredentialsSms({
      appName: env.APP_NAME,
      companyName: company.name,
      employeeName: created.user.name,
      employeeCode: created.employeeCode,
      email: created.user.email,
      temporaryPassword,
    }),
    context,
  });

  return {
    employee: toEmployeeSummary(created),
    notifications,
  };
}

export async function listEmployees(
  prisma: PrismaClient,
  actor: AuthContext,
  params: ListEmployeesParams,
): Promise<{
  items: EmployeeSummary[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  let authorizedDeptIds: string[] | null = null;

  if (params.departmentId) {
    const dept = await prisma.department.findFirst({
      where: { id: params.departmentId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
  }

  const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: 'EMPLOYEES',
    action: 'READ',
    requestedBranchId: params.branchId,
    requestedDepartmentId: params.departmentId,
  });
  authorizedDeptIds = scope.departmentIds;
  const authorizedBranchIds = scope.branchIds;

  const departmentFilter: Prisma.EmployeeWhereInput = params.departmentId
    ? {
        OR: [
          { departmentId: params.departmentId },
          { employeeDepartments: { some: { departmentId: params.departmentId } } },
        ],
      }
    : authorizedDeptIds !== null
      ? {
          OR: [
            { departmentId: { in: authorizedDeptIds } },
            { employeeDepartments: { some: { departmentId: { in: authorizedDeptIds } } } },
          ],
        }
      : {};

  const branchFilter: Prisma.EmployeeWhereInput =
    authorizedBranchIds !== null
      ? {
          branchAssignments: {
            some: {
              branchId: { in: authorizedBranchIds },
              status: 'ACTIVE',
            },
          },
        }
      : {};

  const searchFilter: Prisma.EmployeeWhereInput = params.search
    ? {
        OR: [
          { employeeCode: { contains: params.search, mode: 'insensitive' } },
          { designation: { contains: params.search, mode: 'insensitive' } },
          { user: { name: { contains: params.search, mode: 'insensitive' } } },
          { user: { email: { contains: params.search, mode: 'insensitive' } } },
          { user: { mobileNumber: { contains: params.search, mode: 'insensitive' } } },
        ],
      }
    : {};

  const andClauses: Prisma.EmployeeWhereInput[] = [];
  if (Object.keys(departmentFilter).length > 0) {
    andClauses.push(departmentFilter);
  }
  if (Object.keys(branchFilter).length > 0) {
    andClauses.push(branchFilter);
  }
  if (Object.keys(searchFilter).length > 0) {
    andClauses.push(searchFilter);
  }
  if (params.designation) {
    andClauses.push({ designation: { contains: params.designation, mode: 'insensitive' } });
  }
  if (params.bloodGroup) {
    andClauses.push({ bloodGroup: params.bloodGroup });
  }
  if (params.joiningFrom || params.joiningTo) {
    andClauses.push({
      joiningDate: {
        ...(params.joiningFrom ? { gte: params.joiningFrom } : {}),
        ...(params.joiningTo ? { lte: params.joiningTo } : {}),
      },
    });
  }

  const where: Prisma.EmployeeWhereInput = {
    companyId: actor.companyId,
    ...(params.isActive !== undefined ? { user: { isActive: params.isActive } } : {}),
    ...(andClauses.length > 0 ? { AND: andClauses } : {}),
  };

  const skip = (params.page - 1) * params.limit;
  const [total, employees] = await Promise.all([
    prisma.employee.count({ where }),
    prisma.employee.findMany({
      where,
      include: buildEmployeeInclude(prisma),
      orderBy: { employeeCode: 'asc' },
      skip,
      take: params.limit,
    }),
  ]);

  return {
    items: employees.map(toEmployeeSummary),
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.limit)),
    },
  };
}

export async function getEmployeeById(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
): Promise<EmployeeSummary> {
  const empInclude = buildEmployeeInclude(prisma);
  const employee = await prisma.employee.findFirst({
    where: {
      id: employeeId,
      companyId: actor.companyId,
    },
    include: empInclude,
  });

  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor) && employee.userId !== actor.userId) {
    const candidateBranchIds = (employee as any).branchAssignments?.map((b: any) => b.branchId);
    await resolveActorBranchOrDepartmentScope(prisma, actor, {
      moduleCode: 'EMPLOYEES',
      action: 'READ',
      candidateBranchIds: candidateBranchIds && candidateBranchIds.length > 0 ? candidateBranchIds : undefined,
      candidateDepartmentIds: getEmployeeDepartmentIds(employee),
    });
  }

  return toEmployeeSummary(employee as EmployeeWithRelations);
}

export async function updateEmployee(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  input: UpdateEmployeeInput,
  context?: RequestContext,
): Promise<EmployeeSummary> {
  const empInclude = buildEmployeeInclude(prisma);
  const existing = await prisma.employee.findFirst({
    where: {
      id: employeeId,
      companyId: actor.companyId,
    },
    include: empInclude,
  });

  if (!existing) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  const existingDeptIds = getEmployeeDepartmentIds(existing);
  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      'EMPLOYEES',
      'EDIT',
      existingDeptIds,
    );
  }

  const nextPrimaryDepartmentId =
    input.departmentId ??
    (input.departmentIds
      ? input.departmentIds.includes(existing.departmentId)
        ? existing.departmentId
        : input.departmentIds[0]
      : existing.departmentId);

  const nextDepartmentIds = input.departmentIds
    ? Array.from(new Set([nextPrimaryDepartmentId, ...input.departmentIds]))
    : input.departmentId
      ? Array.from(
          new Set([
            ...existingDeptIds.filter((id) => id !== existing.departmentId),
            input.departmentId,
          ]),
        )
      : null;

  if (nextDepartmentIds) {
    const targetDepts = await prisma.department.findMany({
      where: { id: { in: nextDepartmentIds }, companyId: actor.companyId },
    });
    if (targetDepts.length !== nextDepartmentIds.length) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
    for (const dept of targetDepts) {
      if (!dept.isActive) {
        throw new ValidationError(
          'Cannot assign employee to an inactive department',
          'INACTIVE_DEPARTMENT',
        );
      }
      if (!hasFullCompanyAuthority(actor)) {
        await assertDepartmentModulePermission(prisma, actor, {
          departmentId: dept.id,
          moduleCode: 'EMPLOYEES',
          action: 'EDIT',
        });
      }
    }
  }

  if (input.designationId !== undefined && hasPrismaModel(prisma, 'designation')) {
    if (input.designationId !== null) {
      const desig = await prisma.designation.findFirst({
        where: { id: input.designationId, companyId: actor.companyId },
      });
      if (!desig) {
        throw new NotFoundError('Designation not found', 'DESIGNATION_NOT_FOUND');
      }
      if (!desig.isActive) {
        throw new ValidationError('Cannot assign an inactive designation', 'INACTIVE_DESIGNATION');
      }
      if (input.designation === undefined) {
        input = { ...input, designation: desig.name };
      }
    }
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const hasUserUpdates =
        input.name !== undefined ||
        input.email !== undefined ||
        input.mobileNumber !== undefined ||
        input.address !== undefined ||
        input.isActive !== undefined;

      if (hasUserUpdates) {
        await tx.user.update({
          where: { id: existing.userId },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.email !== undefined ? { email: input.email } : {}),
            ...(input.mobileNumber !== undefined ? { mobileNumber: input.mobileNumber } : {}),
            ...(input.address !== undefined ? { address: input.address } : {}),
            ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
            updatedById: actor.userId,
          },
        });
      }

      if (nextDepartmentIds) {
        const nextSet = new Set(nextDepartmentIds);
        const removedDeptIds = existingDeptIds.filter((id) => !nextSet.has(id));
        if (removedDeptIds.length > 0) {
          await tx.userDepartmentRole.deleteMany({
            where: {
              userId: existing.userId,
              companyId: actor.companyId,
              departmentId: { in: removedDeptIds },
            },
          });
          await tx.userDepartmentPermission.deleteMany({
            where: {
              userId: existing.userId,
              companyId: actor.companyId,
              departmentId: { in: removedDeptIds },
            },
          });
          await tx.employeeDepartment.deleteMany({
            where: {
              employeeId: existing.id,
              departmentId: { in: removedDeptIds },
            },
          });
        }

        for (const deptId of nextDepartmentIds) {
          const existingEd = (existing.employeeDepartments ?? []).find(
            (ed) => ed.departmentId === deptId,
          );
          if (existingEd) {
            if (existingEd.isPrimary !== (deptId === nextPrimaryDepartmentId)) {
              await tx.employeeDepartment.update({
                where: { id: existingEd.id },
                data: { isPrimary: deptId === nextPrimaryDepartmentId },
              });
            }
          } else {
            await tx.employeeDepartment.create({
              data: {
                companyId: actor.companyId,
                employeeId: existing.id,
                departmentId: deptId,
                isPrimary: deptId === nextPrimaryDepartmentId,
                assignedById: actor.userId,
              },
            });
          }
        }
      }

      if (input.reportingManagerId !== undefined && input.reportingManagerId !== null) {
        if (input.reportingManagerId === existing.id) {
          throw new ValidationError('Employee cannot be their own reporting manager', 'SELF_MANAGER_NOT_ALLOWED');
        }
        const managerEmp = await tx.employee.findFirst({
          where: { id: input.reportingManagerId, companyId: actor.companyId },
          include: { user: { select: { isActive: true } } },
        });
        if (!managerEmp || !managerEmp.user.isActive) {
          throw new NotFoundError('Active reporting manager employee not found', 'MANAGER_NOT_FOUND');
        }
        // Prevent circular reporting manager chain
        const visited = new Set<string>([existing.id]);
        let cursorId: string | null = managerEmp.id;
        while (cursorId) {
          if (visited.has(cursorId)) {
            throw new ValidationError('Circular reporting manager hierarchy is not allowed', 'CIRCULAR_MANAGER_HIERARCHY');
          }
          visited.add(cursorId);
          const parent: { reportingManagerId: string | null } | null = await tx.employee.findFirst({
            where: { id: cursorId, companyId: actor.companyId },
            select: { reportingManagerId: true },
          });
          cursorId = parent?.reportingManagerId ?? null;
        }
      }

      await tx.employee.update({
        where: { id: existing.id },
        data: {
          ...(nextDepartmentIds ? { departmentId: nextPrimaryDepartmentId } : {}),
          ...(input.designationId !== undefined ? { designationId: input.designationId } : {}),
          ...(input.designation !== undefined ? { designation: input.designation } : {}),
          ...(input.bloodGroup !== undefined ? { bloodGroup: input.bloodGroup } : {}),
          ...(input.photoUrl !== undefined ? { photoUrl: input.photoUrl } : {}),
          ...(input.joiningDate !== undefined ? { joiningDate: input.joiningDate } : {}),
          ...(input.reportingManagerId !== undefined ? { reportingManagerId: input.reportingManagerId } : {}),
          updatedById: actor.userId,
        },
      });

      const employee = await tx.employee.findFirst({
        where: { id: existing.id },
        include: empInclude,
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'EMPLOYEE_UPDATED',
        entityType: 'EMPLOYEE',
        entityId: existing.id,
        metadata: {
          employeeCode: existing.employeeCode,
          changes: Object.keys(input),
          previous: {
            name: existing.user.name,
            email: existing.user.email,
            mobileNumber: existing.user.mobileNumber,
            address: existing.user.address,
            designation: existing.designation,
            departmentId: existing.departmentId,
            departmentIds: existingDeptIds,
            bloodGroup: existing.bloodGroup,
            photoUrl: existing.photoUrl,
            isActive: existing.user.isActive,
          },
          current: {
            name: employee!.user.name,
            email: employee!.user.email,
            mobileNumber: employee!.user.mobileNumber,
            address: employee!.user.address,
            designation: employee!.designation,
            departmentId: employee!.departmentId,
            departmentIds: getEmployeeDepartmentIds(employee!),
            bloodGroup: employee!.bloodGroup,
            photoUrl: employee!.photoUrl,
            isActive: employee!.user.isActive,
          },
        },
        context,
      });

      return employee!;
    });

    if (
      input.photoUrl !== undefined &&
      existing.photoUrl &&
      existing.photoUrl !== updated.photoUrl
    ) {
      await removeStoredPhotoSafe(existing.photoUrl);
    }

    return toEmployeeSummary(updated);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError(
        'An account with this email or phone number already exists',
        'DUPLICATE_USER',
      );
    }
    throw error;
  }
}

export async function setEmployeeActiveStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  isActive: boolean,
  context?: RequestContext,
): Promise<EmployeeSummary> {
  const empInclude = buildEmployeeInclude(prisma);
  const existing = await prisma.employee.findFirst({
    where: {
      id: employeeId,
      companyId: actor.companyId,
    },
    include: empInclude,
  });

  if (!existing) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      'EMPLOYEES',
      'EDIT',
      getEmployeeDepartmentIds(existing),
    );
  }

  const updated = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: existing.userId },
      data: {
        isActive,
        updatedById: actor.userId,
      },
    });

    await tx.employee.update({
      where: { id: existing.id },
      data: { updatedById: actor.userId },
    });

    const employee = await tx.employee.findFirst({
      where: { id: existing.id },
      include: empInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: isActive ? 'EMPLOYEE_ACTIVATED' : 'EMPLOYEE_DEACTIVATED',
      entityType: 'EMPLOYEE',
      entityId: existing.id,
      metadata: {
        employeeCode: existing.employeeCode,
        email: employee!.user.email,
        previousIsActive: existing.user.isActive,
        isActive: employee!.user.isActive,
      },
      context,
    });

    return employee!;
  });

  return toEmployeeSummary(updated);
}

export async function resetEmployeePassword(
  prisma: PrismaClient,
  emailSender: EmailSender,
  smsSender: SmsSender,
  actor: AuthContext,
  employeeId: string,
  context?: RequestContext,
): Promise<{
  employee: EmployeeSummary;
  notifications: { emailSent: boolean; smsSent: boolean };
}> {
  const empInclude = buildEmployeeInclude(prisma);
  const existing = await prisma.employee.findFirst({
    where: {
      id: employeeId,
      companyId: actor.companyId,
    },
    include: empInclude,
  });

  if (!existing) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      'EMPLOYEES',
      'EDIT',
      getEmployeeDepartmentIds(existing),
    );
  }

  if (!existing.user.isActive) {
    throw new ValidationError(
      'Cannot reset password for a deactivated employee account',
      'ACCOUNT_INACTIVE',
    );
  }

  const company = await prisma.company.findUnique({
    where: { id: actor.companyId },
    select: { name: true },
  });
  if (!company) {
    throw new NotFoundError('Company not found', 'COMPANY_NOT_FOUND');
  }

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);

  const updated = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: existing.userId },
      data: {
        passwordHash,
        mustChangePassword: true,
        updatedById: actor.userId,
      },
    });

    await tx.employee.update({
      where: { id: existing.id },
      data: { updatedById: actor.userId },
    });

    const employee = await tx.employee.findFirst({
      where: { id: existing.id },
      include: empInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_PASSWORD_RESET',
      entityType: 'EMPLOYEE',
      entityId: existing.id,
      metadata: {
        employeeCode: existing.employeeCode,
        email: employee!.user.email,
      },
      context,
    });

    return employee!;
  });

  const env = getEnv();
  const notifications = await sendEmployeeNotifications({
    prisma,
    emailSender,
    smsSender,
    actorId: actor.userId,
    employeeId: updated.id,
    emailMessage: buildPasswordResetEmail({
      appName: env.APP_NAME,
      companyName: company.name,
      recipientName: updated.user.name,
      roleLabel: 'Employee',
      employeeCode: updated.employeeCode,
      email: updated.user.email,
      temporaryPassword,
      loginUrl: env.APP_LOGIN_URL,
    }),
    mobileNumber: updated.user.mobileNumber,
    smsText: buildPasswordResetSms({
      appName: env.APP_NAME,
      name: updated.user.name,
      employeeCode: updated.employeeCode,
      temporaryPassword,
    }),
    context,
  });

  return {
    employee: toEmployeeSummary(updated),
    notifications,
  };
}

export async function getEmployeePhotoAccess(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  delivery: 'stream' | 'url' = 'stream',
) {
  const employee = await getEmployeeById(prisma, actor, employeeId);
  if (!employee.photoUrl) {
    throw new NotFoundError('Employee photo not found', 'PHOTO_NOT_FOUND');
  }

  const key = extractManagedStorageKey(employee.photoUrl);
  if (!key) {
    return {
      mode: 'external' as const,
      url: employee.photoUrl,
    };
  }

  if (delivery === 'url') {
    const signed = await storageService.getSignedUrl(key, {
      disposition: 'inline',
      localFallbackUrl: `/uploads/${key}`,
    });
    return {
      mode: 'url' as const,
      url: signed.url,
      expiresInSeconds: signed.expiresInSeconds,
      driver: signed.driver,
    };
  }

  const file = await storageService.getFile(key);
  const ext = key.split('.').pop()?.toLowerCase();
  const contentType =
    file.contentType ??
    (ext === 'png'
      ? 'image/png'
      : ext === 'webp'
        ? 'image/webp'
        : 'image/jpeg');

  return {
    mode: 'stream' as const,
    buffer: file.buffer,
    contentType,
    filename: `${employee.employeeId}-photo.${ext || 'jpg'}`,
  };
}
