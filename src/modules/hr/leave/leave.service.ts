import { LeaveRequestStatus, Prisma, PrismaClient } from '@prisma/client';
import { AuthContext } from '../../../middleware/auth.middleware';
import { DbClient, recordAuditLog, RequestContext } from '../../../services/audit.service';
import {
  assertActorHasModulePermissionInAnyDepartment,
  hasFullCompanyAuthority,
  hasPrismaModel,
  resolveActorBranchOrDepartmentScope,
} from '../../../services/permission.service';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../utils/errors';
import { ensureHrBootstrap } from '../hr.bootstrap';
import { HR_MODULE_CODES } from '../hr.constants';
import {
  buildCsvDocument,
  calculateInclusiveCalendarDays,
  formatCalendarDate,
  getCompanyCalendarDate,
  getEmployeeDepartmentIds,
  parseCalendarDate,
  requireEmployeeForActor,
} from '../hr.utils';
import {
  AllocateLeaveBalanceInput,
  CreateLeaveRequestInput,
  CreateLeaveTypeInput,
  ListLeaveBalancesQuery,
  ListLeaveRequestsQuery,
  UpdateLeaveRequestInput,
  UpdateLeaveTypeInput,
} from '../hr.validation';
import {
  approveApprovalRequest,
  createAndSubmitApprovalRequestTx,
  notifyActiveStepApprovers,
  rejectApprovalRequest,
} from '../../workflow/approval.service';
import { findMatchingActiveWorkflow } from '../../workflow/workflow.service';

const leaveRequestInclude = {
  employee: {
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          mobileNumber: true,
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
  department: {
    select: {
      id: true,
      name: true,
      code: true,
    },
  },
  leaveType: true,
  reviewedBy: {
    select: {
      id: true,
      name: true,
      email: true,
    },
  },
} satisfies Prisma.LeaveRequestInclude;

type LeaveRequestWithRelations = Prisma.LeaveRequestGetPayload<{
  include: typeof leaveRequestInclude;
}>;

function buildLeaveRequestInclude(db: PrismaClient | Prisma.TransactionClient) {
  return {
    ...leaveRequestInclude,
    ...(hasPrismaModel(db, 'branch')
      ? {
          branch: {
            select: {
              id: true,
              branchCode: true,
              name: true,
              city: true,
            },
          },
        }
      : {}),
  };
}

async function resolveLeaveBranchId(
  prisma: PrismaClient,
  companyId: string,
  employeeId: string,
  requestedBranchId?: string,
): Promise<string | null> {
  if (!hasPrismaModel(prisma, 'branch') || !hasPrismaModel(prisma, 'employeeBranchAssignment')) {
    if (requestedBranchId) {
      throw new ValidationError('Branch management is not available', 'BRANCH_UNAVAILABLE');
    }
    return null;
  }

  if (requestedBranchId) {
    const branch = await prisma.branch.findFirst({
      where: { id: requestedBranchId, companyId },
      select: { id: true, isActive: true },
    });
    if (!branch) {
      throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
    }
    if (!branch.isActive) {
      throw new ValidationError('Cannot submit leave request for an inactive branch', 'INACTIVE_BRANCH');
    }
    const assignment = await prisma.employeeBranchAssignment.findFirst({
      where: { companyId, employeeId, branchId: requestedBranchId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (!assignment) {
      throw new ValidationError(
        'Employee is not actively assigned to the specified branch',
        'EMPLOYEE_NOT_IN_BRANCH',
      );
    }
    return requestedBranchId;
  }

  const primaryAssignment = await prisma.employeeBranchAssignment.findFirst({
    where: { companyId, employeeId, status: 'ACTIVE', branch: { isActive: true } },
    orderBy: [{ isPrimary: 'desc' }, { assignmentStartDate: 'asc' }],
    select: { branchId: true },
  });
  return primaryAssignment?.branchId ?? null;
}

export function toLeaveRequestSummary(record: LeaveRequestWithRelations & { branch?: any }) {
  return {
    id: record.id,
    companyId: record.companyId,
    employeeId: record.employeeId,
    employeeCode: record.employee.employeeCode,
    employeeName: record.employee.user.name,
    employeeEmail: record.employee.user.email,
    designation: record.employee.designation,
    department: record.department,
    ...(record.branch !== undefined ? { branch: record.branch } : {}),
    leaveType: {
      id: record.leaveType.id,
      name: record.leaveType.name,
      code: record.leaveType.code,
      isPaid: record.leaveType.isPaid,
      requiresBalance: record.leaveType.requiresBalance,
    },
    startDate: formatCalendarDate(record.startDate),
    endDate: formatCalendarDate(record.endDate),
    totalDays: record.totalDays,
    reason: record.reason,
    status: record.status,
    reviewedBy: record.reviewedBy
      ? {
          id: record.reviewedBy.id,
          name: record.reviewedBy.name,
          email: record.reviewedBy.email,
        }
      : null,
    reviewedAt: record.reviewedAt,
    reviewComment: record.reviewComment,
    createdById: record.createdById,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export async function ensureEmployeeLeaveBalancesForYear(
  db: DbClient,
  companyId: string,
  employeeId: string,
  year: number,
) {
  const leaveTypes = await db.leaveType.findMany({
    where: { companyId, isActive: true },
    orderBy: { name: 'asc' },
  });

  const existing = await db.leaveBalance.findMany({
    where: { companyId, employeeId, year },
  });
  const existingTypeIds = new Set(existing.map((b) => b.leaveTypeId));

  for (const lt of leaveTypes) {
    if (!existingTypeIds.has(lt.id)) {
      try {
        await db.leaveBalance.create({
          data: {
            companyId,
            employeeId,
            leaveTypeId: lt.id,
            year,
            allocatedDays: lt.annualAllowance,
            usedDays: 0,
            pendingDays: 0,
          },
        });
      } catch (err) {
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
          throw err;
        }
      }
    }
  }

  return db.leaveBalance.findMany({
    where: { companyId, employeeId, year },
    include: { leaveType: true },
    orderBy: { leaveType: { name: 'asc' } },
  });
}

export async function listLeaveTypes(
  prisma: PrismaClient,
  actor: AuthContext,
  isActive?: boolean,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (isActive === false && !hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.LEAVE,
      'READ',
    );
  }

  const items = await prisma.leaveType.findMany({
    where: {
      companyId: actor.companyId,
      ...(isActive !== undefined ? { isActive } : { isActive: true }),
    },
    orderBy: { name: 'asc' },
  });

  return { items };
}

export async function createLeaveType(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateLeaveTypeInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.LEAVE,
      'WRITE',
    );
  }

  const conflict = await prisma.leaveType.findFirst({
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
      'A leave type with this name or code already exists',
      'DUPLICATE_LEAVE_TYPE',
    );
  }

  const created = await prisma.$transaction(async (tx) => {
    const leaveType = await tx.leaveType.create({
      data: {
        companyId: actor.companyId,
        name: input.name,
        code: input.code,
        description: input.description ?? null,
        annualAllowance: input.annualAllowance,
        isPaid: input.isPaid,
        requiresBalance: input.requiresBalance,
        isActive: true,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'LEAVE_TYPE_CREATED',
      entityType: 'LEAVE_TYPE',
      entityId: leaveType.id,
      metadata: {
        name: leaveType.name,
        code: leaveType.code,
        annualAllowance: leaveType.annualAllowance,
        isPaid: leaveType.isPaid,
        requiresBalance: leaveType.requiresBalance,
      },
      context,
    });

    return leaveType;
  });

  return created;
}

export async function updateLeaveType(
  prisma: PrismaClient,
  actor: AuthContext,
  leaveTypeId: string,
  input: UpdateLeaveTypeInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.LEAVE,
      'EDIT',
    );
  }

  const existing = await prisma.leaveType.findFirst({
    where: { id: leaveTypeId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Leave type not found', 'LEAVE_TYPE_NOT_FOUND');
  }

  if (input.code || input.name) {
    const conflict = await prisma.leaveType.findFirst({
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
        'Another leave type with this name or code already exists',
        'DUPLICATE_LEAVE_TYPE',
      );
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const leaveType = await tx.leaveType.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.annualAllowance !== undefined ? { annualAllowance: input.annualAllowance } : {}),
        ...(input.isPaid !== undefined ? { isPaid: input.isPaid } : {}),
        ...(input.requiresBalance !== undefined ? { requiresBalance: input.requiresBalance } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'LEAVE_TYPE_UPDATED',
      entityType: 'LEAVE_TYPE',
      entityId: existing.id,
      metadata: {
        previous: {
          name: existing.name,
          code: existing.code,
          annualAllowance: existing.annualAllowance,
          isPaid: existing.isPaid,
          requiresBalance: existing.requiresBalance,
          isActive: existing.isActive,
        },
        current: {
          name: leaveType.name,
          code: leaveType.code,
          annualAllowance: leaveType.annualAllowance,
          isPaid: leaveType.isPaid,
          requiresBalance: leaveType.requiresBalance,
          isActive: leaveType.isActive,
        },
      },
      context,
    });

    return leaveType;
  });

  return updated;
}

export async function deleteLeaveType(
  prisma: PrismaClient,
  actor: AuthContext,
  leaveTypeId: string,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.LEAVE,
      'DELETE',
    );
  }

  const existing = await prisma.leaveType.findFirst({
    where: { id: leaveTypeId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Leave type not found', 'LEAVE_TYPE_NOT_FOUND');
  }

  const usageCount = await prisma.leaveRequest.count({ where: { leaveTypeId: existing.id } });
  if (usageCount > 0) {
    throw new ConflictError(
      'Cannot delete leave type with existing leave requests; deactivate it instead',
      'LEAVE_TYPE_IN_USE',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.leaveBalance.deleteMany({ where: { leaveTypeId: existing.id } });
    await tx.leaveType.delete({ where: { id: existing.id } });
    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'LEAVE_TYPE_DELETED',
      entityType: 'LEAVE_TYPE',
      entityId: existing.id,
      metadata: { name: existing.name, code: existing.code },
      context,
    });
  });

  return { deleted: true, id: existing.id };
}

function formatLeaveBalanceItem(b: {
  id: string;
  leaveTypeId: string;
  year: number;
  allocatedDays: number;
  usedDays: number;
  pendingDays: number;
  leaveType: {
    id: string;
    name: string;
    code: string;
    isPaid: boolean;
    requiresBalance: boolean;
    isActive: boolean;
  };
}) {
  return {
    id: b.id,
    year: b.year,
    leaveType: {
      id: b.leaveType.id,
      name: b.leaveType.name,
      code: b.leaveType.code,
      isPaid: b.leaveType.isPaid,
      requiresBalance: b.leaveType.requiresBalance,
      isActive: b.leaveType.isActive,
    },
    allocatedDays: b.allocatedDays,
    usedDays: b.usedDays,
    pendingDays: b.pendingDays,
    availableDays: Math.max(0, Number((b.allocatedDays - b.usedDays - b.pendingDays).toFixed(2))),
  };
}

export async function getMyLeaveBalances(
  prisma: PrismaClient,
  actor: AuthContext,
  requestedYear?: number,
) {
  const settings = await ensureHrBootstrap(prisma, actor.companyId);
  const employee = await requireEmployeeForActor(prisma, actor);
  const year =
    requestedYear ??
    getCompanyCalendarDate(new Date(), settings.timezoneOffsetMinutes).getUTCFullYear();

  const balances = await ensureEmployeeLeaveBalancesForYear(
    prisma,
    actor.companyId,
    employee.id,
    year,
  );

  return {
    employeeId: employee.id,
    employeeCode: employee.employeeCode,
    year,
    balances: balances.map(formatLeaveBalanceItem),
  };
}

export async function listLeaveBalances(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListLeaveBalancesQuery,
) {
  const settings = await ensureHrBootstrap(prisma, actor.companyId);
  const year =
    query.year ??
    getCompanyCalendarDate(new Date(), settings.timezoneOffsetMinutes).getUTCFullYear();

  let authorizedDeptIds: string[] | null = null;
  let authorizedBranchIds: string[] | null = null;
  if (query.departmentId) {
    const dept = await prisma.department.findFirst({
      where: { id: query.departmentId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
  }

  const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: HR_MODULE_CODES.LEAVE,
    action: 'READ',
    requestedBranchId: query.branchId,
    requestedDepartmentId: query.departmentId,
  });
  authorizedDeptIds = scope.departmentIds;
  authorizedBranchIds = scope.branchIds;

  const employees = await prisma.employee.findMany({
    where: {
      companyId: actor.companyId,
      ...(query.employeeId ? { id: query.employeeId } : {}),
      ...(authorizedDeptIds !== null
        ? {
            OR: [
              { departmentId: { in: authorizedDeptIds } },
              { employeeDepartments: { some: { departmentId: { in: authorizedDeptIds } } } },
            ],
          }
        : {}),
      ...(authorizedBranchIds !== null
        ? {
            branchAssignments: {
              some: { branchId: { in: authorizedBranchIds }, status: 'ACTIVE' },
            },
          }
        : {}),
    },
    include: {
      user: { select: { id: true, name: true, email: true, isActive: true } },
      department: { select: { id: true, name: true, code: true } },
    },
    orderBy: { employeeCode: 'asc' },
  });

  const items = [];
  for (const emp of employees) {
    const balances = await ensureEmployeeLeaveBalancesForYear(
      prisma,
      actor.companyId,
      emp.id,
      year,
    );
    items.push({
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.user.name,
      email: emp.user.email,
      isActive: emp.user.isActive,
      department: emp.department,
      year,
      balances: balances.map(formatLeaveBalanceItem),
    });
  }

  return { year, items };
}

export async function allocateLeaveBalance(
  prisma: PrismaClient,
  actor: AuthContext,
  input: AllocateLeaveBalanceInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const [employee, leaveType] = await Promise.all([
    prisma.employee.findFirst({
      where: { id: input.employeeId, companyId: actor.companyId },
      include: { employeeDepartments: true },
    }),
    prisma.leaveType.findFirst({
      where: { id: input.leaveTypeId, companyId: actor.companyId },
    }),
  ]);

  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }
  if (!leaveType) {
    throw new NotFoundError('Leave type not found', 'LEAVE_TYPE_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.LEAVE,
      'EDIT',
      getEmployeeDepartmentIds(employee),
    );
  }

  const updated = await prisma.$transaction(async (tx) => {
    const existing = await tx.leaveBalance.findUnique({
      where: {
        employeeId_leaveTypeId_year: {
          employeeId: employee.id,
          leaveTypeId: leaveType.id,
          year: input.year,
        },
      },
    });

    const committed = (existing?.usedDays ?? 0) + (existing?.pendingDays ?? 0);
    if (input.allocatedDays < committed) {
      throw new ValidationError(
        `Allocated days (${input.allocatedDays}) cannot be less than already used + pending days (${committed})`,
        'INVALID_LEAVE_ALLOCATION',
      );
    }

    const balance = existing
      ? await tx.leaveBalance.update({
          where: { id: existing.id },
          data: { allocatedDays: input.allocatedDays },
          include: { leaveType: true },
        })
      : await tx.leaveBalance.create({
          data: {
            companyId: actor.companyId,
            employeeId: employee.id,
            leaveTypeId: leaveType.id,
            year: input.year,
            allocatedDays: input.allocatedDays,
            usedDays: 0,
            pendingDays: 0,
          },
          include: { leaveType: true },
        });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'LEAVE_BALANCE_ALLOCATED',
      entityType: 'LEAVE_BALANCE',
      entityId: balance.id,
      metadata: {
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        leaveTypeCode: leaveType.code,
        year: input.year,
        previousAllocatedDays: existing?.allocatedDays ?? null,
        allocatedDays: input.allocatedDays,
      },
      context,
    });

    return balance;
  });

  return formatLeaveBalanceItem(updated);
}

export async function createLeaveRequest(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateLeaveRequestInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  let targetEmployee;
  if (input.employeeId) {
    targetEmployee = await prisma.employee.findFirst({
      where: { id: input.employeeId, companyId: actor.companyId },
      include: {
        user: true,
        department: true,
        employeeDepartments: { include: { department: true } },
      },
    });
    if (!targetEmployee) {
      throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
    }
    if (targetEmployee.userId !== actor.userId && !hasFullCompanyAuthority(actor)) {
      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        HR_MODULE_CODES.LEAVE,
        'WRITE',
        getEmployeeDepartmentIds(targetEmployee),
      );
    }
  } else {
    targetEmployee = await requireEmployeeForActor(prisma, actor);
  }

  if (!targetEmployee.user.isActive) {
    throw new ValidationError('Inactive employees cannot submit leave requests', 'ACCOUNT_INACTIVE');
  }

  const leaveType = await prisma.leaveType.findFirst({
    where: { id: input.leaveTypeId, companyId: actor.companyId },
  });
  if (!leaveType) {
    throw new NotFoundError('Leave type not found', 'LEAVE_TYPE_NOT_FOUND');
  }
  if (!leaveType.isActive) {
    throw new ValidationError('Cannot apply for an inactive leave type', 'INACTIVE_LEAVE_TYPE');
  }

  const targetBranchId = await resolveLeaveBranchId(
    prisma,
    actor.companyId,
    targetEmployee.id,
    input.branchId,
  );

  const startDate = parseCalendarDate(input.startDate);
  const endDate = parseCalendarDate(input.endDate);
  const totalDays = calculateInclusiveCalendarDays(startDate, endDate);
  const leaveYear = startDate.getUTCFullYear();

  const created = await prisma.$transaction(async (tx) => {
    const overlapping = await tx.leaveRequest.findFirst({
      where: {
        employeeId: targetEmployee.id,
        status: { in: [LeaveRequestStatus.PENDING, LeaveRequestStatus.APPROVED] },
        startDate: { lte: endDate },
        endDate: { gte: startDate },
      },
    });

    if (overlapping) {
      throw new ConflictError(
        `An overlapping ${overlapping.status.toLowerCase()} leave request already exists for these dates`,
        'LEAVE_OVERLAP',
      );
    }

    if (leaveType.requiresBalance) {
      await ensureEmployeeLeaveBalancesForYear(tx, actor.companyId, targetEmployee.id, leaveYear);
      const balance = await tx.leaveBalance.findUnique({
        where: {
          employeeId_leaveTypeId_year: {
            employeeId: targetEmployee.id,
            leaveTypeId: leaveType.id,
            year: leaveYear,
          },
        },
      });

      const available =
        (balance?.allocatedDays ?? 0) - (balance?.usedDays ?? 0) - (balance?.pendingDays ?? 0);
      if (!balance || available < totalDays) {
        throw new ValidationError(
          `Insufficient ${leaveType.name} balance (available: ${Math.max(0, available)}, requested: ${totalDays})`,
          'INSUFFICIENT_LEAVE_BALANCE',
        );
      }

      await tx.leaveBalance.update({
        where: { id: balance.id },
        data: { pendingDays: balance.pendingDays + totalDays },
      });
    }

    const request = await tx.leaveRequest.create({
      data: {
        companyId: actor.companyId,
        employeeId: targetEmployee.id,
        departmentId: targetEmployee.departmentId,
        ...(hasPrismaModel(prisma, 'branch') ? { branchId: targetBranchId } : {}),
        leaveTypeId: leaveType.id,
        startDate,
        endDate,
        totalDays,
        reason: input.reason,
        status: LeaveRequestStatus.PENDING,
        createdById: actor.userId,
      },
      include: buildLeaveRequestInclude(prisma),
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'LEAVE_REQUEST_SUBMITTED',
      entityType: 'LEAVE_REQUEST',
      entityId: request.id,
      metadata: {
        employeeId: targetEmployee.id,
        employeeCode: targetEmployee.employeeCode,
        departmentId: targetEmployee.departmentId,
        branchId: targetBranchId,
        leaveTypeId: leaveType.id,
        leaveTypeCode: leaveType.code,
        startDate: input.startDate,
        endDate: input.endDate,
        totalDays,
        reason: input.reason,
      },
      context,
    });

    let approvalSubmission: Awaited<ReturnType<typeof createAndSubmitApprovalRequestTx>> | null =
      null;
    if (hasPrismaModel(prisma, 'workflow')) {
      const matchedWorkflow = await findMatchingActiveWorkflow(tx, {
        companyId: actor.companyId,
        applicableModule: HR_MODULE_CODES.LEAVE,
        requestType: 'LEAVE_REQUEST',
        branchId: targetBranchId,
        departmentId: targetEmployee.departmentId,
      });
      if (matchedWorkflow) {
        approvalSubmission = await createAndSubmitApprovalRequestTx(tx, {
          companyId: actor.companyId,
          actor,
          skipSourceValidation: true,
          input: {
            workflowId: matchedWorkflow.id,
            sourceModule: HR_MODULE_CODES.LEAVE,
            requestType: 'LEAVE_REQUEST',
            sourceRecordId: request.id,
            branchId: targetBranchId,
            departmentId: targetEmployee.departmentId,
            description: `Leave request (${leaveType.code}, ${totalDays} day(s)): ${input.reason}`,
            asDraft: false,
          },
          context,
        });
      }
    }

    return { request, approvalSubmission };
  });

  if (created.approvalSubmission) {
    await notifyActiveStepApprovers(
      prisma,
      {},
      {
        companyId: actor.companyId,
        approvalRequest: created.approvalSubmission.approvalRequest,
        stepNumber: 1,
        stepTemplates: created.approvalSubmission.firstStepTemplates,
      },
    );
    return {
      ...toLeaveRequestSummary(created.request),
      approvalRequestId: created.approvalSubmission.approvalRequest.id,
      approvalRequestCode: created.approvalSubmission.approvalRequest.requestCode,
    };
  }

  return toLeaveRequestSummary(created.request);
}

export async function getMyLeaveRequests(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListLeaveRequestsQuery,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const employee = await requireEmployeeForActor(prisma, actor);

  const where: Prisma.LeaveRequestWhereInput = {
    companyId: actor.companyId,
    employeeId: employee.id,
    ...(query.status ? { status: query.status } : {}),
    ...(query.leaveTypeId ? { leaveTypeId: query.leaveTypeId } : {}),
    ...(query.startDate ? { endDate: { gte: parseCalendarDate(query.startDate) } } : {}),
    ...(query.endDate ? { startDate: { lte: parseCalendarDate(query.endDate) } } : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, requests] = await Promise.all([
    prisma.leaveRequest.count({ where }),
    prisma.leaveRequest.findMany({
      where,
      include: buildLeaveRequestInclude(prisma),
      orderBy: { createdAt: 'desc' },
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: requests.map(toLeaveRequestSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function listLeaveRequests(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListLeaveRequestsQuery,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const action = query.format === 'csv' ? 'EXPORT' : 'READ';
  if (query.departmentId) {
    const dept = await prisma.department.findFirst({
      where: { id: query.departmentId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
  }

  const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: HR_MODULE_CODES.LEAVE,
    action,
    requestedBranchId: query.branchId,
    requestedDepartmentId: query.departmentId,
  });
  const authorizedDeptIds = scope.departmentIds;
  const authorizedBranchIds = scope.branchIds;

  const where: Prisma.LeaveRequestWhereInput = {
    companyId: actor.companyId,
    ...(authorizedDeptIds !== null
      ? {
          OR: [
            { departmentId: { in: authorizedDeptIds } },
            {
              employee: {
                employeeDepartments: { some: { departmentId: { in: authorizedDeptIds } } },
              },
            },
          ],
        }
      : {}),
    ...(authorizedBranchIds !== null ? { branchId: { in: authorizedBranchIds } } : {}),
    ...(query.employeeId ? { employeeId: query.employeeId } : {}),
    ...(query.leaveTypeId ? { leaveTypeId: query.leaveTypeId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.startDate ? { endDate: { gte: parseCalendarDate(query.startDate) } } : {}),
    ...(query.endDate ? { startDate: { lte: parseCalendarDate(query.endDate) } } : {}),
    ...(query.search
      ? {
          employee: {
            OR: [
              { employeeCode: { contains: query.search, mode: 'insensitive' } },
              { user: { name: { contains: query.search, mode: 'insensitive' } } },
              { user: { email: { contains: query.search, mode: 'insensitive' } } },
            ],
          },
        }
      : {}),
  };

  if (query.format === 'csv') {
    const records = await prisma.leaveRequest.findMany({
      where,
      include: buildLeaveRequestInclude(prisma),
      orderBy: { createdAt: 'desc' },
      take: 1000,
    });

    await recordAuditLog(prisma, {
      actorId: actor.userId,
      action: 'LEAVE_REQUESTS_EXPORTED',
      entityType: 'LEAVE_REQUEST',
      metadata: {
        count: records.length,
        status: query.status ?? null,
        departmentId: query.departmentId ?? null,
      },
      context,
    });

    const headers = [
      'Employee ID',
      'Employee Name',
      'Department',
      'Leave Type',
      'Start Date',
      'End Date',
      'Total Days',
      'Status',
      'Reason',
      'Reviewed By',
      'Review Comment',
    ];
    const rows = records.map((r) => {
      const s = toLeaveRequestSummary(r);
      return [
        s.employeeCode,
        s.employeeName,
        s.department.name,
        `${s.leaveType.name} (${s.leaveType.code})`,
        s.startDate,
        s.endDate,
        s.totalDays,
        s.status,
        s.reason,
        s.reviewedBy?.name ?? '',
        s.reviewComment ?? '',
      ];
    });

    return {
      contentType: 'text/csv; charset=utf-8',
      filename: `leave-requests-${formatCalendarDate(new Date())}.csv`,
      body: buildCsvDocument(headers, rows),
    };
  }

  const skip = (query.page - 1) * query.limit;
  const [total, requests] = await Promise.all([
    prisma.leaveRequest.count({ where }),
    prisma.leaveRequest.findMany({
      where,
      include: buildLeaveRequestInclude(prisma),
      orderBy: { createdAt: 'desc' },
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: requests.map(toLeaveRequestSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getLeaveRequestById(
  prisma: PrismaClient,
  actor: AuthContext,
  requestId: string,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const request = await prisma.leaveRequest.findFirst({
    where: { id: requestId, companyId: actor.companyId },
    include: leaveRequestInclude,
  });

  if (!request) {
    throw new NotFoundError('Leave request not found', 'LEAVE_REQUEST_NOT_FOUND');
  }

  if (request.employee.userId !== actor.userId && !hasFullCompanyAuthority(actor)) {
    const deptIds = getEmployeeDepartmentIds({
      departmentId: request.departmentId,
      employeeDepartments: request.employee.employeeDepartments,
    });
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.LEAVE,
      'READ',
      deptIds,
    );
  }

  return toLeaveRequestSummary(request);
}

export async function updateLeaveRequest(
  prisma: PrismaClient,
  actor: AuthContext,
  requestId: string,
  input: UpdateLeaveRequestInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const existing = await prisma.leaveRequest.findFirst({
    where: { id: requestId, companyId: actor.companyId },
    include: leaveRequestInclude,
  });
  if (!existing) {
    throw new NotFoundError('Leave request not found', 'LEAVE_REQUEST_NOT_FOUND');
  }

  if (existing.employee.userId !== actor.userId && !hasFullCompanyAuthority(actor)) {
    const deptIds = getEmployeeDepartmentIds({
      departmentId: existing.departmentId,
      employeeDepartments: existing.employee.employeeDepartments,
    });
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.LEAVE,
      'EDIT',
      deptIds,
    );
  }

  if (existing.status !== LeaveRequestStatus.PENDING) {
    throw new ConflictError(
      'Only pending leave requests can be modified',
      'LEAVE_ALREADY_PROCESSED',
    );
  }

  const nextLeaveType = input.leaveTypeId
    ? await prisma.leaveType.findFirst({
        where: { id: input.leaveTypeId, companyId: actor.companyId },
      })
    : existing.leaveType;

  if (!nextLeaveType) {
    throw new NotFoundError('Leave type not found', 'LEAVE_TYPE_NOT_FOUND');
  }
  if (!nextLeaveType.isActive) {
    throw new ValidationError('Cannot switch to an inactive leave type', 'INACTIVE_LEAVE_TYPE');
  }

  const nextStartDate = input.startDate
    ? parseCalendarDate(input.startDate)
    : existing.startDate;
  const nextEndDate = input.endDate ? parseCalendarDate(input.endDate) : existing.endDate;
  const nextTotalDays = calculateInclusiveCalendarDays(nextStartDate, nextEndDate);

  const oldYear = existing.startDate.getUTCFullYear();
  const newYear = nextStartDate.getUTCFullYear();

  const updated = await prisma.$transaction(async (tx) => {
    const overlap = await tx.leaveRequest.findFirst({
      where: {
        id: { not: existing.id },
        employeeId: existing.employeeId,
        status: { in: [LeaveRequestStatus.PENDING, LeaveRequestStatus.APPROVED] },
        startDate: { lte: nextEndDate },
        endDate: { gte: nextStartDate },
      },
    });
    if (overlap) {
      throw new ConflictError(
        `An overlapping ${overlap.status.toLowerCase()} leave request already exists`,
        'LEAVE_OVERLAP',
      );
    }

    if (existing.leaveType.requiresBalance) {
      const oldBalance = await tx.leaveBalance.findUnique({
        where: {
          employeeId_leaveTypeId_year: {
            employeeId: existing.employeeId,
            leaveTypeId: existing.leaveTypeId,
            year: oldYear,
          },
        },
      });
      if (oldBalance) {
        await tx.leaveBalance.update({
          where: { id: oldBalance.id },
          data: { pendingDays: Math.max(0, oldBalance.pendingDays - existing.totalDays) },
        });
      }
    }

    if (nextLeaveType.requiresBalance) {
      await ensureEmployeeLeaveBalancesForYear(tx, actor.companyId, existing.employeeId, newYear);
      const newBalance = await tx.leaveBalance.findUnique({
        where: {
          employeeId_leaveTypeId_year: {
            employeeId: existing.employeeId,
            leaveTypeId: nextLeaveType.id,
            year: newYear,
          },
        },
      });
      const available =
        (newBalance?.allocatedDays ?? 0) -
        (newBalance?.usedDays ?? 0) -
        (newBalance?.pendingDays ?? 0);
      if (!newBalance || available < nextTotalDays) {
        throw new ValidationError(
          `Insufficient ${nextLeaveType.name} balance (available: ${Math.max(0, available)}, requested: ${nextTotalDays})`,
          'INSUFFICIENT_LEAVE_BALANCE',
        );
      }
      await tx.leaveBalance.update({
        where: { id: newBalance.id },
        data: { pendingDays: newBalance.pendingDays + nextTotalDays },
      });
    }

    const saved = await tx.leaveRequest.update({
      where: { id: existing.id },
      data: {
        leaveTypeId: nextLeaveType.id,
        startDate: nextStartDate,
        endDate: nextEndDate,
        totalDays: nextTotalDays,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
      include: leaveRequestInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'LEAVE_REQUEST_UPDATED',
      entityType: 'LEAVE_REQUEST',
      entityId: existing.id,
      metadata: {
        employeeId: existing.employeeId,
        employeeCode: existing.employee.employeeCode,
        previous: {
          leaveTypeCode: existing.leaveType.code,
          startDate: formatCalendarDate(existing.startDate),
          endDate: formatCalendarDate(existing.endDate),
          totalDays: existing.totalDays,
          reason: existing.reason,
        },
        current: {
          leaveTypeCode: saved.leaveType.code,
          startDate: formatCalendarDate(saved.startDate),
          endDate: formatCalendarDate(saved.endDate),
          totalDays: saved.totalDays,
          reason: saved.reason,
        },
      },
      context,
    });

    return saved;
  });

  return toLeaveRequestSummary(updated);
}

async function assertCanReviewLeaveRequest(
  prisma: PrismaClient,
  actor: AuthContext,
  request: LeaveRequestWithRelations,
): Promise<void> {
  if (request.employee.userId === actor.userId) {
    throw new ForbiddenError(
      'You cannot approve or reject your own leave request',
      'SELF_APPROVAL_DENIED',
    );
  }

  if (hasFullCompanyAuthority(actor)) {
    return;
  }

  const deptIds = getEmployeeDepartmentIds({
    departmentId: request.departmentId,
    employeeDepartments: request.employee.employeeDepartments,
  });

  const reqBranchId = (request as { branchId?: string | null }).branchId;
  await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: HR_MODULE_CODES.LEAVE,
    action: 'APPROVE',
    candidateBranchIds: reqBranchId ? [reqBranchId] : undefined,
    candidateDepartmentIds: deptIds,
  });
}

export async function finalizeApproveLeaveRequestTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    requestId: string;
    comment?: string;
    context?: RequestContext;
  },
) {
  const fresh = await tx.leaveRequest.findFirst({
    where: { id: params.requestId, companyId: params.companyId },
    include: leaveRequestInclude,
  });
  if (!fresh) {
    throw new NotFoundError('Leave request not found', 'LEAVE_REQUEST_NOT_FOUND');
  }
  if (fresh.status !== LeaveRequestStatus.PENDING) {
    throw new ConflictError(
      `Leave request has already been ${fresh.status.toLowerCase()}`,
      'LEAVE_ALREADY_PROCESSED',
    );
  }

  if (fresh.leaveType.requiresBalance) {
    const year = fresh.startDate.getUTCFullYear();
    await ensureEmployeeLeaveBalancesForYear(tx, params.companyId, fresh.employeeId, year);
    const balance = await tx.leaveBalance.findUnique({
      where: {
        employeeId_leaveTypeId_year: {
          employeeId: fresh.employeeId,
          leaveTypeId: fresh.leaveTypeId,
          year,
        },
      },
    });
    if (balance) {
      await tx.leaveBalance.update({
        where: { id: balance.id },
        data: {
          pendingDays: Math.max(0, balance.pendingDays - fresh.totalDays),
          usedDays: balance.usedDays + fresh.totalDays,
        },
      });
    }
  }

  const updated = await tx.leaveRequest.update({
    where: { id: fresh.id },
    data: {
      status: LeaveRequestStatus.APPROVED,
      reviewedById: params.actorUserId,
      reviewedAt: new Date(),
      reviewComment: params.comment ?? null,
    },
    include: leaveRequestInclude,
  });

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'LEAVE_REQUEST_APPROVED',
    entityType: 'LEAVE_REQUEST',
    entityId: updated.id,
    metadata: {
      employeeId: updated.employeeId,
      employeeCode: updated.employee.employeeCode,
      departmentId: updated.departmentId,
      leaveTypeCode: updated.leaveType.code,
      startDate: formatCalendarDate(updated.startDate),
      endDate: formatCalendarDate(updated.endDate),
      totalDays: updated.totalDays,
      comment: params.comment ?? null,
    },
    context: params.context,
  });

  return updated;
}

export async function approveLeaveRequest(
  prisma: PrismaClient,
  actor: AuthContext,
  requestId: string,
  comment?: string,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const existing = await prisma.leaveRequest.findFirst({
    where: { id: requestId, companyId: actor.companyId },
    include: leaveRequestInclude,
  });

  if (!existing) {
    throw new NotFoundError('Leave request not found', 'LEAVE_REQUEST_NOT_FOUND');
  }

  if (hasPrismaModel(prisma, 'approvalRequest')) {
    const activeApproval = await prisma.approvalRequest.findFirst({
      where: {
        companyId: actor.companyId,
        sourceModule: HR_MODULE_CODES.LEAVE,
        requestType: 'LEAVE_REQUEST',
        sourceRecordId: existing.id,
        status: { in: ['PENDING', 'IN_PROGRESS', 'RETURNED_FOR_CORRECTION'] },
      },
      select: { id: true },
    });
    if (activeApproval) {
      await approveApprovalRequest(prisma, {}, actor, activeApproval.id, { remarks: comment }, context);
      const refreshed = await prisma.leaveRequest.findFirst({
        where: { id: existing.id },
        include: leaveRequestInclude,
      });
      return toLeaveRequestSummary(refreshed!);
    }
  }

  await assertCanReviewLeaveRequest(prisma, actor, existing);

  const approved = await prisma.$transaction((tx) =>
    finalizeApproveLeaveRequestTx(tx, {
      companyId: actor.companyId,
      actorUserId: actor.userId,
      requestId: existing.id,
      comment,
      context,
    }),
  );

  return toLeaveRequestSummary(approved);
}

export async function finalizeRejectLeaveRequestTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    requestId: string;
    reason: string;
    context?: RequestContext;
  },
) {
  const fresh = await tx.leaveRequest.findFirst({
    where: { id: params.requestId, companyId: params.companyId },
    include: leaveRequestInclude,
  });
  if (!fresh) {
    throw new NotFoundError('Leave request not found', 'LEAVE_REQUEST_NOT_FOUND');
  }
  if (fresh.status !== LeaveRequestStatus.PENDING) {
    throw new ConflictError(
      `Leave request has already been ${fresh.status.toLowerCase()}`,
      'LEAVE_ALREADY_PROCESSED',
    );
  }

  if (fresh.leaveType.requiresBalance) {
    const year = fresh.startDate.getUTCFullYear();
    const balance = await tx.leaveBalance.findUnique({
      where: {
        employeeId_leaveTypeId_year: {
          employeeId: fresh.employeeId,
          leaveTypeId: fresh.leaveTypeId,
          year,
        },
      },
    });
    if (balance) {
      await tx.leaveBalance.update({
        where: { id: balance.id },
        data: {
          pendingDays: Math.max(0, balance.pendingDays - fresh.totalDays),
        },
      });
    }
  }

  const updated = await tx.leaveRequest.update({
    where: { id: fresh.id },
    data: {
      status: LeaveRequestStatus.REJECTED,
      reviewedById: params.actorUserId,
      reviewedAt: new Date(),
      reviewComment: params.reason,
    },
    include: leaveRequestInclude,
  });

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'LEAVE_REQUEST_REJECTED',
    entityType: 'LEAVE_REQUEST',
    entityId: updated.id,
    metadata: {
      employeeId: updated.employeeId,
      employeeCode: updated.employee.employeeCode,
      departmentId: updated.departmentId,
      leaveTypeCode: updated.leaveType.code,
      startDate: formatCalendarDate(updated.startDate),
      endDate: formatCalendarDate(updated.endDate),
      totalDays: updated.totalDays,
      rejectionReason: params.reason,
    },
    context: params.context,
  });

  return updated;
}

export async function rejectLeaveRequest(
  prisma: PrismaClient,
  actor: AuthContext,
  requestId: string,
  reason: string,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const existing = await prisma.leaveRequest.findFirst({
    where: { id: requestId, companyId: actor.companyId },
    include: leaveRequestInclude,
  });

  if (!existing) {
    throw new NotFoundError('Leave request not found', 'LEAVE_REQUEST_NOT_FOUND');
  }

  if (hasPrismaModel(prisma, 'approvalRequest')) {
    const activeApproval = await prisma.approvalRequest.findFirst({
      where: {
        companyId: actor.companyId,
        sourceModule: HR_MODULE_CODES.LEAVE,
        requestType: 'LEAVE_REQUEST',
        sourceRecordId: existing.id,
        status: { in: ['PENDING', 'IN_PROGRESS', 'RETURNED_FOR_CORRECTION'] },
      },
      select: { id: true },
    });
    if (activeApproval) {
      await rejectApprovalRequest(prisma, {}, actor, activeApproval.id, { remarks: reason }, context);
      const refreshed = await prisma.leaveRequest.findFirst({
        where: { id: existing.id },
        include: leaveRequestInclude,
      });
      return toLeaveRequestSummary(refreshed!);
    }
  }

  await assertCanReviewLeaveRequest(prisma, actor, existing);

  const rejected = await prisma.$transaction((tx) =>
    finalizeRejectLeaveRequestTx(tx, {
      companyId: actor.companyId,
      actorUserId: actor.userId,
      requestId: existing.id,
      reason,
      context,
    }),
  );

  return toLeaveRequestSummary(rejected);
}

export async function cancelLeaveRequest(
  prisma: PrismaClient,
  actor: AuthContext,
  requestId: string,
  reason?: string,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const existing = await prisma.leaveRequest.findFirst({
    where: { id: requestId, companyId: actor.companyId },
    include: leaveRequestInclude,
  });

  if (!existing) {
    throw new NotFoundError('Leave request not found', 'LEAVE_REQUEST_NOT_FOUND');
  }

  const isOwner = existing.employee.userId === actor.userId;
  if (!isOwner && !hasFullCompanyAuthority(actor)) {
    const deptIds = getEmployeeDepartmentIds({
      departmentId: existing.departmentId,
      employeeDepartments: existing.employee.employeeDepartments,
    });
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.LEAVE,
      'EDIT',
      deptIds,
    );
  }

  if (
    existing.status === LeaveRequestStatus.REJECTED ||
    existing.status === LeaveRequestStatus.CANCELLED
  ) {
    throw new ConflictError(
      `Cannot cancel a leave request that is already ${existing.status.toLowerCase()}`,
      'LEAVE_ALREADY_PROCESSED',
    );
  }

  if (isOwner && existing.status === LeaveRequestStatus.APPROVED && !hasFullCompanyAuthority(actor)) {
    throw new ForbiddenError(
      'Approved leave requests can only be cancelled by an authorized HR approver',
      'INSUFFICIENT_PERMISSION',
    );
  }

  const cancelled = await prisma.$transaction(async (tx) => {
    if (existing.leaveType.requiresBalance) {
      const year = existing.startDate.getUTCFullYear();
      const balance = await tx.leaveBalance.findUnique({
        where: {
          employeeId_leaveTypeId_year: {
            employeeId: existing.employeeId,
            leaveTypeId: existing.leaveTypeId,
            year,
          },
        },
      });
      if (balance) {
        await tx.leaveBalance.update({
          where: { id: balance.id },
          data: {
            ...(existing.status === LeaveRequestStatus.PENDING
              ? { pendingDays: Math.max(0, balance.pendingDays - existing.totalDays) }
              : { usedDays: Math.max(0, balance.usedDays - existing.totalDays) }),
          },
        });
      }
    }

    const updated = await tx.leaveRequest.update({
      where: { id: existing.id },
      data: {
        status: LeaveRequestStatus.CANCELLED,
        reviewComment: reason ?? existing.reviewComment,
      },
      include: leaveRequestInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'LEAVE_REQUEST_CANCELLED',
      entityType: 'LEAVE_REQUEST',
      entityId: updated.id,
      metadata: {
        employeeId: updated.employeeId,
        employeeCode: updated.employee.employeeCode,
        previousStatus: existing.status,
        reason: reason ?? null,
      },
      context,
    });

    return updated;
  });

  return toLeaveRequestSummary(cancelled);
}

export async function deleteLeaveRequest(
  prisma: PrismaClient,
  actor: AuthContext,
  requestId: string,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const existing = await prisma.leaveRequest.findFirst({
    where: { id: requestId, companyId: actor.companyId },
    include: leaveRequestInclude,
  });

  if (!existing) {
    throw new NotFoundError('Leave request not found', 'LEAVE_REQUEST_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    const deptIds = getEmployeeDepartmentIds({
      departmentId: existing.departmentId,
      employeeDepartments: existing.employee.employeeDepartments,
    });
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.LEAVE,
      'DELETE',
      deptIds,
    );
  }

  await prisma.$transaction(async (tx) => {
    if (
      existing.leaveType.requiresBalance &&
      (existing.status === LeaveRequestStatus.PENDING ||
        existing.status === LeaveRequestStatus.APPROVED)
    ) {
      const year = existing.startDate.getUTCFullYear();
      const balance = await tx.leaveBalance.findUnique({
        where: {
          employeeId_leaveTypeId_year: {
            employeeId: existing.employeeId,
            leaveTypeId: existing.leaveTypeId,
            year,
          },
        },
      });
      if (balance) {
        await tx.leaveBalance.update({
          where: { id: balance.id },
          data: {
            ...(existing.status === LeaveRequestStatus.PENDING
              ? { pendingDays: Math.max(0, balance.pendingDays - existing.totalDays) }
              : { usedDays: Math.max(0, balance.usedDays - existing.totalDays) }),
          },
        });
      }
    }

    await tx.leaveRequest.delete({ where: { id: existing.id } });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'LEAVE_REQUEST_DELETED',
      entityType: 'LEAVE_REQUEST',
      entityId: existing.id,
      metadata: {
        employeeId: existing.employeeId,
        employeeCode: existing.employee.employeeCode,
        previousStatus: existing.status,
      },
      context,
    });
  });

  return { deleted: true, id: existing.id };
}
