import { AttendanceStatus, LeaveRequestStatus, Prisma, PrismaClient } from '@prisma/client';
import { AuthContext } from '../../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../../services/audit.service';
import {
  assertActorHasModulePermissionInAnyDepartment,
  assertDepartmentModulePermission,
  hasFullCompanyAuthority,
  hasPrismaModel,
  resolveActorBranchOrDepartmentScope,
} from '../../../services/permission.service';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../../utils/errors';
import { ensureHrBootstrap } from '../hr.bootstrap';
import { HR_MODULE_CODES } from '../hr.constants';
import {
  buildCsvDocument,
  computeLateArrival,
  computeWorkingMinutes,
  enumerateCalendarDates,
  formatCalendarDate,
  formatWorkingHours,
  getCompanyCalendarDate,
  getEmployeeDepartmentIds,
  getMonthDateRange,
  parseCalendarDate,
  requireEmployeeForActor,
} from '../hr.utils';
import {
  AttendanceCheckInInput,
  AttendanceCheckOutInput,
  AttendanceReportQuery,
  CorrectAttendanceInput,
  DailyAttendanceQuery,
  ListAttendanceQuery,
  MarkAttendanceInput,
  MonthlyAttendanceQuery,
  UpdateHrSettingsInput,
} from '../hr.validation';
import { submitApprovalRequest } from '../../workflow/approval.service';
import { findMatchingActiveWorkflow } from '../../workflow/workflow.service';

const attendanceInclude = {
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
  correctedBy: {
    select: {
      id: true,
      name: true,
      email: true,
    },
  },
} satisfies Prisma.AttendanceRecordInclude;

type AttendanceWithRelations = Prisma.AttendanceRecordGetPayload<{
  include: typeof attendanceInclude;
}>;

function buildAttendanceInclude(db: PrismaClient | Prisma.TransactionClient) {
  return {
    ...attendanceInclude,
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

async function resolveTargetEmployeeBranchId(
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
      throw new ValidationError('Cannot record attendance for an inactive branch', 'INACTIVE_BRANCH');
    }
    const assignment = await prisma.employeeBranchAssignment.findFirst({
      where: {
        companyId,
        employeeId,
        branchId: requestedBranchId,
        status: 'ACTIVE',
      },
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

  const activeAssignment = await prisma.employeeBranchAssignment.findFirst({
    where: {
      companyId,
      employeeId,
      status: 'ACTIVE',
      branch: { isActive: true },
    },
    orderBy: [{ isPrimary: 'desc' }, { assignmentStartDate: 'asc' }],
    select: { branchId: true },
  });
  return activeAssignment?.branchId ?? null;
}

export function toAttendanceSummary(record: AttendanceWithRelations & { branch?: any }) {
  const duration = formatWorkingHours(record.workingMinutes);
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
    attendanceDate: formatCalendarDate(record.attendanceDate),
    checkInAt: record.checkInAt,
    checkOutAt: record.checkOutAt,
    status: record.status,
    isLate: record.isLate,
    lateMinutes: record.lateMinutes,
    workingMinutes: record.workingMinutes,
    workingHours: duration.workingHours,
    formattedDuration: duration.formattedDuration,
    notes: record.notes,
    isCorrected: record.isCorrected,
    correctionReason: record.correctionReason,
    correctedBy: record.correctedBy
      ? {
          id: record.correctedBy.id,
          name: record.correctedBy.name,
          email: record.correctedBy.email,
        }
      : null,
    correctedAt: record.correctedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export async function getHrSettings(prisma: PrismaClient, actor: AuthContext) {
  const settings = await ensureHrBootstrap(prisma, actor.companyId);
  return settings;
}

export async function updateHrSettings(
  prisma: PrismaClient,
  actor: AuthContext,
  input: UpdateHrSettingsInput,
  context?: RequestContext,
) {
  if (!hasFullCompanyAuthority(actor)) {
    throw new ForbiddenError(
      'Only Super Admin or unrestricted Admin can update company HR settings',
      'INSUFFICIENT_ROLE',
    );
  }

  const existing = await ensureHrBootstrap(prisma, actor.companyId);
  const updated = await prisma.$transaction(async (tx) => {
    const next = await tx.hrSettings.update({
      where: { companyId: actor.companyId },
      data: {
        ...(input.workStartTime !== undefined ? { workStartTime: input.workStartTime } : {}),
        ...(input.workEndTime !== undefined ? { workEndTime: input.workEndTime } : {}),
        ...(input.lateGraceMinutes !== undefined ? { lateGraceMinutes: input.lateGraceMinutes } : {}),
        ...(input.standardWorkMinutes !== undefined
          ? { standardWorkMinutes: input.standardWorkMinutes }
          : {}),
        ...(input.halfDayMinutes !== undefined ? { halfDayMinutes: input.halfDayMinutes } : {}),
        ...(input.timezoneOffsetMinutes !== undefined
          ? { timezoneOffsetMinutes: input.timezoneOffsetMinutes }
          : {}),
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'HR_SETTINGS_UPDATED',
      entityType: 'HR_SETTINGS',
      entityId: actor.companyId,
      metadata: {
        previous: {
          workStartTime: existing.workStartTime,
          workEndTime: existing.workEndTime,
          lateGraceMinutes: existing.lateGraceMinutes,
          standardWorkMinutes: existing.standardWorkMinutes,
          halfDayMinutes: existing.halfDayMinutes,
          timezoneOffsetMinutes: existing.timezoneOffsetMinutes,
        },
        current: {
          workStartTime: next.workStartTime,
          workEndTime: next.workEndTime,
          lateGraceMinutes: next.lateGraceMinutes,
          standardWorkMinutes: next.standardWorkMinutes,
          halfDayMinutes: next.halfDayMinutes,
          timezoneOffsetMinutes: next.timezoneOffsetMinutes,
        },
      },
      context,
    });

    return next;
  });

  return updated;
}

export async function checkInAttendance(
  prisma: PrismaClient,
  actor: AuthContext,
  input: AttendanceCheckInInput,
  context?: RequestContext,
) {
  const settings = await ensureHrBootstrap(prisma, actor.companyId);
  const employee = await requireEmployeeForActor(prisma, actor);

  let targetDepartmentId = employee.departmentId;
  if (input.departmentId) {
    const allowedDeptIds = getEmployeeDepartmentIds(employee);
    if (!allowedDeptIds.includes(input.departmentId)) {
      throw new ValidationError(
        'Employee is not assigned to the specified department',
        'EMPLOYEE_NOT_IN_DEPARTMENT',
      );
    }
    targetDepartmentId = input.departmentId;
  }

  const targetBranchId = await resolveTargetEmployeeBranchId(
    prisma,
    actor.companyId,
    employee.id,
    input.branchId,
  );

  const now = new Date();
  const attendanceDate = getCompanyCalendarDate(now, settings.timezoneOffsetMinutes);

  const created = await prisma.$transaction(async (tx) => {
    const openSession = await tx.attendanceRecord.findFirst({
      where: {
        employeeId: employee.id,
        checkInAt: { not: null },
        checkOutAt: null,
      },
      orderBy: { checkInAt: 'desc' },
    });

    if (openSession) {
      throw new ConflictError(
        'You are already checked in and must check out before checking in again',
        'ALREADY_CHECKED_IN',
      );
    }

    const existingToday = await tx.attendanceRecord.findUnique({
      where: {
        employeeId_attendanceDate: {
          employeeId: employee.id,
          attendanceDate,
        },
      },
    });

    if (existingToday) {
      throw new ConflictError(
        'Attendance has already been recorded for today',
        'ATTENDANCE_ALREADY_RECORDED',
      );
    }

    const lateInfo = computeLateArrival({
      checkInAt: now,
      attendanceDate,
      workStartTime: settings.workStartTime,
      lateGraceMinutes: settings.lateGraceMinutes,
      timezoneOffsetMinutes: settings.timezoneOffsetMinutes,
    });

    const record = await tx.attendanceRecord.create({
      data: {
        companyId: actor.companyId,
        employeeId: employee.id,
        departmentId: targetDepartmentId,
        ...(hasPrismaModel(prisma, 'branch') ? { branchId: targetBranchId } : {}),
        attendanceDate,
        checkInAt: now,
        checkOutAt: null,
        status: AttendanceStatus.PRESENT,
        isLate: lateInfo.isLate,
        lateMinutes: lateInfo.lateMinutes,
        workingMinutes: 0,
        notes: input.notes ?? null,
      },
      include: buildAttendanceInclude(prisma),
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'ATTENDANCE_CHECKED_IN',
      entityType: 'ATTENDANCE',
      entityId: record.id,
      metadata: {
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        departmentId: targetDepartmentId,
        branchId: targetBranchId,
        attendanceDate: formatCalendarDate(attendanceDate),
        checkInAt: now.toISOString(),
        isLate: lateInfo.isLate,
        lateMinutes: lateInfo.lateMinutes,
      },
      context,
    });

    return record;
  });

  return toAttendanceSummary(created);
}

export async function checkOutAttendance(
  prisma: PrismaClient,
  actor: AuthContext,
  input: AttendanceCheckOutInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const employee = await requireEmployeeForActor(prisma, actor);

  const now = new Date();

  const updated = await prisma.$transaction(async (tx) => {
    const openSession = await tx.attendanceRecord.findFirst({
      where: {
        employeeId: employee.id,
        checkInAt: { not: null },
        checkOutAt: null,
      },
      orderBy: { checkInAt: 'desc' },
    });

    if (!openSession || !openSession.checkInAt) {
      throw new ConflictError(
        'No active check-in session found to check out from',
        'NOT_CHECKED_IN',
      );
    }

    const workingMinutes = computeWorkingMinutes(openSession.checkInAt, now);
    const mergedNotes = input.notes
      ? openSession.notes
        ? `${openSession.notes} | Checkout: ${input.notes}`
        : input.notes
      : openSession.notes;

    const record = await tx.attendanceRecord.update({
      where: { id: openSession.id },
      data: {
        checkOutAt: now,
        workingMinutes,
        notes: mergedNotes,
      },
      include: attendanceInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'ATTENDANCE_CHECKED_OUT',
      entityType: 'ATTENDANCE',
      entityId: record.id,
      metadata: {
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        attendanceDate: formatCalendarDate(record.attendanceDate),
        checkInAt: record.checkInAt?.toISOString() ?? null,
        checkOutAt: now.toISOString(),
        workingMinutes,
      },
      context,
    });

    return record;
  });

  return toAttendanceSummary(updated);
}

export async function getMyAttendanceHistory(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListAttendanceQuery,
) {
  const settings = await ensureHrBootstrap(prisma, actor.companyId);
  const employee = await requireEmployeeForActor(prisma, actor);

  const todayDate = getCompanyCalendarDate(new Date(), settings.timezoneOffsetMinutes);

  const dateFilter: Prisma.DateTimeFilter | undefined = query.date
    ? { equals: parseCalendarDate(query.date) }
    : query.startDate || query.endDate
      ? {
          ...(query.startDate ? { gte: parseCalendarDate(query.startDate) } : {}),
          ...(query.endDate ? { lte: parseCalendarDate(query.endDate) } : {}),
        }
      : undefined;

  const where: Prisma.AttendanceRecordWhereInput = {
    companyId: actor.companyId,
    employeeId: employee.id,
    ...(query.status ? { status: query.status } : {}),
    ...(query.isLate !== undefined ? { isLate: query.isLate } : {}),
    ...(dateFilter ? { attendanceDate: dateFilter } : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, records, openSession, todayRecord] = await Promise.all([
    prisma.attendanceRecord.count({ where }),
    prisma.attendanceRecord.findMany({
      where,
      include: attendanceInclude,
      orderBy: [{ attendanceDate: 'desc' }, { createdAt: 'desc' }],
      skip,
      take: query.limit,
    }),
    prisma.attendanceRecord.findFirst({
      where: { employeeId: employee.id, checkInAt: { not: null }, checkOutAt: null },
      include: attendanceInclude,
      orderBy: { checkInAt: 'desc' },
    }),
    prisma.attendanceRecord.findUnique({
      where: {
        employeeId_attendanceDate: {
          employeeId: employee.id,
          attendanceDate: todayDate,
        },
      },
      include: attendanceInclude,
    }),
  ]);

  return {
    items: records.map(toAttendanceSummary),
    openSession: openSession ? toAttendanceSummary(openSession) : null,
    todayRecord: todayRecord ? toAttendanceSummary(todayRecord) : null,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

async function resolveAuthorizedAttendanceScope(
  prisma: PrismaClient,
  actor: AuthContext,
  requestedBranchId?: string,
  requestedDepartmentId?: string,
  action: 'READ' | 'EXPORT' = 'READ',
): Promise<{ departmentIds: string[] | null; branchIds: string[] | null }> {
  if (requestedDepartmentId) {
    const dept = await prisma.department.findFirst({
      where: { id: requestedDepartmentId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
  }

  return resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: HR_MODULE_CODES.ATTENDANCE,
    action,
    requestedBranchId,
    requestedDepartmentId,
  });
}

export async function listAttendanceRecords(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListAttendanceQuery,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const { departmentIds: authorizedDeptIds, branchIds: authorizedBranchIds } =
    await resolveAuthorizedAttendanceScope(
      prisma,
      actor,
      query.branchId,
      query.departmentId,
      'READ',
    );

  const dateFilter: Prisma.DateTimeFilter | undefined = query.date
    ? { equals: parseCalendarDate(query.date) }
    : query.startDate || query.endDate
      ? {
          ...(query.startDate ? { gte: parseCalendarDate(query.startDate) } : {}),
          ...(query.endDate ? { lte: parseCalendarDate(query.endDate) } : {}),
        }
      : undefined;

  const where: Prisma.AttendanceRecordWhereInput = {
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
    ...(query.status ? { status: query.status } : {}),
    ...(query.isLate !== undefined ? { isLate: query.isLate } : {}),
    ...(dateFilter ? { attendanceDate: dateFilter } : {}),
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

  const skip = (query.page - 1) * query.limit;
  const [total, records] = await Promise.all([
    prisma.attendanceRecord.count({ where }),
    prisma.attendanceRecord.findMany({
      where,
      include: buildAttendanceInclude(prisma),
      orderBy: [{ attendanceDate: 'desc' }, { checkInAt: 'desc' }, { createdAt: 'desc' }],
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: records.map(toAttendanceSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getDailyAttendanceSheet(
  prisma: PrismaClient,
  actor: AuthContext,
  query: DailyAttendanceQuery,
) {
  const settings = await ensureHrBootstrap(prisma, actor.companyId);
  const { departmentIds: authorizedDeptIds, branchIds: authorizedBranchIds } =
    await resolveAuthorizedAttendanceScope(
      prisma,
      actor,
      query.branchId,
      query.departmentId,
      'READ',
    );

  const targetDate = query.date
    ? parseCalendarDate(query.date)
    : getCompanyCalendarDate(new Date(), settings.timezoneOffsetMinutes);
  const targetDateStr = formatCalendarDate(targetDate);

  const employeeWhere: Prisma.EmployeeWhereInput = {
    companyId: actor.companyId,
    user: {
      isActive: true,
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    },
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
  };

  const employees = await prisma.employee.findMany({
    where: employeeWhere,
    include: {
      user: { select: { id: true, name: true, email: true, mobileNumber: true } },
      department: { select: { id: true, name: true, code: true } },
    },
    orderBy: { employeeCode: 'asc' },
  });

  const employeeIds = employees.map((e) => e.id);
  const [records, approvedLeaves] = await Promise.all([
    employeeIds.length === 0
      ? []
      : prisma.attendanceRecord.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: employeeIds },
            attendanceDate: targetDate,
          },
          include: attendanceInclude,
        }),
    employeeIds.length === 0
      ? []
      : prisma.leaveRequest.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: employeeIds },
            status: LeaveRequestStatus.APPROVED,
            startDate: { lte: targetDate },
            endDate: { gte: targetDate },
          },
          include: {
            leaveType: { select: { id: true, name: true, code: true } },
          },
        }),
  ]);

  const recordByEmp = new Map(records.map((r) => [r.employeeId, r]));
  const leaveByEmp = new Map(approvedLeaves.map((l) => [l.employeeId, l]));

  const rows = employees
    .map((emp) => {
      const rec = recordByEmp.get(emp.id);
      const leave = leaveByEmp.get(emp.id);

      const resolvedStatus: AttendanceStatus =
        rec?.status ?? (leave ? AttendanceStatus.ON_LEAVE : AttendanceStatus.ABSENT);
      const workingMinutes = rec?.workingMinutes ?? 0;
      const duration = formatWorkingHours(workingMinutes);

      return {
        recordId: rec?.id ?? null,
        employeeId: emp.id,
        employeeCode: emp.employeeCode,
        employeeName: emp.user.name,
        email: emp.user.email,
        designation: emp.designation,
        department: emp.department,
        attendanceDate: targetDateStr,
        status: resolvedStatus,
        checkInAt: rec?.checkInAt ?? null,
        checkOutAt: rec?.checkOutAt ?? null,
        isLate: rec?.isLate ?? false,
        lateMinutes: rec?.lateMinutes ?? 0,
        workingMinutes,
        workingHours: duration.workingHours,
        formattedDuration: duration.formattedDuration,
        isCorrected: rec?.isCorrected ?? false,
        leaveType: leave ? leave.leaveType : null,
      };
    })
    .filter((row) => (query.status ? row.status === query.status : true));

  const summary = {
    totalEmployees: rows.length,
    present: rows.filter((r) => r.status === AttendanceStatus.PRESENT).length,
    halfDay: rows.filter((r) => r.status === AttendanceStatus.HALF_DAY).length,
    onLeave: rows.filter((r) => r.status === AttendanceStatus.ON_LEAVE).length,
    absent: rows.filter((r) => r.status === AttendanceStatus.ABSENT).length,
    lateArrivals: rows.filter((r) => r.isLate).length,
  };

  return {
    date: targetDateStr,
    summary,
    items: rows,
  };
}

export async function getMonthlyAttendanceSummary(
  prisma: PrismaClient,
  actor: AuthContext,
  query: MonthlyAttendanceQuery,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const { departmentIds: authorizedDeptIds, branchIds: authorizedBranchIds } =
    await resolveAuthorizedAttendanceScope(
      prisma,
      actor,
      query.branchId,
      query.departmentId,
      'READ',
    );

  const { startDate, endDate, daysInMonth } = getMonthDateRange(query.year, query.month);
  const allDates = enumerateCalendarDates(startDate, endDate);

  const employees = await prisma.employee.findMany({
    where: {
      companyId: actor.companyId,
      user: { isActive: true },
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
      user: { select: { id: true, name: true, email: true } },
      department: { select: { id: true, name: true, code: true } },
    },
    orderBy: { employeeCode: 'asc' },
  });

  const employeeIds = employees.map((e) => e.id);
  const [records, approvedLeaves] = await Promise.all([
    employeeIds.length === 0
      ? []
      : prisma.attendanceRecord.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: employeeIds },
            attendanceDate: { gte: startDate, lte: endDate },
          },
          orderBy: { attendanceDate: 'asc' },
        }),
    employeeIds.length === 0
      ? []
      : prisma.leaveRequest.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: employeeIds },
            status: LeaveRequestStatus.APPROVED,
            startDate: { lte: endDate },
            endDate: { gte: startDate },
          },
        }),
  ]);

  const recordsByEmpDate = new Map<string, (typeof records)[number]>();
  for (const r of records) {
    recordsByEmpDate.set(`${r.employeeId}:${formatCalendarDate(r.attendanceDate)}`, r);
  }

  const leaveDateSetsByEmp = new Map<string, Set<string>>();
  for (const l of approvedLeaves) {
    const set = leaveDateSetsByEmp.get(l.employeeId) ?? new Set<string>();
    const overlapStart = l.startDate > startDate ? l.startDate : startDate;
    const overlapEnd = l.endDate < endDate ? l.endDate : endDate;
    for (const d of enumerateCalendarDates(overlapStart, overlapEnd)) {
      set.add(d);
    }
    leaveDateSetsByEmp.set(l.employeeId, set);
  }

  const items = employees.map((emp) => {
    let presentDays = 0;
    let halfDays = 0;
    let absentDays = 0;
    let onLeaveDays = 0;
    let lateDays = 0;
    let totalWorkingMinutes = 0;

    const leaveDates = leaveDateSetsByEmp.get(emp.id) ?? new Set<string>();
    const daily = allDates.map((dateStr) => {
      const rec = recordsByEmpDate.get(`${emp.id}:${dateStr}`);
      const status: AttendanceStatus | 'UNMARKED' = rec
        ? rec.status
        : leaveDates.has(dateStr)
          ? AttendanceStatus.ON_LEAVE
          : 'UNMARKED';

      if (status === AttendanceStatus.PRESENT) presentDays++;
      else if (status === AttendanceStatus.HALF_DAY) halfDays++;
      else if (status === AttendanceStatus.ON_LEAVE) onLeaveDays++;
      else if (status === AttendanceStatus.ABSENT) absentDays++;

      if (rec?.isLate) lateDays++;
      if (rec?.workingMinutes) totalWorkingMinutes += rec.workingMinutes;

      return {
        date: dateStr,
        status,
        isLate: rec?.isLate ?? false,
        lateMinutes: rec?.lateMinutes ?? 0,
        workingMinutes: rec?.workingMinutes ?? 0,
        checkInAt: rec?.checkInAt ?? null,
        checkOutAt: rec?.checkOutAt ?? null,
      };
    });

    const totalHours = formatWorkingHours(totalWorkingMinutes);
    const workedDayCount = presentDays + halfDays;
    const averageWorkingHours =
      workedDayCount > 0
        ? Number((totalWorkingMinutes / 60 / workedDayCount).toFixed(2))
        : 0;

    return {
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.user.name,
      designation: emp.designation,
      department: emp.department,
      summary: {
        daysInMonth,
        presentDays,
        halfDays,
        onLeaveDays,
        absentDays,
        lateDays,
        totalWorkingMinutes,
        totalWorkingHours: totalHours.workingHours,
        formattedTotalDuration: totalHours.formattedDuration,
        averageWorkingHours,
      },
      daily,
    };
  });

  return {
    year: query.year,
    month: query.month,
    startDate: formatCalendarDate(startDate),
    endDate: formatCalendarDate(endDate),
    items,
  };
}

export async function generateAttendanceReport(
  prisma: PrismaClient,
  actor: AuthContext,
  query: AttendanceReportQuery,
  context?: RequestContext,
) {
  const settings = await ensureHrBootstrap(prisma, actor.companyId);
  const action = query.format === 'csv' ? 'EXPORT' : 'READ';
  const { departmentIds: authorizedDeptIds, branchIds: authorizedBranchIds } =
    await resolveAuthorizedAttendanceScope(
      prisma,
      actor,
      query.branchId,
      query.departmentId,
      action,
    );

  let startDate: Date;
  let endDate: Date;
  if (query.startDate && query.endDate) {
    startDate = parseCalendarDate(query.startDate);
    endDate = parseCalendarDate(query.endDate);
  } else if (query.year && query.month) {
    const range = getMonthDateRange(query.year, query.month);
    startDate = range.startDate;
    endDate = range.endDate;
  } else {
    const today = getCompanyCalendarDate(new Date(), settings.timezoneOffsetMinutes);
    const range = getMonthDateRange(today.getUTCFullYear(), today.getUTCMonth() + 1);
    startDate = range.startDate;
    endDate = range.endDate;
  }

  if (endDate < startDate) {
    throw new ValidationError('endDate cannot be earlier than startDate', 'INVALID_DATE_RANGE');
  }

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

  const employeeIds = employees.map((e) => e.id);
  const [records, approvedLeaves] = await Promise.all([
    employeeIds.length === 0
      ? []
      : prisma.attendanceRecord.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: employeeIds },
            attendanceDate: { gte: startDate, lte: endDate },
          },
          orderBy: { attendanceDate: 'asc' },
        }),
    employeeIds.length === 0
      ? []
      : prisma.leaveRequest.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: employeeIds },
            status: LeaveRequestStatus.APPROVED,
            startDate: { lte: endDate },
            endDate: { gte: startDate },
          },
        }),
  ]);

  const recordsByEmp = new Map<string, (typeof records)>();
  for (const r of records) {
    const list = recordsByEmp.get(r.employeeId) ?? [];
    list.push(r);
    recordsByEmp.set(r.employeeId, list);
  }

  const leaveDaysByEmp = new Map<string, number>();
  for (const l of approvedLeaves) {
    const overlapStart = l.startDate > startDate ? l.startDate : startDate;
    const overlapEnd = l.endDate < endDate ? l.endDate : endDate;
    const days = enumerateCalendarDates(overlapStart, overlapEnd).length;
    leaveDaysByEmp.set(l.employeeId, (leaveDaysByEmp.get(l.employeeId) ?? 0) + days);
  }

  const reportRows = employees.map((emp) => {
    const empRecords = recordsByEmp.get(emp.id) ?? [];
    const presentDays = empRecords.filter((r) => r.status === AttendanceStatus.PRESENT).length;
    const halfDays = empRecords.filter((r) => r.status === AttendanceStatus.HALF_DAY).length;
    const explicitAbsent = empRecords.filter((r) => r.status === AttendanceStatus.ABSENT).length;
    const explicitOnLeave = empRecords.filter((r) => r.status === AttendanceStatus.ON_LEAVE).length;
    const lateArrivals = empRecords.filter((r) => r.isLate).length;
    const totalLateMinutes = empRecords.reduce((sum, r) => sum + r.lateMinutes, 0);
    const totalWorkingMinutes = empRecords.reduce((sum, r) => sum + r.workingMinutes, 0);
    const duration = formatWorkingHours(totalWorkingMinutes);

    return {
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.user.name,
      email: emp.user.email,
      designation: emp.designation,
      departmentName: emp.department.name,
      isActive: emp.user.isActive,
      presentDays,
      halfDays,
      absentDays: explicitAbsent,
      onLeaveDays: Math.max(explicitOnLeave, leaveDaysByEmp.get(emp.id) ?? 0),
      lateArrivals,
      totalLateMinutes,
      totalWorkingMinutes,
      totalWorkingHours: duration.workingHours,
      formattedTotalDuration: duration.formattedDuration,
    };
  });

  if (query.format === 'csv') {
    await recordAuditLog(prisma, {
      actorId: actor.userId,
      action: 'ATTENDANCE_REPORT_EXPORTED',
      entityType: 'ATTENDANCE',
      metadata: {
        startDate: formatCalendarDate(startDate),
        endDate: formatCalendarDate(endDate),
        departmentId: query.departmentId ?? null,
        employeeId: query.employeeId ?? null,
        rowCount: reportRows.length,
      },
      context,
    });

    const headers = [
      'Employee ID',
      'Employee Name',
      'Email',
      'Designation',
      'Department',
      'Present Days',
      'Half Days',
      'Absent Days',
      'On Leave Days',
      'Late Arrivals',
      'Total Late Minutes',
      'Total Working Hours',
      'Formatted Duration',
    ];
    const csvRows = reportRows.map((r) => [
      r.employeeCode,
      r.employeeName,
      r.email,
      r.designation,
      r.departmentName,
      r.presentDays,
      r.halfDays,
      r.absentDays,
      r.onLeaveDays,
      r.lateArrivals,
      r.totalLateMinutes,
      r.totalWorkingHours,
      r.formattedTotalDuration,
    ]);

    return {
      contentType: 'text/csv; charset=utf-8',
      filename: `attendance-report-${formatCalendarDate(startDate)}-to-${formatCalendarDate(endDate)}.csv`,
      body: buildCsvDocument(headers, csvRows),
    };
  }

  return {
    startDate: formatCalendarDate(startDate),
    endDate: formatCalendarDate(endDate),
    items: reportRows,
  };
}

export async function markAttendanceRecord(
  prisma: PrismaClient,
  actor: AuthContext,
  input: MarkAttendanceInput,
  context?: RequestContext,
) {
  const settings = await ensureHrBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: input.employeeId, companyId: actor.companyId },
    include: {
      user: true,
      employeeDepartments: true,
    },
  });

  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  const targetBranchId = await resolveTargetEmployeeBranchId(
    prisma,
    actor.companyId,
    employee.id,
    input.branchId,
  );

  if (!hasFullCompanyAuthority(actor)) {
    await resolveActorBranchOrDepartmentScope(prisma, actor, {
      moduleCode: HR_MODULE_CODES.ATTENDANCE,
      action: 'WRITE',
      requestedBranchId: input.branchId,
      candidateBranchIds: targetBranchId ? [targetBranchId] : undefined,
      candidateDepartmentIds: getEmployeeDepartmentIds(employee),
    });
  }

  const attendanceDate = parseCalendarDate(input.attendanceDate);
  const checkInAt = input.checkInAt ?? null;
  const checkOutAt = input.checkOutAt ?? null;

  if (checkInAt && checkOutAt && checkOutAt < checkInAt) {
    throw new ValidationError('checkOutAt cannot be earlier than checkInAt', 'INVALID_TIME_RANGE');
  }

  const workingMinutes = computeWorkingMinutes(checkInAt, checkOutAt);
  const lateInfo = checkInAt
    ? computeLateArrival({
        checkInAt,
        attendanceDate,
        workStartTime: settings.workStartTime,
        lateGraceMinutes: settings.lateGraceMinutes,
        timezoneOffsetMinutes: settings.timezoneOffsetMinutes,
      })
    : { isLate: false, lateMinutes: 0 };

  try {
    const created = await prisma.$transaction(async (tx) => {
      const existing = await tx.attendanceRecord.findUnique({
        where: {
          employeeId_attendanceDate: {
            employeeId: employee.id,
            attendanceDate,
          },
        },
      });
      if (existing) {
        throw new ConflictError(
          'Attendance record already exists for this employee and date; use attendance correction instead',
          'ATTENDANCE_ALREADY_EXISTS',
        );
      }

      const record = await tx.attendanceRecord.create({
        data: {
          companyId: actor.companyId,
          employeeId: employee.id,
          departmentId: employee.departmentId,
          ...(hasPrismaModel(prisma, 'branch') ? { branchId: targetBranchId } : {}),
          attendanceDate,
          checkInAt,
          checkOutAt,
          status: input.status,
          isLate: lateInfo.isLate,
          lateMinutes: lateInfo.lateMinutes,
          workingMinutes,
          notes: input.notes ?? null,
          isCorrected: true,
          correctionReason: input.reason,
          correctedById: actor.userId,
          correctedAt: new Date(),
        },
        include: buildAttendanceInclude(prisma),
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'ATTENDANCE_MARKED',
        entityType: 'ATTENDANCE',
        entityId: record.id,
        metadata: {
          employeeId: employee.id,
          employeeCode: employee.employeeCode,
          attendanceDate: input.attendanceDate,
          status: input.status,
          reason: input.reason,
          workingMinutes,
        },
        context,
      });

      return record;
    });

    return toAttendanceSummary(created);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new ConflictError('Attendance record already exists for this date', 'ATTENDANCE_ALREADY_EXISTS');
    }
    throw err;
  }
}

export async function finalizeAttendanceCorrectionTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    attendanceId: string;
    input: CorrectAttendanceInput;
    context?: RequestContext;
  },
) {
  const settings = await tx.hrSettings.findUnique({
    where: { companyId: params.companyId },
  });
  const workStartTime = settings?.workStartTime ?? '09:30';
  const lateGraceMinutes = settings?.lateGraceMinutes ?? 15;
  const timezoneOffsetMinutes = settings?.timezoneOffsetMinutes ?? 330;

  const existing = await tx.attendanceRecord.findFirst({
    where: { id: params.attendanceId, companyId: params.companyId },
    include: attendanceInclude,
  });
  if (!existing) {
    throw new NotFoundError('Attendance record not found', 'ATTENDANCE_NOT_FOUND');
  }

  const nextCheckInAt =
    params.input.checkInAt !== undefined ? params.input.checkInAt : existing.checkInAt;
  const nextCheckOutAt =
    params.input.checkOutAt !== undefined ? params.input.checkOutAt : existing.checkOutAt;

  if (nextCheckInAt && nextCheckOutAt && nextCheckOutAt < nextCheckInAt) {
    throw new ValidationError('checkOutAt cannot be earlier than checkInAt', 'INVALID_TIME_RANGE');
  }

  const nextWorkingMinutes = computeWorkingMinutes(nextCheckInAt, nextCheckOutAt);

  let nextIsLate = existing.isLate;
  let nextLateMinutes = existing.lateMinutes;
  if (params.input.isLate !== undefined || params.input.lateMinutes !== undefined) {
    nextIsLate = params.input.isLate ?? (params.input.lateMinutes ? params.input.lateMinutes > 0 : false);
    nextLateMinutes = params.input.lateMinutes ?? (nextIsLate ? Math.max(1, existing.lateMinutes) : 0);
  } else if (params.input.checkInAt !== undefined) {
    const recomputed = nextCheckInAt
      ? computeLateArrival({
          checkInAt: nextCheckInAt,
          attendanceDate: existing.attendanceDate,
          workStartTime,
          lateGraceMinutes,
          timezoneOffsetMinutes,
        })
      : { isLate: false, lateMinutes: 0 };
    nextIsLate = recomputed.isLate;
    nextLateMinutes = recomputed.lateMinutes;
  }

  const record = await tx.attendanceRecord.update({
    where: { id: existing.id },
    data: {
      checkInAt: nextCheckInAt,
      checkOutAt: nextCheckOutAt,
      ...(params.input.status !== undefined ? { status: params.input.status } : {}),
      isLate: nextIsLate,
      lateMinutes: nextLateMinutes,
      workingMinutes: nextWorkingMinutes,
      ...(params.input.notes !== undefined ? { notes: params.input.notes } : {}),
      isCorrected: true,
      correctionReason: params.input.correctionReason,
      correctedById: params.actorUserId,
      correctedAt: new Date(),
    },
    include: attendanceInclude,
  });

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'ATTENDANCE_CORRECTED',
    entityType: 'ATTENDANCE',
    entityId: existing.id,
    metadata: {
      employeeId: existing.employeeId,
      employeeCode: existing.employee.employeeCode,
      attendanceDate: formatCalendarDate(existing.attendanceDate),
      correctionReason: params.input.correctionReason,
      previous: {
        checkInAt: existing.checkInAt?.toISOString() ?? null,
        checkOutAt: existing.checkOutAt?.toISOString() ?? null,
        status: existing.status,
        isLate: existing.isLate,
        lateMinutes: existing.lateMinutes,
        workingMinutes: existing.workingMinutes,
        notes: existing.notes,
      },
      current: {
        checkInAt: record.checkInAt?.toISOString() ?? null,
        checkOutAt: record.checkOutAt?.toISOString() ?? null,
        status: record.status,
        isLate: record.isLate,
        lateMinutes: record.lateMinutes,
        workingMinutes: record.workingMinutes,
        notes: record.notes,
      },
    },
    context: params.context,
  });

  return record;
}

export async function correctAttendanceRecord(
  prisma: PrismaClient,
  actor: AuthContext,
  attendanceId: string,
  input: CorrectAttendanceInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const existing = await prisma.attendanceRecord.findFirst({
    where: { id: attendanceId, companyId: actor.companyId },
    include: attendanceInclude,
  });

  if (!existing) {
    throw new NotFoundError('Attendance record not found', 'ATTENDANCE_NOT_FOUND');
  }

  const recBranchId = (existing as { branchId?: string | null }).branchId ?? null;
  if (!hasFullCompanyAuthority(actor) && existing.employee.userId !== actor.userId) {
    const deptIds = getEmployeeDepartmentIds({
      departmentId: existing.departmentId,
      employeeDepartments: existing.employee.employeeDepartments,
    });
    await resolveActorBranchOrDepartmentScope(prisma, actor, {
      moduleCode: HR_MODULE_CODES.ATTENDANCE,
      action: 'EDIT',
      candidateBranchIds: recBranchId ? [recBranchId] : undefined,
      candidateDepartmentIds: deptIds,
    });
  }

  const nextCheckInAt =
    input.checkInAt !== undefined ? input.checkInAt : existing.checkInAt;
  const nextCheckOutAt =
    input.checkOutAt !== undefined ? input.checkOutAt : existing.checkOutAt;

  if (nextCheckInAt && nextCheckOutAt && nextCheckOutAt < nextCheckInAt) {
    throw new ValidationError('checkOutAt cannot be earlier than checkInAt', 'INVALID_TIME_RANGE');
  }

  if (hasPrismaModel(prisma, 'workflow')) {
    const matchedWorkflow = await findMatchingActiveWorkflow(prisma, {
      companyId: actor.companyId,
      applicableModule: HR_MODULE_CODES.ATTENDANCE,
      requestType: 'ATTENDANCE_CORRECTION',
      branchId: recBranchId,
      departmentId: existing.departmentId,
    });

    if (matchedWorkflow) {
      const approval = await submitApprovalRequest(
        prisma,
        {},
        actor,
        {
          workflowId: matchedWorkflow.id,
          sourceModule: HR_MODULE_CODES.ATTENDANCE,
          requestType: 'ATTENDANCE_CORRECTION',
          sourceRecordId: existing.id,
          branchId: recBranchId,
          departmentId: existing.departmentId,
          description: `Attendance correction (${formatCalendarDate(existing.attendanceDate)}): ${input.correctionReason}`,
          requestPayload: {
            checkInAt: input.checkInAt !== undefined ? input.checkInAt?.toISOString() ?? null : undefined,
            checkOutAt: input.checkOutAt !== undefined ? input.checkOutAt?.toISOString() ?? null : undefined,
            status: input.status,
            isLate: input.isLate,
            lateMinutes: input.lateMinutes,
            notes: input.notes,
            correctionReason: input.correctionReason,
          },
          asDraft: false,
        },
        context,
      );

      return {
        ...toAttendanceSummary(existing),
        pendingApproval: true,
        approvalRequestId: approval.id,
        approvalRequestCode: approval.requestCode,
      };
    }
  }

  if (existing.employee.userId === actor.userId && !hasFullCompanyAuthority(actor)) {
    const deptIds = getEmployeeDepartmentIds({
      departmentId: existing.departmentId,
      employeeDepartments: existing.employee.employeeDepartments,
    });
    await resolveActorBranchOrDepartmentScope(prisma, actor, {
      moduleCode: HR_MODULE_CODES.ATTENDANCE,
      action: 'EDIT',
      candidateBranchIds: recBranchId ? [recBranchId] : undefined,
      candidateDepartmentIds: deptIds,
    });
  }

  const updated = await prisma.$transaction((tx) =>
    finalizeAttendanceCorrectionTx(tx, {
      companyId: actor.companyId,
      actorUserId: actor.userId,
      attendanceId: existing.id,
      input,
      context,
    }),
  );

  return toAttendanceSummary(updated);
}

export async function deleteAttendanceRecord(
  prisma: PrismaClient,
  actor: AuthContext,
  attendanceId: string,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const existing = await prisma.attendanceRecord.findFirst({
    where: { id: attendanceId, companyId: actor.companyId },
    include: attendanceInclude,
  });

  if (!existing) {
    throw new NotFoundError('Attendance record not found', 'ATTENDANCE_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    const deptIds = getEmployeeDepartmentIds({
      departmentId: existing.departmentId,
      employeeDepartments: existing.employee.employeeDepartments,
    });
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.ATTENDANCE,
      'DELETE',
      deptIds,
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.attendanceRecord.delete({ where: { id: existing.id } });
    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'ATTENDANCE_DELETED',
      entityType: 'ATTENDANCE',
      entityId: existing.id,
      metadata: {
        employeeId: existing.employeeId,
        employeeCode: existing.employee.employeeCode,
        attendanceDate: formatCalendarDate(existing.attendanceDate),
        status: existing.status,
      },
      context,
    });
  });

  return { deleted: true, id: existing.id };
}
