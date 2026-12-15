import path from 'path';
import {
  ApprovalActionType,
  ApprovalRequestStatus,
  NotificationChannel,
  Prisma,
  PrismaClient,
  StorageDriver,
  TaskPriority,
  TaskStatus,
} from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../services/audit.service';
import { EmailSender } from '../../services/email.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import {
  assertActorHasBranchModulePermission,
  assertActorHasModulePermissionInAnyDepartment,
  hasFullCompanyAuthority,
  resolveActorBranchOrDepartmentScope,
} from '../../services/permission.service';
import { SmsSender } from '../../services/sms.service';
import { isProductionStorageMode, storageService } from '../../services/storage.service';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { ALLOWED_DOCUMENT_MIME_TYPES, validateUploadedFileBuffer } from '../../utils/upload';

async function getActorEmployeeId(prisma: PrismaClient, actor: AuthContext): Promise<string | null> {
  const emp = await prisma.employee.findFirst({
    where: { companyId: actor.companyId, userId: actor.userId },
    select: { id: true },
  });
  return emp?.id ?? null;
}
import { dispatchNotification, NotificationTarget } from './notification-dispatcher.service';
import { cancelPendingJobsForReference, formatIstTimestamp, scheduleTaskJobs } from './scheduler.service';
import { CreateTaskInput, UpdateTaskInput, UpdateTaskStatusInput } from './workflow.validation';

export interface TaskDependencies {
  emailSender?: EmailSender;
  smsSender?: SmsSender;
}

const VALID_TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  PENDING: [TaskStatus.IN_PROGRESS, TaskStatus.UNDER_REVIEW, TaskStatus.COMPLETED, TaskStatus.CANCELLED],
  IN_PROGRESS: [TaskStatus.PENDING, TaskStatus.UNDER_REVIEW, TaskStatus.COMPLETED, TaskStatus.CANCELLED],
  UNDER_REVIEW: [TaskStatus.IN_PROGRESS, TaskStatus.COMPLETED, TaskStatus.REOPENED, TaskStatus.CANCELLED],
  COMPLETED: [TaskStatus.REOPENED],
  REOPENED: [TaskStatus.IN_PROGRESS, TaskStatus.UNDER_REVIEW, TaskStatus.COMPLETED, TaskStatus.CANCELLED],
  CANCELLED: [TaskStatus.REOPENED],
};

async function allocateNextTaskCode(
  tx: Prisma.TransactionClient,
  companyId: string,
): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ last_value: number | bigint }>>`
    INSERT INTO "task_sequences" ("company_id", "last_value", "updated_at")
    VALUES (${companyId}::uuid, 1, NOW())
    ON CONFLICT ("company_id")
    DO UPDATE SET
      "last_value" = "task_sequences"."last_value" + 1,
      "updated_at" = NOW()
    RETURNING "last_value"
  `;
  const val = Number(rows[0]?.last_value ?? 1);
  return `TASK-${String(val).padStart(4, '0')}`;
}

export function withDerivedOverdue<T extends { dueDate: Date; status: TaskStatus; estimatedHours?: any }>(
  task: T,
  now = new Date(),
): T & { isOverdue: boolean; estimatedHours: number | null } {
  const isOverdue =
    task.dueDate.getTime() < now.getTime() &&
    task.status !== TaskStatus.COMPLETED &&
    task.status !== TaskStatus.CANCELLED;
  return {
    ...task,
    estimatedHours:
      task.estimatedHours !== null && task.estimatedHours !== undefined
        ? Number(task.estimatedHours)
        : null,
    isOverdue,
  };
}

async function assertTaskWriteAuthority(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId?: string | null,
  departmentId?: string | null,
): Promise<void> {
  if (hasFullCompanyAuthority(actor)) return;

  if (branchId) {
    await assertActorHasBranchModulePermission(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
      'WRITE',
      [branchId],
    );
    return;
  }

  await assertActorHasModulePermissionInAnyDepartment(
    prisma,
    actor,
    SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
    'WRITE',
    departmentId ? [departmentId] : undefined,
  );
}

async function resolveActiveEmployeesForTask(
  tx: Prisma.TransactionClient,
  companyId: string,
  employeeIds: string[],
  branchId?: string | null,
  departmentId?: string | null,
) {
  const uniqueIds = Array.from(new Set(employeeIds));
  const employees = await tx.employee.findMany({
    where: { id: { in: uniqueIds }, companyId },
    include: {
      user: { select: { id: true, name: true, email: true, mobileNumber: true, isActive: true } },
      employeeDepartments: { select: { departmentId: true } },
      branchAssignments: { where: { status: 'ACTIVE' }, select: { branchId: true } },
    },
  });

  if (employees.length !== uniqueIds.length) {
    throw new NotFoundError('One or more assignee employees were not found', 'EMPLOYEE_NOT_FOUND');
  }

  for (const emp of employees) {
    if (!emp.user.isActive) {
      throw new ValidationError(
        `Employee ${emp.employeeCode} is inactive and cannot be assigned tasks`,
        'INACTIVE_ASSIGNEE',
      );
    }
    if (branchId && emp.branchAssignments.length > 0 && !emp.branchAssignments.some((b) => b.branchId === branchId)) {
      throw new ValidationError(
        `Employee ${emp.employeeCode} is not assigned to the specified branch`,
        'ASSIGNEE_BRANCH_MISMATCH',
      );
    }
    if (
      departmentId &&
      emp.departmentId !== departmentId &&
      !emp.employeeDepartments.some((d) => d.departmentId === departmentId)
    ) {
      throw new ValidationError(
        `Employee ${emp.employeeCode} is not assigned to the specified department`,
        'ASSIGNEE_DEPARTMENT_MISMATCH',
      );
    }
  }

  return employees;
}

function toNotificationTargets(
  employees: Array<{
    id: string;
    user: { id: string; name: string; email: string; mobileNumber: string };
  }>,
): NotificationTarget[] {
  return employees.map((e) => ({
    userId: e.user.id,
    employeeId: e.id,
    name: e.user.name,
    email: e.user.email,
    mobileNumber: e.user.mobileNumber,
  }));
}

async function assertCanAccessTask(
  prisma: PrismaClient,
  actor: AuthContext,
  task: {
    id: string;
    companyId: string;
    createdByUserId: string;
    branchId: string | null;
    departmentId: string | null;
    assignments: Array<{ employeeId: string; isActive: boolean }>;
  },
  requireManagementEdit = false,
): Promise<{ isAssignee: boolean }> {
  const actorEmpId = await getActorEmployeeId(prisma, actor);
  const isAssignee =
    Boolean(actorEmpId) &&
    task.assignments.some((a) => a.isActive && a.employeeId === actorEmpId);

  if (hasFullCompanyAuthority(actor) || task.createdByUserId === actor.userId) {
    return { isAssignee };
  }

  if (!requireManagementEdit && isAssignee) {
    return { isAssignee: true };
  }

  // Check explicit branch/dept permission
  try {
    const action = requireManagementEdit ? 'EDIT' : 'READ';
    if (task.branchId) {
      await assertActorHasBranchModulePermission(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
        action,
        [task.branchId],
      );
    } else {
      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
        action,
        task.departmentId ? [task.departmentId] : undefined,
      );
    }
    return { isAssignee };
  } catch {
    if (isAssignee && !requireManagementEdit) {
      return { isAssignee: true };
    }
    throw new ForbiddenError('You do not have access to this task', 'TASK_ACCESS_DENIED');
  }
}

export async function createTask(
  prisma: PrismaClient,
  deps: TaskDependencies,
  actor: AuthContext,
  input: CreateTaskInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertTaskWriteAuthority(prisma, actor, input.branchId, input.departmentId);

  if (input.startDate && input.startDate.getTime() > input.dueDate.getTime()) {
    throw new ValidationError('Start date cannot be after due date', 'INVALID_TASK_DATES');
  }

  const created = await prisma.$transaction(async (tx) => {
    if (input.branchId) {
      const branch = await tx.branch.findFirst({
        where: { id: input.branchId, companyId: actor.companyId, isActive: true },
        select: { id: true },
      });
      if (!branch) throw new NotFoundError('Active branch not found', 'BRANCH_NOT_FOUND');
    }
    if (input.departmentId) {
      const dept = await tx.department.findFirst({
        where: { id: input.departmentId, companyId: actor.companyId, isActive: true },
        select: { id: true },
      });
      if (!dept) throw new NotFoundError('Active department not found', 'DEPARTMENT_NOT_FOUND');
    }

    const assignees = await resolveActiveEmployeesForTask(
      tx,
      actor.companyId,
      input.assigneeEmployeeIds,
      input.branchId,
      input.departmentId,
    );

    const actorEmp = await tx.employee.findFirst({
      where: { companyId: actor.companyId, userId: actor.userId },
      select: { id: true },
    });

    const taskCode = await allocateNextTaskCode(tx, actor.companyId);

    const task = await tx.task.create({
      data: {
        companyId: actor.companyId,
        taskCode,
        title: input.title,
        description: input.description ?? null,
        createdByUserId: actor.userId,
        assignedByEmployeeId: actorEmp?.id ?? null,
        branchId: input.branchId ?? null,
        departmentId: input.departmentId ?? null,
        relatedModule: input.relatedModule ?? null,
        relatedRecordId: input.relatedRecordId ?? null,
        priority: input.priority,
        startDate: input.startDate ?? null,
        dueDate: input.dueDate,
        estimatedHours: input.estimatedHours !== undefined && input.estimatedHours !== null
          ? new Prisma.Decimal(input.estimatedHours)
          : null,
        progressPercentage: 0,
        status: TaskStatus.PENDING,
      },
    });

    await tx.taskAssignment.createMany({
      data: assignees.map((emp) => ({
        companyId: actor.companyId,
        taskId: task.id,
        employeeId: emp.id,
        isActive: true,
        assignedByUserId: actor.userId,
      })),
    });

    await tx.taskHistory.create({
      data: {
        companyId: actor.companyId,
        taskId: task.id,
        action: 'CREATED',
        newValue: {
          title: task.title,
          priority: task.priority,
          dueDate: task.dueDate.toISOString(),
          assigneeEmployeeIds: assignees.map((e) => e.id),
        },
        remarks: 'Task created and assigned',
        actorUserId: actor.userId,
      },
    });

    await scheduleTaskJobs(tx, actor.companyId, {
      id: task.id,
      taskCode: task.taskCode,
      branchId: task.branchId,
      departmentId: task.departmentId,
      dueDate: task.dueDate,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'TASK_CREATED',
      entityType: SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
      entityId: task.id,
      metadata: {
        taskCode: task.taskCode,
        branchId: task.branchId,
        departmentId: task.departmentId,
        assigneeEmployeeIds: assignees.map((e) => e.id),
      },
      context,
    });

    const hydrated = await tx.task.findUnique({
      where: { id: task.id },
      include: taskDetailInclude,
    });

    return { task: hydrated!, assignees };
  });

  await dispatchNotification(prisma, deps, {
    companyId: actor.companyId,
    targets: toNotificationTargets(created.assignees),
    channel: NotificationChannel.EMAIL_AND_SMS,
    eventType: 'TASK_ASSIGNED',
    referenceModule: 'TASK',
    referenceId: created.task.id,
    subject: `New Task Assigned: ${created.task.taskCode} - ${created.task.title}`,
    bodyText: `You have been assigned task ${created.task.taskCode} ("${created.task.title}"). Priority: ${created.task.priority}. Due: ${formatIstTimestamp(created.task.dueDate)} IST.`,
  });

  return withDerivedOverdue(created.task);
}

const taskDetailInclude = {
  branch: { select: { id: true, branchCode: true, name: true } },
  department: { select: { id: true, name: true, code: true } },
  createdByUser: { select: { id: true, name: true, email: true } },
  assignments: {
    where: { isActive: true },
    include: {
      employee: {
        select: {
          id: true,
          employeeCode: true,
          designation: true,
          user: { select: { id: true, name: true, email: true, mobileNumber: true } },
        },
      },
    },
  },
  _count: {
    select: { comments: true, attachments: true },
  },
} satisfies Prisma.TaskInclude;

export async function listTasks(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    page: number;
    limit: number;
    search?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    branchId?: string;
    departmentId?: string;
    assigneeEmployeeId?: string;
    overdueOnly?: boolean;
    onlyMyTasks?: boolean;
  },
) {
  const now = new Date();
  const actorEmpId = await getActorEmployeeId(prisma, actor);
  let scopedWhere: Prisma.TaskWhereInput = { companyId: actor.companyId };

  if (query.onlyMyTasks) {
    if (!actorEmpId) {
      return {
        items: [],
        pagination: { page: query.page, limit: query.limit, total: 0, totalPages: 1 },
      };
    }
    scopedWhere = {
      ...scopedWhere,
      assignments: { some: { employeeId: actorEmpId, isActive: true } },
    };
  } else if (!hasFullCompanyAuthority(actor)) {
    let branchIds: string[] | null = null;
    let deptIds: string[] | null = null;
    try {
      const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
        moduleCode: SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
        action: 'READ',
        requestedBranchId: query.branchId,
        requestedDepartmentId: query.departmentId,
      });
      branchIds = scope.branchIds;
      deptIds = scope.departmentIds;
    } catch {
      if (!actorEmpId) {
        throw new ForbiddenError('Insufficient permissions to view tasks', 'TASK_ACCESS_DENIED');
      }
      // Fall back to own assigned/created tasks
      scopedWhere = {
        ...scopedWhere,
        OR: [
          { createdByUserId: actor.userId },
          { assignments: { some: { employeeId: actorEmpId, isActive: true } } },
        ],
      };
      branchIds = [];
      deptIds = [];
    }

    if (!scopedWhere.OR) {
      const orClauses: Prisma.TaskWhereInput[] = [{ createdByUserId: actor.userId }];
      if (actorEmpId) {
        orClauses.push({ assignments: { some: { employeeId: actorEmpId, isActive: true } } });
      }
      if (branchIds !== null) {
        orClauses.push({ branchId: { in: branchIds } });
      }
      if (deptIds !== null) {
        orClauses.push({ departmentId: { in: deptIds } });
      }
      scopedWhere = { ...scopedWhere, OR: orClauses };
    }
  }

  const where: Prisma.TaskWhereInput = {
    AND: [
      scopedWhere,
      ...(query.status ? [{ status: query.status }] : []),
      ...(query.priority ? [{ priority: query.priority }] : []),
      ...(query.branchId ? [{ branchId: query.branchId }] : []),
      ...(query.departmentId ? [{ departmentId: query.departmentId }] : []),
      ...(query.assigneeEmployeeId
        ? [{ assignments: { some: { employeeId: query.assigneeEmployeeId, isActive: true } } }]
        : []),
      ...(query.overdueOnly
        ? [
            {
              dueDate: { lt: now },
              status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
            },
          ]
        : []),
      ...(query.search
        ? [
            {
              OR: [
                { taskCode: { contains: query.search, mode: 'insensitive' as const } },
                { title: { contains: query.search, mode: 'insensitive' as const } },
              ],
            },
          ]
        : []),
    ],
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items] = await prisma.$transaction([
    prisma.task.count({ where }),
    prisma.task.findMany({
      where,
      include: taskDetailInclude,
      orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }],
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: items.map((t) => withDerivedOverdue(t, now)),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getTaskById(prisma: PrismaClient, actor: AuthContext, taskId: string) {
  const task = await prisma.task.findFirst({
    where: { id: taskId, companyId: actor.companyId },
    include: {
      ...taskDetailInclude,
      attachments: {
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          fileName: true,
          originalName: true,
          mimeType: true,
          fileSize: true,
          createdAt: true,
          uploadedByUser: { select: { id: true, name: true } },
        },
      },
    },
  });

  if (!task) {
    throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
  }

  await assertCanAccessTask(prisma, actor, task, false);
  return withDerivedOverdue(task);
}

export async function updateTask(
  prisma: PrismaClient,
  deps: TaskDependencies,
  actor: AuthContext,
  taskId: string,
  input: UpdateTaskInput,
  context?: RequestContext,
) {
  const existing = await prisma.task.findFirst({
    where: { id: taskId, companyId: actor.companyId },
    include: { assignments: { where: { isActive: true } } },
  });
  if (!existing) throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');

  await assertCanAccessTask(prisma, actor, existing, true);

  const effectiveStartDate = input.startDate !== undefined ? input.startDate : existing.startDate;
  const effectiveDueDate = input.dueDate ?? existing.dueDate;
  if (effectiveStartDate && effectiveStartDate.getTime() > effectiveDueDate.getTime()) {
    throw new ValidationError('Start date cannot be after due date', 'INVALID_TASK_DATES');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const task = await tx.task.update({
      where: { id: existing.id },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
        ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
        ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
        ...(input.estimatedHours !== undefined
          ? {
              estimatedHours:
                input.estimatedHours === null ? null : new Prisma.Decimal(input.estimatedHours),
            }
          : {}),
        ...(input.progressPercentage !== undefined
          ? { progressPercentage: input.progressPercentage }
          : {}),
      },
      include: taskDetailInclude,
    });

    if (input.dueDate && input.dueDate.getTime() !== existing.dueDate.getTime()) {
      await cancelPendingJobsForReference(tx, actor.companyId, 'TASK', existing.id);
      if (task.status !== TaskStatus.COMPLETED && task.status !== TaskStatus.CANCELLED) {
        await scheduleTaskJobs(tx, actor.companyId, {
          id: task.id,
          taskCode: task.taskCode,
          branchId: task.branchId,
          departmentId: task.departmentId,
          dueDate: task.dueDate,
        });
      }
    }

    await tx.taskHistory.create({
      data: {
        companyId: actor.companyId,
        taskId: existing.id,
        action: input.priority !== undefined && input.priority !== existing.priority
          ? 'PRIORITY_CHANGED'
          : 'UPDATED',
        previousValue: {
          title: existing.title,
          priority: existing.priority,
          dueDate: existing.dueDate.toISOString(),
          progressPercentage: existing.progressPercentage,
        },
        newValue: {
          title: task.title,
          priority: task.priority,
          dueDate: task.dueDate.toISOString(),
          progressPercentage: task.progressPercentage,
        },
        remarks: 'Task updated',
        actorUserId: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'TASK_UPDATED',
      entityType: SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
      entityId: task.id,
      metadata: { taskCode: task.taskCode, changes: Object.keys(input) },
      context,
    });

    return task;
  });

  if (updated.assignments.length > 0) {
    await dispatchNotification(prisma, deps, {
      companyId: actor.companyId,
      targets: toNotificationTargets(updated.assignments.map((a) => a.employee)),
      channel: NotificationChannel.EMAIL_AND_SMS,
      eventType: 'TASK_UPDATED',
      referenceModule: 'TASK',
      referenceId: updated.id,
      subject: `Task Updated: ${updated.taskCode} - ${updated.title}`,
      bodyText: `Task ${updated.taskCode} ("${updated.title}") has been updated. Current status: ${updated.status}, Progress: ${updated.progressPercentage}%.`,
    });
  }

  return withDerivedOverdue(updated);
}

export async function transitionTaskStatus(
  prisma: PrismaClient,
  deps: TaskDependencies,
  actor: AuthContext,
  taskId: string,
  input: UpdateTaskStatusInput,
  context?: RequestContext,
) {
  const existing = await prisma.task.findFirst({
    where: { id: taskId, companyId: actor.companyId },
    include: { assignments: { where: { isActive: true } } },
  });
  if (!existing) throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');

  const isManagementTarget =
    input.status === TaskStatus.CANCELLED || input.status === TaskStatus.REOPENED;
  await assertCanAccessTask(prisma, actor, existing, isManagementTarget);

  if (existing.status === input.status) {
    throw new ValidationError(`Task is already in status ${input.status}`, 'SAME_TASK_STATUS');
  }

  const allowed = VALID_TASK_TRANSITIONS[existing.status] ?? [];
  if (!allowed.includes(input.status)) {
    throw new ValidationError(
      `Invalid task status transition from ${existing.status} to ${input.status}`,
      'INVALID_TASK_TRANSITION',
    );
  }

  const now = new Date();
  const nextProgress =
    input.status === TaskStatus.COMPLETED
      ? 100
      : input.progressPercentage ?? existing.progressPercentage;

  const updated = await prisma.$transaction(async (tx) => {
    const task = await tx.task.update({
      where: { id: existing.id },
      data: {
        status: input.status,
        progressPercentage: nextProgress,
        ...(input.status === TaskStatus.COMPLETED
          ? { completionDate: now }
          : input.status === TaskStatus.REOPENED
            ? { completionDate: null }
            : {}),
      },
      include: taskDetailInclude,
    });

    if (input.status === TaskStatus.COMPLETED || input.status === TaskStatus.CANCELLED) {
      await cancelPendingJobsForReference(tx, actor.companyId, 'TASK', existing.id);
    } else if (input.status === TaskStatus.REOPENED) {
      await scheduleTaskJobs(tx, actor.companyId, {
        id: task.id,
        taskCode: task.taskCode,
        branchId: task.branchId,
        departmentId: task.departmentId,
        dueDate: task.dueDate,
      });
    }

    await tx.taskHistory.create({
      data: {
        companyId: actor.companyId,
        taskId: existing.id,
        action: 'STATUS_CHANGED',
        previousValue: { status: existing.status, progressPercentage: existing.progressPercentage },
        newValue: { status: task.status, progressPercentage: task.progressPercentage },
        remarks: input.remarks ?? `Status transitioned to ${task.status}`,
        actorUserId: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: input.status === TaskStatus.COMPLETED ? 'TASK_COMPLETED' : 'TASK_STATUS_CHANGED',
      entityType: SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
      entityId: task.id,
      metadata: {
        taskCode: task.taskCode,
        fromStatus: existing.status,
        toStatus: task.status,
      },
      context,
    });

    return task;
  });

  if (input.status === TaskStatus.COMPLETED && updated.assignments.length > 0) {
    const targets: NotificationTarget[] = [
      ...toNotificationTargets(updated.assignments.map((a) => a.employee)),
      {
        userId: updated.createdByUser.id,
        name: updated.createdByUser.name,
        email: updated.createdByUser.email,
      },
    ];
    await dispatchNotification(prisma, deps, {
      companyId: actor.companyId,
      targets,
      channel: NotificationChannel.EMAIL_AND_SMS,
      eventType: 'TASK_COMPLETED',
      referenceModule: 'TASK',
      referenceId: updated.id,
      subject: `Task Completed: ${updated.taskCode} - ${updated.title}`,
      bodyText: `Task ${updated.taskCode} ("${updated.title}") has been marked COMPLETED.`,
    });
  }

  return withDerivedOverdue(updated);
}

export async function reassignTask(
  prisma: PrismaClient,
  deps: TaskDependencies,
  actor: AuthContext,
  taskId: string,
  input: { assigneeEmployeeIds: string[]; remarks?: string },
  context?: RequestContext,
) {
  const existing = await prisma.task.findFirst({
    where: { id: taskId, companyId: actor.companyId },
    include: { assignments: { where: { isActive: true } } },
  });
  if (!existing) throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');

  await assertCanAccessTask(prisma, actor, existing, true);

  if (existing.status === TaskStatus.COMPLETED || existing.status === TaskStatus.CANCELLED) {
    throw new ValidationError(
      `Cannot reassign a task in status ${existing.status}`,
      'INVALID_TASK_STATUS',
    );
  }

  const outcome = await prisma.$transaction(async (tx) => {
    const assignees = await resolveActiveEmployeesForTask(
      tx,
      actor.companyId,
      input.assigneeEmployeeIds,
      existing.branchId,
      existing.departmentId,
    );

    const prevEmployeeIds = existing.assignments.map((a) => a.employeeId);
    const now = new Date();

    await tx.taskAssignment.updateMany({
      where: { taskId: existing.id, isActive: true },
      data: {
        isActive: false,
        unassignedByUserId: actor.userId,
        unassignedAt: now,
        note: input.remarks ?? 'Reassigned',
      },
    });

    await tx.taskAssignment.createMany({
      data: assignees.map((emp) => ({
        companyId: actor.companyId,
        taskId: existing.id,
        employeeId: emp.id,
        isActive: true,
        assignedByUserId: actor.userId,
        note: input.remarks ?? null,
      })),
    });

    await tx.taskHistory.create({
      data: {
        companyId: actor.companyId,
        taskId: existing.id,
        action: 'REASSIGNED',
        previousValue: { assigneeEmployeeIds: prevEmployeeIds },
        newValue: { assigneeEmployeeIds: assignees.map((e) => e.id) },
        remarks: input.remarks ?? 'Task reassigned',
        actorUserId: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'TASK_REASSIGNED',
      entityType: SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
      entityId: existing.id,
      metadata: {
        taskCode: existing.taskCode,
        previousAssignees: prevEmployeeIds,
        newAssignees: assignees.map((e) => e.id),
      },
      context,
    });

    const hydrated = await tx.task.findUnique({
      where: { id: existing.id },
      include: taskDetailInclude,
    });

    return { task: hydrated!, assignees };
  });

  await dispatchNotification(prisma, deps, {
    companyId: actor.companyId,
    targets: toNotificationTargets(outcome.assignees),
    channel: NotificationChannel.EMAIL_AND_SMS,
    eventType: 'TASK_REASSIGNED',
    referenceModule: 'TASK',
    referenceId: outcome.task.id,
    subject: `Task Reassigned to You: ${outcome.task.taskCode}`,
    bodyText: `Task ${outcome.task.taskCode} ("${outcome.task.title}") has been reassigned to you. Due: ${formatIstTimestamp(outcome.task.dueDate)} IST.`,
  });

  return withDerivedOverdue(outcome.task);
}

export async function addTaskComment(
  prisma: PrismaClient,
  actor: AuthContext,
  taskId: string,
  input: { comment: string; progressPercentage?: number },
  context?: RequestContext,
) {
  const existing = await prisma.task.findFirst({
    where: { id: taskId, companyId: actor.companyId },
    include: { assignments: { where: { isActive: true } } },
  });
  if (!existing) throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');

  await assertCanAccessTask(prisma, actor, existing, false);

  return prisma.$transaction(async (tx) => {
    const actorEmp = await tx.employee.findFirst({
      where: { companyId: actor.companyId, userId: actor.userId },
      select: { id: true },
    });

    const createdComment = await tx.taskComment.create({
      data: {
        companyId: actor.companyId,
        taskId: existing.id,
        authorUserId: actor.userId,
        authorEmployeeId: actorEmp?.id ?? null,
        comment: input.comment,
        progressPercentage: input.progressPercentage ?? null,
      },
      include: {
        authorUser: { select: { id: true, name: true, email: true } },
      },
    });

    if (input.progressPercentage !== undefined) {
      await tx.task.update({
        where: { id: existing.id },
        data: { progressPercentage: input.progressPercentage },
      });
    }

    await tx.taskHistory.create({
      data: {
        companyId: actor.companyId,
        taskId: existing.id,
        action: 'COMMENT_ADDED',
        newValue: {
          commentId: createdComment.id,
          ...(input.progressPercentage !== undefined
            ? { progressPercentage: input.progressPercentage }
            : {}),
        },
        remarks: 'Comment added to task',
        actorUserId: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'TASK_COMMENT_ADDED',
      entityType: SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
      entityId: existing.id,
      metadata: { commentId: createdComment.id },
      context,
    });

    return createdComment;
  });
}

export async function listTaskComments(
  prisma: PrismaClient,
  actor: AuthContext,
  taskId: string,
) {
  const existing = await prisma.task.findFirst({
    where: { id: taskId, companyId: actor.companyId },
    include: { assignments: { where: { isActive: true } } },
  });
  if (!existing) throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');

  await assertCanAccessTask(prisma, actor, existing, false);

  return prisma.taskComment.findMany({
    where: { taskId: existing.id, companyId: actor.companyId },
    include: {
      authorUser: { select: { id: true, name: true, email: true } },
      attachments: true,
    },
    orderBy: { createdAt: 'asc' },
  });
}

export async function uploadTaskAttachment(
  prisma: PrismaClient,
  actor: AuthContext,
  taskId: string,
  file: Express.Multer.File,
  commentId?: string,
  context?: RequestContext,
) {
  const existing = await prisma.task.findFirst({
    where: { id: taskId, companyId: actor.companyId },
    include: { assignments: { where: { isActive: true } } },
  });
  if (!existing) throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');

  await assertCanAccessTask(prisma, actor, existing, false);

  if (commentId) {
    const comment = await prisma.taskComment.findFirst({
      where: { id: commentId, taskId: existing.id },
      select: { id: true },
    });
    if (!comment) throw new NotFoundError('Task comment not found', 'COMMENT_NOT_FOUND');
  }

  const validated = validateUploadedFileBuffer(
    file,
    ALLOWED_DOCUMENT_MIME_TYPES,
    'task attachment',
  );

  const stored = await storageService.uploadFile({
    folder: `tasks/${actor.companyId}/${existing.id}`,
    buffer: file.buffer,
    mimeType: validated.mimeType,
    extension: validated.extension,
    originalName: file.originalname,
  });

  try {
    return await prisma.$transaction(async (tx) => {
      const att = await tx.taskAttachment.create({
        data: {
          companyId: actor.companyId,
          taskId: existing.id,
          commentId: commentId ?? null,
          fileName: path.basename(stored.key),
          originalName: file.originalname,
          mimeType: validated.mimeType,
          fileSize: stored.size,
          storageKey: stored.key,
          storageDriver: stored.driver === 'S3' ? StorageDriver.S3 : StorageDriver.LOCAL,
          uploadedByUserId: actor.userId,
        },
      });

      await tx.taskHistory.create({
        data: {
          companyId: actor.companyId,
          taskId: existing.id,
          action: 'ATTACHMENT_ADDED',
          newValue: { attachmentId: att.id, originalName: att.originalName },
          actorUserId: actor.userId,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'TASK_ATTACHMENT_UPLOADED',
        entityType: SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
        entityId: existing.id,
        metadata: { attachmentId: att.id, originalName: att.originalName },
        context,
      });

      return att;
    });
  } catch (err) {
    await storageService.deleteFile(stored.key, stored.driver).catch(() => undefined);
    throw err;
  }
}

export async function getTaskAttachmentDownload(
  prisma: PrismaClient,
  actor: AuthContext,
  taskId: string,
  attachmentId: string,
) {
  const existing = await prisma.task.findFirst({
    where: { id: taskId, companyId: actor.companyId },
    include: { assignments: { where: { isActive: true } } },
  });
  if (!existing) throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');

  await assertCanAccessTask(prisma, actor, existing, false);

  const attachment = await prisma.taskAttachment.findFirst({
    where: { id: attachmentId, taskId: existing.id, companyId: actor.companyId },
  });
  if (!attachment) {
    throw new NotFoundError('Task attachment not found', 'ATTACHMENT_NOT_FOUND');
  }

  if (isProductionStorageMode() || attachment.storageDriver === StorageDriver.S3) {
    const signedUrl = await storageService.getSignedUrl(
      attachment.storageKey,
      {
        downloadFilename: attachment.originalName,
        contentType: attachment.mimeType,
        expiresInSeconds: 300,
      },
      attachment.storageDriver,
    );
    return { mode: 'SIGNED_URL' as const, signedUrl, attachment };
  }

  const file = await storageService.getFile(attachment.storageKey, attachment.storageDriver);
  return { mode: 'BUFFER' as const, buffer: file.buffer, attachment };
}

export async function getTaskHistory(prisma: PrismaClient, actor: AuthContext, taskId: string) {
  const existing = await prisma.task.findFirst({
    where: { id: taskId, companyId: actor.companyId },
    include: { assignments: { where: { isActive: true } } },
  });
  if (!existing) throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');

  await assertCanAccessTask(prisma, actor, existing, false);

  return prisma.taskHistory.findMany({
    where: { taskId: existing.id, companyId: actor.companyId },
    include: { actorUser: { select: { id: true, name: true, email: true } } },
    orderBy: { createdAt: 'asc' },
  });
}

export async function getWorkflowAndTaskDashboard(
  prisma: PrismaClient,
  actor: AuthContext,
  query: { branchId?: string; departmentId?: string },
) {
  const now = new Date();
  let branchScopeIds: string[] | null = query.branchId ? [query.branchId] : null;
  let deptScopeIds: string[] | null = query.departmentId ? [query.departmentId] : null;
  let selfOnly = false;

  if (!hasFullCompanyAuthority(actor)) {
    try {
      const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
        moduleCode: SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
        action: 'READ',
        requestedBranchId: query.branchId,
        requestedDepartmentId: query.departmentId,
      });
      branchScopeIds = scope.branchIds;
      deptScopeIds = scope.departmentIds;
    } catch {
      selfOnly = true;
    }
  }

  const actorEmpId = await getActorEmployeeId(prisma, actor);

  const taskWhere: Prisma.TaskWhereInput = {
    companyId: actor.companyId,
    ...(selfOnly
      ? actorEmpId
        ? { assignments: { some: { employeeId: actorEmpId, isActive: true } } }
        : { id: { in: [] } }
      : {
          ...(branchScopeIds !== null ? { branchId: { in: branchScopeIds } } : {}),
          ...(deptScopeIds !== null ? { departmentId: { in: deptScopeIds } } : {}),
        }),
  };

  const approvalWhere: Prisma.ApprovalRequestWhereInput = {
    companyId: actor.companyId,
    ...(selfOnly
      ? { requestedByUserId: actor.userId }
      : {
          ...(branchScopeIds !== null ? { branchId: { in: branchScopeIds } } : {}),
          ...(deptScopeIds !== null ? { departmentId: { in: deptScopeIds } } : {}),
        }),
  };

  const [tasks, approvals, escalatedCount] = await Promise.all([
    prisma.task.findMany({
      where: taskWhere,
      include: {
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
        assignments: {
          where: { isActive: true },
          include: {
            employee: {
              select: { id: true, employeeCode: true, user: { select: { name: true } } },
            },
          },
        },
      },
    }),
    prisma.approvalRequest.findMany({
      where: approvalWhere,
      select: { id: true, status: true },
    }),
    prisma.approvalAction.count({
      where: {
        companyId: actor.companyId,
        actionType: ApprovalActionType.ESCALATE,
        approvalRequest: approvalWhere,
      },
    }),
  ]);

  let myAssignedTasks = 0;
  let pendingTasks = 0;
  let inProgressTasks = 0;
  let underReviewTasks = 0;
  let completedTasks = 0;
  let reopenedTasks = 0;
  let cancelledTasks = 0;
  let overdueTasks = 0;

  const deptMap = new Map<string, { departmentId: string; departmentName: string; total: number; completed: number; overdue: number }>();
  const branchMap = new Map<string, { branchId: string; branchCode: string; branchName: string; total: number; completed: number; overdue: number }>();
  const empMap = new Map<string, { employeeId: string; employeeCode: string; name: string; total: number; completed: number; overdue: number }>();

  for (const t of tasks) {
    const isOverdue =
      t.dueDate.getTime() < now.getTime() &&
      t.status !== TaskStatus.COMPLETED &&
      t.status !== TaskStatus.CANCELLED;

    if (isOverdue) overdueTasks += 1;
    if (t.status === TaskStatus.PENDING) pendingTasks += 1;
    else if (t.status === TaskStatus.IN_PROGRESS) inProgressTasks += 1;
    else if (t.status === TaskStatus.UNDER_REVIEW) underReviewTasks += 1;
    else if (t.status === TaskStatus.COMPLETED) completedTasks += 1;
    else if (t.status === TaskStatus.REOPENED) reopenedTasks += 1;
    else if (t.status === TaskStatus.CANCELLED) cancelledTasks += 1;

    if (actorEmpId && t.assignments.some((a) => a.employeeId === actorEmpId)) {
      myAssignedTasks += 1;
    }

    if (t.department) {
      const cur = deptMap.get(t.department.id) ?? {
        departmentId: t.department.id,
        departmentName: t.department.name,
        total: 0,
        completed: 0,
        overdue: 0,
      };
      cur.total += 1;
      if (t.status === TaskStatus.COMPLETED) cur.completed += 1;
      if (isOverdue) cur.overdue += 1;
      deptMap.set(t.department.id, cur);
    }

    if (t.branch) {
      const cur = branchMap.get(t.branch.id) ?? {
        branchId: t.branch.id,
        branchCode: t.branch.branchCode,
        branchName: t.branch.name,
        total: 0,
        completed: 0,
        overdue: 0,
      };
      cur.total += 1;
      if (t.status === TaskStatus.COMPLETED) cur.completed += 1;
      if (isOverdue) cur.overdue += 1;
      branchMap.set(t.branch.id, cur);
    }

    for (const a of t.assignments) {
      const cur = empMap.get(a.employee.id) ?? {
        employeeId: a.employee.id,
        employeeCode: a.employee.employeeCode,
        name: a.employee.user.name,
        total: 0,
        completed: 0,
        overdue: 0,
      };
      cur.total += 1;
      if (t.status === TaskStatus.COMPLETED) cur.completed += 1;
      if (isOverdue) cur.overdue += 1;
      empMap.set(a.employee.id, cur);
    }
  }

  return {
    tasks: {
      totalTasks: tasks.length,
      myAssignedTasks,
      pendingTasks,
      inProgressTasks,
      underReviewTasks,
      completedTasks,
      reopenedTasks,
      cancelledTasks,
      overdueTasks,
    },
    approvals: {
      totalRequests: approvals.length,
      pendingApprovals: approvals.filter(
        (a) =>
          a.status === ApprovalRequestStatus.PENDING ||
          a.status === ApprovalRequestStatus.IN_PROGRESS,
      ).length,
      approvedRequests: approvals.filter((a) => a.status === ApprovalRequestStatus.APPROVED).length,
      rejectedRequests: approvals.filter((a) => a.status === ApprovalRequestStatus.REJECTED).length,
      returnedRequests: approvals.filter(
        (a) => a.status === ApprovalRequestStatus.RETURNED_FOR_CORRECTION,
      ).length,
      escalatedRequests: escalatedCount,
    },
    departmentSummary: Array.from(deptMap.values()),
    branchSummary: Array.from(branchMap.values()),
    employeeSummary: Array.from(empMap.values()),
  };
}
