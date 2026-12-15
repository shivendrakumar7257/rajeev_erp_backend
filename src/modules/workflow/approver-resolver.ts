import {
  EscalationRecipientType,
  PrismaClient,
  UserRole,
  WorkflowApproverType,
  WorkflowBranchScope,
} from '@prisma/client';
import { DbClient } from '../../services/audit.service';
import { NotificationTarget } from './notification-dispatcher.service';

export interface ApproverResolutionContext {
  companyId: string;
  branchId?: string | null;
  departmentId?: string | null;
  requestedByEmployeeId?: string | null;
}

export async function resolveStepApproverTargets(
  db: PrismaClient | DbClient,
  step: {
    approverType: WorkflowApproverType;
    assignedRoleId?: string | null;
    assignedEmployeeId?: string | null;
    assignedDepartmentId?: string | null;
    branchScope?: WorkflowBranchScope;
    specificBranchId?: string | null;
  },
  ctx: ApproverResolutionContext,
): Promise<{
  userIds: string[];
  targets: NotificationTarget[];
}> {
  const effectiveBranchId =
    step.branchScope === WorkflowBranchScope.SPECIFIC_BRANCH
      ? step.specificBranchId ?? ctx.branchId ?? null
      : step.branchScope === WorkflowBranchScope.REQUEST_BRANCH
        ? ctx.branchId ?? null
        : null;

  const targets: NotificationTarget[] = [];

  if (step.approverType === WorkflowApproverType.SPECIFIC_EMPLOYEE) {
    if (!step.assignedEmployeeId) {
      return { userIds: [], targets: [] };
    }
    const emp = await db.employee.findFirst({
      where: {
        id: step.assignedEmployeeId,
        companyId: ctx.companyId,
        user: { isActive: true },
      },
      include: {
        user: { select: { id: true, name: true, email: true, mobileNumber: true } },
      },
    });
    if (emp) {
      targets.push({
        userId: emp.user.id,
        employeeId: emp.id,
        name: emp.user.name,
        email: emp.user.email,
        mobileNumber: emp.user.mobileNumber,
      });
    }
  } else if (step.approverType === WorkflowApproverType.REPORTING_MANAGER) {
    if (ctx.requestedByEmployeeId) {
      const requester = await db.employee.findFirst({
        where: { id: ctx.requestedByEmployeeId, companyId: ctx.companyId },
        include: {
          reportingManager: {
            include: {
              user: { select: { id: true, name: true, email: true, mobileNumber: true, isActive: true } },
            },
          },
        },
      });
      if (requester?.reportingManager && requester.reportingManager.user.isActive) {
        const mgr = requester.reportingManager;
        targets.push({
          userId: mgr.user.id,
          employeeId: mgr.id,
          name: mgr.user.name,
          email: mgr.user.email,
          mobileNumber: mgr.user.mobileNumber,
        });
      }
    }
  } else if (step.approverType === WorkflowApproverType.DEPARTMENT_HEAD) {
    const targetDeptId = step.assignedDepartmentId ?? ctx.departmentId ?? null;
    if (targetDeptId) {
      const dept = await db.department.findFirst({
        where: { id: targetDeptId, companyId: ctx.companyId, isActive: true },
        include: {
          headEmployee: {
            include: {
              user: { select: { id: true, name: true, email: true, mobileNumber: true, isActive: true } },
            },
          },
        },
      });
      if (dept?.headEmployee && dept.headEmployee.user.isActive) {
        targets.push({
          userId: dept.headEmployee.user.id,
          employeeId: dept.headEmployee.id,
          name: dept.headEmployee.user.name,
          email: dept.headEmployee.user.email,
          mobileNumber: dept.headEmployee.user.mobileNumber,
        });
      }
    }
  } else if (step.approverType === WorkflowApproverType.BRANCH_MANAGER) {
    if (effectiveBranchId) {
      const branch = await db.branch.findFirst({
        where: { id: effectiveBranchId, companyId: ctx.companyId, isActive: true },
        include: {
          branchManager: {
            include: {
              user: { select: { id: true, name: true, email: true, mobileNumber: true, isActive: true } },
            },
          },
        },
      });
      if (branch?.branchManager && branch.branchManager.user.isActive) {
        targets.push({
          userId: branch.branchManager.user.id,
          employeeId: branch.branchManager.id,
          name: branch.branchManager.user.name,
          email: branch.branchManager.user.email,
          mobileNumber: branch.branchManager.user.mobileNumber,
        });
      }
    }
  } else if (step.approverType === WorkflowApproverType.ROLE && step.assignedRoleId) {
    if (effectiveBranchId) {
      const branchRoleUsers = await db.branchRoleAssignment.findMany({
        where: {
          companyId: ctx.companyId,
          roleId: step.assignedRoleId,
          branchId: effectiveBranchId,
          ...(step.assignedDepartmentId ? { departmentId: step.assignedDepartmentId } : {}),
          user: { isActive: true },
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              mobileNumber: true,
              employee: { select: { id: true } },
            },
          },
        },
      });
      for (const row of branchRoleUsers) {
        targets.push({
          userId: row.user.id,
          employeeId: row.user.employee?.id ?? null,
          name: row.user.name,
          email: row.user.email,
          mobileNumber: row.user.mobileNumber,
        });
      }
    }

    if (targets.length === 0 && step.branchScope !== WorkflowBranchScope.SPECIFIC_BRANCH) {
      const deptRoleUsers = await db.userDepartmentRole.findMany({
        where: {
          companyId: ctx.companyId,
          roleId: step.assignedRoleId,
          ...(step.assignedDepartmentId
            ? { departmentId: step.assignedDepartmentId }
            : effectiveBranchId && ctx.departmentId
              ? { departmentId: ctx.departmentId }
              : {}),
          user: { isActive: true },
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              mobileNumber: true,
              employee: {
                select: {
                  id: true,
                  branchAssignments: { where: { status: 'ACTIVE' }, select: { branchId: true } },
                },
              },
            },
          },
        },
      });
      for (const row of deptRoleUsers) {
        if (
          effectiveBranchId &&
          row.user.employee &&
          row.user.employee.branchAssignments.length > 0 &&
          !row.user.employee.branchAssignments.some((b) => b.branchId === effectiveBranchId)
        ) {
          continue;
        }
        targets.push({
          userId: row.user.id,
          employeeId: row.user.employee?.id ?? null,
          name: row.user.name,
          email: row.user.email,
          mobileNumber: row.user.mobileNumber,
        });
      }
    }
  } else if (step.approverType === WorkflowApproverType.AUTHORIZED_ADMIN) {
    const admins = await db.user.findMany({
      where: {
        companyId: ctx.companyId,
        isActive: true,
        role: { in: [UserRole.SUPER_ADMIN, UserRole.ADMIN] },
      },
      select: {
        id: true,
        name: true,
        email: true,
        mobileNumber: true,
        employee: { select: { id: true } },
      },
    });
    for (const admin of admins) {
      targets.push({
        userId: admin.id,
        employeeId: admin.employee?.id ?? null,
        name: admin.name,
        email: admin.email,
        mobileNumber: admin.mobileNumber,
      });
    }
  }

  const dedupedMap = new Map<string, NotificationTarget>();
  for (const t of targets) {
    if (t.userId && !dedupedMap.has(t.userId)) {
      dedupedMap.set(t.userId, t);
    }
  }

  const finalTargets = Array.from(dedupedMap.values());
  return {
    userIds: finalTargets.map((t) => t.userId!).filter(Boolean),
    targets: finalTargets,
  };
}

export async function resolveEscalationRecipients(
  db: PrismaClient | DbClient,
  params: {
    companyId: string;
    recipientType: EscalationRecipientType;
    explicitEmployeeId?: string | null;
    subjectEmployeeId?: string | null;
    departmentId?: string | null;
    branchId?: string | null;
  },
): Promise<NotificationTarget[]> {
  if (params.explicitEmployeeId) {
    const emp = await db.employee.findFirst({
      where: { id: params.explicitEmployeeId, companyId: params.companyId, user: { isActive: true } },
      include: { user: { select: { id: true, name: true, email: true, mobileNumber: true } } },
    });
    if (emp) {
      return [
        {
          userId: emp.user.id,
          employeeId: emp.id,
          name: emp.user.name,
          email: emp.user.email,
          mobileNumber: emp.user.mobileNumber,
        },
      ];
    }
  }

  const mappedApproverType: WorkflowApproverType =
    params.recipientType === EscalationRecipientType.REPORTING_MANAGER
      ? WorkflowApproverType.REPORTING_MANAGER
      : params.recipientType === EscalationRecipientType.DEPARTMENT_HEAD
        ? WorkflowApproverType.DEPARTMENT_HEAD
        : params.recipientType === EscalationRecipientType.BRANCH_MANAGER
          ? WorkflowApproverType.BRANCH_MANAGER
          : WorkflowApproverType.AUTHORIZED_ADMIN;

  const resolved = await resolveStepApproverTargets(
    db,
    { approverType: mappedApproverType },
    {
      companyId: params.companyId,
      branchId: params.branchId,
      departmentId: params.departmentId,
      requestedByEmployeeId: params.subjectEmployeeId,
    },
  );

  if (resolved.targets.length > 0) {
    return resolved.targets;
  }

  // Safe fallback to authorized company admins when specific manager is unset
  const fallback = await resolveStepApproverTargets(
    db,
    { approverType: WorkflowApproverType.AUTHORIZED_ADMIN },
    { companyId: params.companyId },
  );
  return fallback.targets;
}
