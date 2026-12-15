import { AttendanceStatus, LeaveRequestStatus, Prisma, PrismaClient } from '@prisma/client';
import { AuthContext } from '../../../middleware/auth.middleware';
import {
  assertActorHasBranchModulePermission,
  assertActorHasModulePermissionInAnyDepartment,
  hasFullCompanyAuthority,
  hasPrismaModel,
  resolveActorBranchOrDepartmentScope,
} from '../../../services/permission.service';
import { NotFoundError } from '../../../utils/errors';
import { ensureHrBootstrap } from '../hr.bootstrap';
import { HR_MODULE_CODES } from '../hr.constants';
import { formatCalendarDate, getCompanyCalendarDate, parseCalendarDate } from '../hr.utils';
import { HrDashboardQuery } from '../hr.validation';

const HR_ACTIVITY_ENTITY_TYPES = [
  'EMPLOYEE',
  'ATTENDANCE',
  'LEAVE_REQUEST',
  'LEAVE_TYPE',
  'LEAVE_BALANCE',
  'HR_SETTINGS',
  'DOCUMENT_CATEGORY',
  'EMPLOYEE_DOCUMENT',
  'SALARY_STRUCTURE',
  'PAYROLL_DEDUCTION_RULE',
  'PAYROLL_RUN',
  'PAYROLL_RECORD',
];

export async function getHrDashboard(
  prisma: PrismaClient,
  actor: AuthContext,
  query: HrDashboardQuery,
) {
  const settings = await ensureHrBootstrap(prisma, actor.companyId);

  let scopedDepartmentIds: string[] | null = null;
  let scopedBranchIds: string[] | null = null;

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
    moduleCode: HR_MODULE_CODES.DASHBOARD,
    action: 'READ',
    requestedBranchId: query.branchId,
    requestedDepartmentId: query.departmentId,
  });
  scopedDepartmentIds = scope.departmentIds;
  scopedBranchIds = scope.branchIds;

  const targetDate = query.date
    ? parseCalendarDate(query.date)
    : getCompanyCalendarDate(new Date(), settings.timezoneOffsetMinutes);
  const targetDateStr = formatCalendarDate(targetDate);

  const employeeDeptScope: Prisma.EmployeeWhereInput =
    scopedDepartmentIds !== null
      ? {
          OR: [
            { departmentId: { in: scopedDepartmentIds } },
            { employeeDepartments: { some: { departmentId: { in: scopedDepartmentIds } } } },
          ],
        }
      : {};

  const employeeBranchScope: Prisma.EmployeeWhereInput =
    scopedBranchIds !== null
      ? {
          branchAssignments: {
            some: {
              branchId: { in: scopedBranchIds },
              status: 'ACTIVE',
            },
          },
        }
      : {};

  const employeesInScope = await prisma.employee.findMany({
    where: {
      companyId: actor.companyId,
      ...employeeDeptScope,
      ...employeeBranchScope,
    },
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
    },
    orderBy: [{ joiningDate: 'desc' }, { createdAt: 'desc' }],
  });

  const scopedEmployeeIds = employeesInScope.map((e) => e.id);
  const activeEmployees = employeesInScope.filter((e) => e.user.isActive);
  const activeEmployeeIdSet = new Set(activeEmployees.map((e) => e.id));

  const [todaysAttendance, approvedLeavesToday, pendingLeaves, rawActivities] = await Promise.all([
    scopedEmployeeIds.length === 0
      ? []
      : prisma.attendanceRecord.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: scopedEmployeeIds },
            attendanceDate: targetDate,
          },
          include: {
            employee: {
              include: {
                user: { select: { id: true, name: true, isActive: true } },
                department: { select: { id: true, name: true, code: true } },
              },
            },
          },
          orderBy: { checkInAt: 'desc' },
        }),
    scopedEmployeeIds.length === 0
      ? []
      : prisma.leaveRequest.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: scopedEmployeeIds },
            status: LeaveRequestStatus.APPROVED,
            startDate: { lte: targetDate },
            endDate: { gte: targetDate },
          },
          select: { employeeId: true },
        }),
    scopedEmployeeIds.length === 0
      ? []
      : prisma.leaveRequest.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: scopedEmployeeIds },
            status: LeaveRequestStatus.PENDING,
          },
          include: {
            employee: {
              include: {
                user: { select: { id: true, name: true, email: true } },
                department: { select: { id: true, name: true, code: true } },
              },
            },
            leaveType: {
              select: { id: true, name: true, code: true },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: query.recentLimit,
        }),
    prisma.auditLog.findMany({
      where: {
        entityType: { in: HR_ACTIVITY_ENTITY_TYPES },
        actor: { companyId: actor.companyId },
      },
      include: {
        actor: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: query.recentLimit * 3,
    }),
  ]);

  const pendingLeaveCount =
    scopedEmployeeIds.length === 0
      ? 0
      : await prisma.leaveRequest.count({
          where: {
            companyId: actor.companyId,
            employeeId: { in: scopedEmployeeIds },
            status: LeaveRequestStatus.PENDING,
          },
        });

  const presentSet = new Set<string>();
  const halfDaySet = new Set<string>();
  const lateSet = new Set<string>();
  const explicitOnLeaveSet = new Set<string>();
  const explicitAbsentSet = new Set<string>();

  for (const rec of todaysAttendance) {
    if (!activeEmployeeIdSet.has(rec.employeeId)) continue;
    if (rec.status === AttendanceStatus.PRESENT) {
      presentSet.add(rec.employeeId);
    } else if (rec.status === AttendanceStatus.HALF_DAY) {
      presentSet.add(rec.employeeId);
      halfDaySet.add(rec.employeeId);
    } else if (rec.status === AttendanceStatus.ON_LEAVE) {
      explicitOnLeaveSet.add(rec.employeeId);
    } else if (rec.status === AttendanceStatus.ABSENT) {
      explicitAbsentSet.add(rec.employeeId);
    }
    if (rec.isLate) {
      lateSet.add(rec.employeeId);
    }
  }

  const onLeaveSet = new Set<string>(explicitOnLeaveSet);
  for (const leave of approvedLeavesToday) {
    if (activeEmployeeIdSet.has(leave.employeeId) && !presentSet.has(leave.employeeId)) {
      onLeaveSet.add(leave.employeeId);
    }
  }

  let absentToday = 0;
  for (const emp of activeEmployees) {
    if (!presentSet.has(emp.id) && !onLeaveSet.has(emp.id)) {
      absentToday++;
    }
  }

  // Department-wise today's overview
  const deptStatsMap = new Map<
    string,
    {
      departmentId: string;
      departmentName: string;
      departmentCode: string | null;
      totalActive: number;
      present: number;
      late: number;
      onLeave: number;
      absent: number;
    }
  >();

  for (const emp of activeEmployees) {
    const dId = emp.department.id;
    let entry = deptStatsMap.get(dId);
    if (!entry) {
      entry = {
        departmentId: dId,
        departmentName: emp.department.name,
        departmentCode: emp.department.code,
        totalActive: 0,
        present: 0,
        late: 0,
        onLeave: 0,
        absent: 0,
      };
      deptStatsMap.set(dId, entry);
    }
    entry.totalActive++;
    if (presentSet.has(emp.id)) {
      entry.present++;
      if (lateSet.has(emp.id)) entry.late++;
    } else if (onLeaveSet.has(emp.id)) {
      entry.onLeave++;
    } else {
      entry.absent++;
    }
  }

  // Filter activities for scoped users
  const scopedEmployeeIdSet = new Set(scopedEmployeeIds);
  const filteredActivities = rawActivities
    .filter((log) => {
      if (scopedDepartmentIds === null) return true;
      if (log.entityType === 'EMPLOYEE' && log.entityId) {
        return scopedEmployeeIdSet.has(log.entityId);
      }
      const meta = log.metadata as Record<string, unknown> | null;
      if (meta && typeof meta.employeeId === 'string') {
        return scopedEmployeeIdSet.has(meta.employeeId);
      }
      if (meta && typeof meta.departmentId === 'string') {
        return scopedDepartmentIds.includes(meta.departmentId);
      }
      return false;
    })
    .slice(0, query.recentLimit)
    .map((log) => ({
      id: log.id,
      action: log.action,
      entityType: log.entityType,
      entityId: log.entityId,
      actor: log.actor
        ? {
            id: log.actor.id,
            name: log.actor.name,
            email: log.actor.email,
            role: log.actor.role,
          }
        : null,
      metadata: log.metadata,
      createdAt: log.createdAt,
    }));

  const recentJoining = employeesInScope.slice(0, query.recentLimit).map((emp) => ({
    id: emp.id,
    employeeId: emp.employeeCode,
    name: emp.user.name,
    email: emp.user.email,
    designation: emp.designation,
    department: emp.department,
    joiningDate: emp.joiningDate ?? emp.createdAt,
    isActive: emp.user.isActive,
    photoUrl: emp.photoUrl,
  }));

  const pendingLeaveApprovals = pendingLeaves.map((lr) => ({
    id: lr.id,
    employee: {
      id: lr.employee.id,
      employeeId: lr.employee.employeeCode,
      name: lr.employee.user.name,
      email: lr.employee.user.email,
      department: lr.employee.department,
    },
    leaveType: lr.leaveType,
    startDate: formatCalendarDate(lr.startDate),
    endDate: formatCalendarDate(lr.endDate),
    totalDays: lr.totalDays,
    reason: lr.reason,
    status: lr.status,
    createdAt: lr.createdAt,
  }));

  return {
    date: targetDateStr,
    summary: {
      totalEmployees: employeesInScope.length,
      activeEmployees: activeEmployees.length,
      inactiveEmployees: employeesInScope.length - activeEmployees.length,
      presentToday: presentSet.size,
      absentToday,
      employeesOnLeave: onLeaveSet.size,
      pendingLeaveRequests: pendingLeaveCount,
      lateArrivalsToday: lateSet.size,
      halfDayToday: halfDaySet.size,
    },
    recentEmployeeActivities: filteredActivities,
    recentJoining,
    todaysAttendanceOverview: {
      date: targetDateStr,
      present: presentSet.size,
      late: lateSet.size,
      halfDay: halfDaySet.size,
      onLeave: onLeaveSet.size,
      absent: absentToday,
      byDepartment: Array.from(deptStatsMap.values()).sort((a, b) =>
        a.departmentName.localeCompare(b.departmentName),
      ),
      recentCheckIns: todaysAttendance
        .filter((r) => r.checkInAt !== null)
        .slice(0, query.recentLimit)
        .map((r) => ({
          id: r.id,
          employeeId: r.employee.id,
          employeeCode: r.employee.employeeCode,
          employeeName: r.employee.user.name,
          departmentName: r.employee.department.name,
          checkInAt: r.checkInAt,
          checkOutAt: r.checkOutAt,
          status: r.status,
          isLate: r.isLate,
          lateMinutes: r.lateMinutes,
        })),
    },
    pendingLeaveApprovals,
    monthlyPayrollSummary: await (async () => {
      if (!hasPrismaModel(prisma, 'payrollRecord')) {
        return null;
      }
      let canReadPayroll = hasFullCompanyAuthority(actor);
      if (!canReadPayroll) {
        try {
          if (scopedBranchIds && scopedBranchIds.length > 0) {
            await assertActorHasBranchModulePermission(
              prisma,
              actor,
              HR_MODULE_CODES.PAYROLL,
              'READ',
              scopedBranchIds,
            );
          } else {
            await assertActorHasModulePermissionInAnyDepartment(
              prisma,
              actor,
              HR_MODULE_CODES.PAYROLL,
              'READ',
              scopedDepartmentIds ?? undefined,
            );
          }
          canReadPayroll = true;
        } catch {
          canReadPayroll = false;
        }
      }
      if (!canReadPayroll) return null;

      const payYear = targetDate.getUTCFullYear();
      const payMonth = targetDate.getUTCMonth() + 1;
      const records = await prisma.payrollRecord.findMany({
        where: {
          companyId: actor.companyId,
          year: payYear,
          month: payMonth,
          ...(scopedEmployeeIds.length > 0 ? { employeeId: { in: scopedEmployeeIds } } : { employeeId: { in: [] } }),
        },
        select: {
          grossSalary: true,
          totalDeductions: true,
          netSalary: true,
        },
      });
      return {
        year: payYear,
        month: payMonth,
        recordCount: records.length,
        totalGrossSalary: Number(records.reduce((s, r) => s + Number(r.grossSalary), 0).toFixed(2)),
        totalDeductions: Number(records.reduce((s, r) => s + Number(r.totalDeductions), 0).toFixed(2)),
        totalNetSalary: Number(records.reduce((s, r) => s + Number(r.netSalary), 0).toFixed(2)),
      };
    })(),
  };
}
