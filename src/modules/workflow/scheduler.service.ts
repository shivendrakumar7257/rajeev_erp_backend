import {
  ApprovalActionType,
  ApprovalRequestStatus,
  ApprovalStepStatus,
  EscalationRecipientType,
  EscalationTargetType,
  NotificationChannel,
  Prisma,
  PrismaClient,
  ReminderTargetType,
  ScheduledJobStatus,
  TaskStatus,
} from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../services/audit.service';
import { EmailSender } from '../../services/email.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import { hasFullCompanyAuthority } from '../../services/permission.service';
import { SmsSender } from '../../services/sms.service';
import { ForbiddenError, NotFoundError } from '../../utils/errors';
import {
  resolveEscalationRecipients,
  resolveStepApproverTargets,
} from './approver-resolver';
import { dispatchNotification, NotificationTarget } from './notification-dispatcher.service';

export const DEFAULT_BUSINESS_TIMEZONE = 'Asia/Kolkata';

export interface SchedulerDependencies {
  emailSender?: EmailSender;
  smsSender?: SmsSender;
}

function assertSchedulerConfigAuthority(actor: AuthContext): void {
  if (!hasFullCompanyAuthority(actor)) {
    throw new ForbiddenError(
      'Only Super Admin or unrestricted Admin can configure reminder and escalation rules',
      'SCHEDULER_ADMIN_REQUIRED',
    );
  }
}

export function addMinutes(baseDate: Date, minutes: number): Date {
  return new Date(baseDate.getTime() + minutes * 60_000);
}

export function formatIstTimestamp(date: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: DEFAULT_BUSINESS_TIMEZONE,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(date);
}

export async function createReminderRule(
  prisma: PrismaClient,
  actor: AuthContext,
  input: {
    name: string;
    targetType: ReminderTargetType;
    branchId?: string | null;
    departmentId?: string | null;
    triggerOffsetMinutes: number;
    reminderIntervalMinutes: number;
    maxReminders: number;
    channel: NotificationChannel;
    isActive: boolean;
  },
  context?: RequestContext,
) {
  assertSchedulerConfigAuthority(actor);
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (input.branchId) {
    const b = await prisma.branch.findFirst({
      where: { id: input.branchId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!b) throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }
  if (input.departmentId) {
    const d = await prisma.department.findFirst({
      where: { id: input.departmentId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!d) throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
  }

  const rule = await prisma.reminderRule.create({
    data: {
      companyId: actor.companyId,
      name: input.name,
      targetType: input.targetType,
      branchId: input.branchId ?? null,
      departmentId: input.departmentId ?? null,
      triggerOffsetMinutes: input.triggerOffsetMinutes,
      reminderIntervalMinutes: input.reminderIntervalMinutes,
      maxReminders: input.maxReminders,
      channel: input.channel,
      isActive: input.isActive,
      createdById: actor.userId,
      updatedById: actor.userId,
    },
  });

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'REMINDER_RULE_CREATED',
    entityType: SYSTEM_MODULE_CODES.REMINDERS_ESCALATION,
    entityId: rule.id,
    metadata: {
      name: rule.name,
      targetType: rule.targetType,
      channel: rule.channel,
    },
    context,
  });

  return rule;
}

export async function listReminderRules(prisma: PrismaClient, actor: AuthContext) {
  return prisma.reminderRule.findMany({
    where: { companyId: actor.companyId },
    include: {
      branch: { select: { id: true, branchCode: true, name: true } },
      department: { select: { id: true, name: true, code: true } },
    },
    orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
  });
}

export async function updateReminderRule(
  prisma: PrismaClient,
  actor: AuthContext,
  ruleId: string,
  input: Partial<{
    name: string;
    targetType: ReminderTargetType;
    branchId: string | null;
    departmentId: string | null;
    triggerOffsetMinutes: number;
    reminderIntervalMinutes: number;
    maxReminders: number;
    channel: NotificationChannel;
    isActive: boolean;
  }>,
  context?: RequestContext,
) {
  assertSchedulerConfigAuthority(actor);
  const existing = await prisma.reminderRule.findFirst({
    where: { id: ruleId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Reminder rule not found', 'REMINDER_RULE_NOT_FOUND');
  }

  const updated = await prisma.reminderRule.update({
    where: { id: existing.id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.targetType !== undefined ? { targetType: input.targetType } : {}),
      ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      ...(input.triggerOffsetMinutes !== undefined ? { triggerOffsetMinutes: input.triggerOffsetMinutes } : {}),
      ...(input.reminderIntervalMinutes !== undefined
        ? { reminderIntervalMinutes: input.reminderIntervalMinutes }
        : {}),
      ...(input.maxReminders !== undefined ? { maxReminders: input.maxReminders } : {}),
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      updatedById: actor.userId,
    },
  });

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'REMINDER_RULE_UPDATED',
    entityType: SYSTEM_MODULE_CODES.REMINDERS_ESCALATION,
    entityId: updated.id,
    metadata: { changes: Object.keys(input) },
    context,
  });

  return updated;
}

export async function createEscalationRule(
  prisma: PrismaClient,
  actor: AuthContext,
  input: {
    name: string;
    targetType: EscalationTargetType;
    branchId?: string | null;
    departmentId?: string | null;
    delayMinutes: number;
    escalationRecipientType: EscalationRecipientType;
    recipientEmployeeId?: string | null;
    channel: NotificationChannel;
    maxEscalationAttempts: number;
    repeatIntervalMinutes: number;
    isActive: boolean;
  },
  context?: RequestContext,
) {
  assertSchedulerConfigAuthority(actor);
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (input.recipientEmployeeId) {
    const emp = await prisma.employee.findFirst({
      where: { id: input.recipientEmployeeId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!emp) throw new NotFoundError('Recipient employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  const rule = await prisma.escalationRule.create({
    data: {
      companyId: actor.companyId,
      name: input.name,
      targetType: input.targetType,
      branchId: input.branchId ?? null,
      departmentId: input.departmentId ?? null,
      delayMinutes: input.delayMinutes,
      escalationRecipientType: input.escalationRecipientType,
      recipientEmployeeId: input.recipientEmployeeId ?? null,
      channel: input.channel,
      maxEscalationAttempts: input.maxEscalationAttempts,
      repeatIntervalMinutes: input.repeatIntervalMinutes,
      isActive: input.isActive,
      createdById: actor.userId,
      updatedById: actor.userId,
    },
  });

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'ESCALATION_RULE_CREATED',
    entityType: SYSTEM_MODULE_CODES.REMINDERS_ESCALATION,
    entityId: rule.id,
    metadata: {
      name: rule.name,
      targetType: rule.targetType,
      escalationRecipientType: rule.escalationRecipientType,
    },
    context,
  });

  return rule;
}

export async function listEscalationRules(prisma: PrismaClient, actor: AuthContext) {
  return prisma.escalationRule.findMany({
    where: { companyId: actor.companyId },
    include: {
      branch: { select: { id: true, branchCode: true, name: true } },
      department: { select: { id: true, name: true, code: true } },
      recipientEmployee: {
        select: { id: true, employeeCode: true, user: { select: { name: true, email: true } } },
      },
    },
    orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
  });
}

export async function updateEscalationRule(
  prisma: PrismaClient,
  actor: AuthContext,
  ruleId: string,
  input: Partial<{
    name: string;
    targetType: EscalationTargetType;
    branchId: string | null;
    departmentId: string | null;
    delayMinutes: number;
    escalationRecipientType: EscalationRecipientType;
    recipientEmployeeId: string | null;
    channel: NotificationChannel;
    maxEscalationAttempts: number;
    repeatIntervalMinutes: number;
    isActive: boolean;
  }>,
  context?: RequestContext,
) {
  assertSchedulerConfigAuthority(actor);
  const existing = await prisma.escalationRule.findFirst({
    where: { id: ruleId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Escalation rule not found', 'ESCALATION_RULE_NOT_FOUND');
  }

  const updated = await prisma.escalationRule.update({
    where: { id: existing.id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.targetType !== undefined ? { targetType: input.targetType } : {}),
      ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      ...(input.delayMinutes !== undefined ? { delayMinutes: input.delayMinutes } : {}),
      ...(input.escalationRecipientType !== undefined
        ? { escalationRecipientType: input.escalationRecipientType }
        : {}),
      ...(input.recipientEmployeeId !== undefined ? { recipientEmployeeId: input.recipientEmployeeId } : {}),
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
      ...(input.maxEscalationAttempts !== undefined ? { maxEscalationAttempts: input.maxEscalationAttempts } : {}),
      ...(input.repeatIntervalMinutes !== undefined ? { repeatIntervalMinutes: input.repeatIntervalMinutes } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      updatedById: actor.userId,
    },
  });

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'ESCALATION_RULE_UPDATED',
    entityType: SYSTEM_MODULE_CODES.REMINDERS_ESCALATION,
    entityId: updated.id,
    metadata: { changes: Object.keys(input) },
    context,
  });

  return updated;
}

export async function enqueueScheduledJobIdempotent(
  db: PrismaClient | Prisma.TransactionClient,
  input: {
    companyId: string;
    jobType: string;
    referenceModule: string;
    referenceId: string;
    ruleId?: string | null;
    payload: Prisma.InputJsonValue;
    runAt: Date;
    maxAttempts?: number;
    idempotencyKey: string;
  },
) {
  const existing = await db.scheduledJob.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
  });
  if (existing) {
    if (existing.status === ScheduledJobStatus.CANCELLED) {
      return db.scheduledJob.update({
        where: { id: existing.id },
        data: {
          status: ScheduledJobStatus.PENDING,
          runAt: input.runAt,
          payload: input.payload,
          attempts: 0,
          nextRetryAt: null,
          lastError: null,
        },
      });
    }
    return existing;
  }

  await db.scheduledJob.createMany({
    data: [
      {
        companyId: input.companyId,
        jobType: input.jobType,
        referenceModule: input.referenceModule,
        referenceId: input.referenceId,
        ruleId: input.ruleId ?? null,
        payload: input.payload,
        timezone: DEFAULT_BUSINESS_TIMEZONE,
        runAt: input.runAt,
        status: ScheduledJobStatus.PENDING,
        attempts: 0,
        maxAttempts: input.maxAttempts ?? 3,
        idempotencyKey: input.idempotencyKey,
      },
    ],
    skipDuplicates: true,
  });

  return db.scheduledJob.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
}

export async function cancelPendingJobsForReference(
  db: PrismaClient | Prisma.TransactionClient,
  companyId: string,
  referenceModule: string,
  referenceId: string,
) {
  return db.scheduledJob.updateMany({
    where: {
      companyId,
      referenceModule,
      referenceId,
      status: ScheduledJobStatus.PENDING,
    },
    data: {
      status: ScheduledJobStatus.CANCELLED,
    },
  });
}

export async function scheduleTaskJobs(
  db: PrismaClient | Prisma.TransactionClient,
  companyId: string,
  task: {
    id: string;
    taskCode: string;
    branchId: string | null;
    departmentId: string | null;
    dueDate: Date;
  },
) {
  const reminderRules = await db.reminderRule.findMany({
    where: {
      companyId,
      isActive: true,
      targetType: { in: [ReminderTargetType.TASK_DEADLINE, ReminderTargetType.TASK_OVERDUE] },
      OR: [...(task.branchId ? [{ branchId: task.branchId }] : []), { branchId: null }],
    },
  });

  for (const rule of reminderRules) {
    if (rule.departmentId && rule.departmentId !== task.departmentId) continue;
    const runAt = addMinutes(task.dueDate, rule.triggerOffsetMinutes);
    await enqueueScheduledJobIdempotent(db, {
      companyId,
      jobType: rule.targetType === ReminderTargetType.TASK_OVERDUE ? 'TASK_OVERDUE_REMINDER' : 'TASK_DEADLINE_REMINDER',
      referenceModule: 'TASK',
      referenceId: task.id,
      ruleId: rule.id,
      payload: {
        taskId: task.id,
        taskCode: task.taskCode,
        ruleId: rule.id,
        occurrence: 1,
        maxOccurrences: rule.maxReminders,
        intervalMinutes: rule.reminderIntervalMinutes,
        channel: rule.channel,
      },
      runAt,
      idempotencyKey: `TASK_REMINDER:${task.id}:${rule.id}:1:${task.dueDate.toISOString()}`,
    });
  }

  const escalationRules = await db.escalationRule.findMany({
    where: {
      companyId,
      isActive: true,
      targetType: EscalationTargetType.TASK_OVERDUE,
      OR: [...(task.branchId ? [{ branchId: task.branchId }] : []), { branchId: null }],
    },
  });

  for (const rule of escalationRules) {
    if (rule.departmentId && rule.departmentId !== task.departmentId) continue;
    const runAt = addMinutes(task.dueDate, rule.delayMinutes);
    await enqueueScheduledJobIdempotent(db, {
      companyId,
      jobType: 'TASK_ESCALATION',
      referenceModule: 'TASK',
      referenceId: task.id,
      ruleId: rule.id,
      payload: {
        taskId: task.id,
        taskCode: task.taskCode,
        ruleId: rule.id,
        occurrence: 1,
        maxOccurrences: rule.maxEscalationAttempts,
        intervalMinutes: rule.repeatIntervalMinutes,
        channel: rule.channel,
        recipientType: rule.escalationRecipientType,
        recipientEmployeeId: rule.recipientEmployeeId,
      },
      runAt,
      idempotencyKey: `TASK_ESCALATION:${task.id}:${rule.id}:1:${task.dueDate.toISOString()}`,
    });
  }
}

export async function scheduleApprovalStepJobs(
  db: PrismaClient | Prisma.TransactionClient,
  params: {
    companyId: string;
    approvalRequestId: string;
    requestCode: string;
    branchId: string | null;
    departmentId: string | null;
    stepInstanceId: string;
    stepNumber: number;
    dueAt: Date | null;
    escalationAt: Date | null;
    escalationTargetType: EscalationRecipientType | null;
    maxEscalationAttempts: number;
    submittedAt: Date;
  },
) {
  const baseTime = params.dueAt ?? params.submittedAt;

  const reminderRules = await db.reminderRule.findMany({
    where: {
      companyId: params.companyId,
      isActive: true,
      targetType: { in: [ReminderTargetType.APPROVAL_PENDING, ReminderTargetType.APPROVAL_DELAYED] },
      OR: [...(params.branchId ? [{ branchId: params.branchId }] : []), { branchId: null }],
    },
  });

  for (const rule of reminderRules) {
    if (rule.departmentId && rule.departmentId !== params.departmentId) continue;
    const anchor =
      rule.targetType === ReminderTargetType.APPROVAL_DELAYED && params.dueAt
        ? params.dueAt
        : params.submittedAt;
    const runAt = addMinutes(anchor, Math.max(1, Math.abs(rule.triggerOffsetMinutes)));
    await enqueueScheduledJobIdempotent(db, {
      companyId: params.companyId,
      jobType: 'APPROVAL_REMINDER',
      referenceModule: 'APPROVAL_STEP',
      referenceId: params.stepInstanceId,
      ruleId: rule.id,
      payload: {
        approvalRequestId: params.approvalRequestId,
        requestCode: params.requestCode,
        stepInstanceId: params.stepInstanceId,
        stepNumber: params.stepNumber,
        ruleId: rule.id,
        occurrence: 1,
        maxOccurrences: rule.maxReminders,
        intervalMinutes: rule.reminderIntervalMinutes,
        channel: rule.channel,
      },
      runAt,
      idempotencyKey: `APPROVAL_REMINDER:${params.stepInstanceId}:${rule.id}:1`,
    });
  }

  // Step-level configured escalation
  if (params.escalationAt && params.escalationTargetType) {
    await enqueueScheduledJobIdempotent(db, {
      companyId: params.companyId,
      jobType: 'APPROVAL_ESCALATION',
      referenceModule: 'APPROVAL_STEP',
      referenceId: params.stepInstanceId,
      payload: {
        approvalRequestId: params.approvalRequestId,
        requestCode: params.requestCode,
        stepInstanceId: params.stepInstanceId,
        stepNumber: params.stepNumber,
        occurrence: 1,
        maxOccurrences: params.maxEscalationAttempts,
        intervalMinutes: 1440,
        channel: NotificationChannel.EMAIL_AND_SMS,
        recipientType: params.escalationTargetType,
      },
      runAt: params.escalationAt,
      idempotencyKey: `APPROVAL_STEP_ESC:${params.stepInstanceId}:1`,
    });
  }

  // Company/Branch EscalationRule matches
  const escalationRules = await db.escalationRule.findMany({
    where: {
      companyId: params.companyId,
      isActive: true,
      targetType: EscalationTargetType.APPROVAL_DELAYED,
      OR: [...(params.branchId ? [{ branchId: params.branchId }] : []), { branchId: null }],
    },
  });

  for (const rule of escalationRules) {
    if (rule.departmentId && rule.departmentId !== params.departmentId) continue;
    const runAt = addMinutes(baseTime, rule.delayMinutes);
    await enqueueScheduledJobIdempotent(db, {
      companyId: params.companyId,
      jobType: 'APPROVAL_ESCALATION',
      referenceModule: 'APPROVAL_STEP',
      referenceId: params.stepInstanceId,
      ruleId: rule.id,
      payload: {
        approvalRequestId: params.approvalRequestId,
        requestCode: params.requestCode,
        stepInstanceId: params.stepInstanceId,
        stepNumber: params.stepNumber,
        ruleId: rule.id,
        occurrence: 1,
        maxOccurrences: rule.maxEscalationAttempts,
        intervalMinutes: rule.repeatIntervalMinutes,
        channel: rule.channel,
        recipientType: rule.escalationRecipientType,
        recipientEmployeeId: rule.recipientEmployeeId,
      },
      runAt,
      idempotencyKey: `APPROVAL_RULE_ESC:${params.stepInstanceId}:${rule.id}:1`,
    });
  }
}

export async function processDueScheduledJobs(
  prisma: PrismaClient,
  deps: SchedulerDependencies,
  options?: { asOf?: Date; workerId?: string; limit?: number },
): Promise<{
  claimed: number;
  completed: number;
  retried: number;
  failed: number;
}> {
  const now = options?.asOf ?? new Date();
  const workerId = options?.workerId ?? `worker-${process.pid}`;
  const batchSize = options?.limit ?? 25;

  const dueJobs = await prisma.scheduledJob.findMany({
    where: {
      OR: [
        { status: ScheduledJobStatus.PENDING, runAt: { lte: now } },
        { status: ScheduledJobStatus.FAILED, nextRetryAt: { lte: now } },
      ],
    },
    orderBy: { runAt: 'asc' },
    take: batchSize,
  });

  let claimed = 0;
  let completed = 0;
  let retried = 0;
  let failed = 0;

  for (const candidate of dueJobs) {
    // Optimistic claim so duplicate workers cannot process the same job
    const claim = await prisma.scheduledJob.updateMany({
      where: {
        id: candidate.id,
        status: candidate.status,
      },
      data: {
        status: ScheduledJobStatus.PROCESSING,
        lockedBy: workerId,
        lockedAt: new Date(),
        lastAttemptAt: new Date(),
        attempts: { increment: 1 },
      },
    });
    if (claim.count === 0) continue;

    claimed += 1;
    const currentAttempt = candidate.attempts + 1;

    try {
      const payload = (candidate.payload ?? {}) as Record<string, unknown>;
      await executeScheduledJob(prisma, deps, candidate, payload, now);

      await prisma.scheduledJob.update({
        where: { id: candidate.id },
        data: {
          status: ScheduledJobStatus.COMPLETED,
          completedAt: new Date(),
          lastError: null,
          nextRetryAt: null,
          lockedBy: null,
        },
      });
      completed += 1;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Scheduled job execution failed';
      if (currentAttempt < candidate.maxAttempts) {
        const retryDelayMinutes = currentAttempt * 5;
        await prisma.scheduledJob.update({
          where: { id: candidate.id },
          data: {
            status: ScheduledJobStatus.FAILED,
            lastError: errorMessage,
            nextRetryAt: addMinutes(now, retryDelayMinutes),
            lockedBy: null,
          },
        });
        retried += 1;
      } else {
        await prisma.scheduledJob.update({
          where: { id: candidate.id },
          data: {
            status: ScheduledJobStatus.FAILED,
            lastError: errorMessage,
            nextRetryAt: null,
            lockedBy: null,
          },
        });
        failed += 1;
      }
    }
  }

  return { claimed, completed, retried, failed };
}

async function executeScheduledJob(
  prisma: PrismaClient,
  deps: SchedulerDependencies,
  job: {
    id: string;
    companyId: string;
    jobType: string;
    referenceModule: string;
    referenceId: string;
    ruleId: string | null;
    runAt: Date;
  },
  payload: Record<string, unknown>,
  now: Date,
) {
  const channel = (payload.channel as NotificationChannel | undefined) ?? NotificationChannel.EMAIL_AND_SMS;
  const occurrence = Number(payload.occurrence ?? 1);
  const maxOccurrences = Number(payload.maxOccurrences ?? 1);
  const intervalMinutes = Number(payload.intervalMinutes ?? 1440);

  if (job.referenceModule === 'TASK') {
    const task = await prisma.task.findFirst({
      where: { id: job.referenceId, companyId: job.companyId },
      include: {
        assignments: {
          where: { isActive: true },
          include: {
            employee: {
              include: {
                user: { select: { id: true, name: true, email: true, mobileNumber: true } },
              },
            },
          },
        },
      },
    });
    if (!task || task.status === TaskStatus.COMPLETED || task.status === TaskStatus.CANCELLED) {
      return;
    }

    const assignees: NotificationTarget[] = task.assignments.map((a) => ({
      userId: a.employee.user.id,
      employeeId: a.employee.id,
      name: a.employee.user.name,
      email: a.employee.user.email,
      mobileNumber: a.employee.user.mobileNumber,
    }));

    if (job.jobType === 'TASK_DEADLINE_REMINDER' || job.jobType === 'TASK_OVERDUE_REMINDER') {
      const isOverdue = task.dueDate.getTime() < now.getTime();
      const dispatch = await dispatchNotification(prisma, deps, {
        companyId: job.companyId,
        targets: assignees,
        channel,
        eventType: isOverdue ? 'TASK_OVERDUE' : 'TASK_DEADLINE_REMINDER',
        referenceModule: 'TASK',
        referenceId: task.id,
        subject: `${isOverdue ? 'Overdue' : 'Upcoming'} Task Reminder: ${task.taskCode} - ${task.title}`,
        bodyText: `Task ${task.taskCode} ("${task.title}") due on ${formatIstTimestamp(task.dueDate)} IST is currently ${task.status}. Please take action.`,
      });
      if (dispatch.sentCount === 0 && dispatch.failedCount > 0) {
        throw new Error('All notification delivery attempts failed for task reminder');
      }

      if (occurrence < maxOccurrences) {
        await enqueueScheduledJobIdempotent(prisma, {
          companyId: job.companyId,
          jobType: job.jobType,
          referenceModule: 'TASK',
          referenceId: task.id,
          ruleId: job.ruleId,
          payload: { ...payload, occurrence: occurrence + 1 },
          runAt: addMinutes(now, intervalMinutes),
          idempotencyKey: `TASK_REMINDER:${task.id}:${job.ruleId ?? 'DEFAULT'}:${occurrence + 1}:${task.dueDate.toISOString()}`,
        });
      }
      return;
    }

    if (job.jobType === 'TASK_ESCALATION') {
      if (task.dueDate.getTime() >= now.getTime()) return;
      const recipientType =
        (payload.recipientType as EscalationRecipientType | undefined) ??
        EscalationRecipientType.REPORTING_MANAGER;
      const primaryAssigneeId = task.assignments[0]?.employeeId ?? null;
      const targets = await resolveEscalationRecipients(prisma, {
        companyId: job.companyId,
        recipientType,
        explicitEmployeeId: (payload.recipientEmployeeId as string | undefined) ?? null,
        subjectEmployeeId: primaryAssigneeId,
        departmentId: task.departmentId,
        branchId: task.branchId,
      });

      const dispatch = await dispatchNotification(prisma, deps, {
        companyId: job.companyId,
        targets,
        channel,
        eventType: 'TASK_ESCALATED',
        referenceModule: 'TASK',
        referenceId: task.id,
        subject: `Task Escalation: ${task.taskCode} - ${task.title}`,
        bodyText: `Task ${task.taskCode} ("${task.title}") due on ${formatIstTimestamp(task.dueDate)} IST is overdue and has been escalated (Attempt ${occurrence}).`,
      });
      if (dispatch.sentCount === 0 && dispatch.failedCount > 0) {
        throw new Error('All notification delivery attempts failed for task escalation');
      }

      await prisma.taskHistory.create({
        data: {
          companyId: job.companyId,
          taskId: task.id,
          action: 'ESCALATED',
          newValue: {
            recipientType,
            attempt: occurrence,
            escalatedToCount: targets.length,
          },
          remarks: `Task escalated automatically (attempt ${occurrence})`,
          actorUserId: task.createdByUserId,
        },
      });

      if (occurrence < maxOccurrences) {
        await enqueueScheduledJobIdempotent(prisma, {
          companyId: job.companyId,
          jobType: job.jobType,
          referenceModule: 'TASK',
          referenceId: task.id,
          ruleId: job.ruleId,
          payload: { ...payload, occurrence: occurrence + 1 },
          runAt: addMinutes(now, intervalMinutes),
          idempotencyKey: `TASK_ESCALATION:${task.id}:${job.ruleId ?? 'DEFAULT'}:${occurrence + 1}:${task.dueDate.toISOString()}`,
        });
      }
      return;
    }
  }

  if (job.referenceModule === 'APPROVAL_STEP') {
    const step = await prisma.approvalStepInstance.findFirst({
      where: { id: job.referenceId, companyId: job.companyId },
      include: {
        approvalRequest: true,
        workflowStep: true,
      },
    });
    if (
      !step ||
      step.status !== ApprovalStepStatus.PENDING ||
      (step.approvalRequest.status !== ApprovalRequestStatus.PENDING &&
        step.approvalRequest.status !== ApprovalRequestStatus.IN_PROGRESS)
    ) {
      return;
    }

    if (job.jobType === 'APPROVAL_REMINDER') {
      const resolved = await resolveStepApproverTargets(prisma, step.workflowStep, {
        companyId: job.companyId,
        branchId: step.approvalRequest.branchId,
        departmentId: step.approvalRequest.departmentId,
        requestedByEmployeeId: step.approvalRequest.requestedByEmployeeId,
      });
      const dispatch = await dispatchNotification(prisma, deps, {
        companyId: job.companyId,
        targets: resolved.targets,
        channel,
        eventType: 'APPROVAL_PENDING_REMINDER',
        referenceModule: 'APPROVAL_REQUEST',
        referenceId: step.approvalRequestId,
        subject: `Pending Approval Reminder: ${step.approvalRequest.requestCode} (Step ${step.stepNumber})`,
        bodyText: `Approval request ${step.approvalRequest.requestCode} (${step.approvalRequest.requestType}) is awaiting your decision at step "${step.stepName}".`,
      });
      if (dispatch.sentCount === 0 && dispatch.failedCount > 0) {
        throw new Error('All notification delivery attempts failed for approval reminder');
      }

      if (occurrence < maxOccurrences) {
        await enqueueScheduledJobIdempotent(prisma, {
          companyId: job.companyId,
          jobType: job.jobType,
          referenceModule: 'APPROVAL_STEP',
          referenceId: step.id,
          ruleId: job.ruleId,
          payload: { ...payload, occurrence: occurrence + 1 },
          runAt: addMinutes(now, intervalMinutes),
          idempotencyKey: `APPROVAL_REMINDER:${step.id}:${job.ruleId ?? 'DEFAULT'}:${occurrence + 1}`,
        });
      }
      return;
    }

    if (job.jobType === 'APPROVAL_ESCALATION') {
      if (step.escalationCount >= maxOccurrences) return;
      const recipientType =
        (payload.recipientType as EscalationRecipientType | undefined) ??
        step.escalationTargetType ??
        EscalationRecipientType.AUTHORIZED_ADMIN;
      const targets = await resolveEscalationRecipients(prisma, {
        companyId: job.companyId,
        recipientType,
        explicitEmployeeId: (payload.recipientEmployeeId as string | undefined) ?? null,
        subjectEmployeeId: step.approvalRequest.requestedByEmployeeId,
        departmentId: step.approvalRequest.departmentId,
        branchId: step.approvalRequest.branchId,
      });

      const dispatch = await dispatchNotification(prisma, deps, {
        companyId: job.companyId,
        targets,
        channel,
        eventType: 'APPROVAL_ESCALATED',
        referenceModule: 'APPROVAL_REQUEST',
        referenceId: step.approvalRequestId,
        subject: `Approval Escalation: ${step.approvalRequest.requestCode} - ${step.stepName}`,
        bodyText: `Approval request ${step.approvalRequest.requestCode} at step "${step.stepName}" has exceeded its SLA and has been escalated (Attempt ${occurrence}).`,
      });
      if (dispatch.sentCount === 0 && dispatch.failedCount > 0) {
        throw new Error('All notification delivery attempts failed for approval escalation');
      }

      await prisma.$transaction([
        prisma.approvalStepInstance.update({
          where: { id: step.id },
          data: {
            escalationCount: { increment: 1 },
            lastEscalatedAt: now,
          },
        }),
        prisma.approvalAction.create({
          data: {
            companyId: job.companyId,
            approvalRequestId: step.approvalRequestId,
            stepInstanceId: step.id,
            stepNumber: step.stepNumber,
            actionType: ApprovalActionType.ESCALATE,
            actorUserId: step.approvalRequest.requestedByUserId,
            actorEmployeeId: step.approvalRequest.requestedByEmployeeId,
            remarks: `Step "${step.stepName}" escalated to ${recipientType} (attempt ${occurrence})`,
            metadata: {
              recipientType,
              attempt: occurrence,
              notifiedUsers: targets
                .map((t) => t.userId)
                .filter((id): id is string => Boolean(id)),
            },
          },
        }),
      ]);

      if (occurrence < maxOccurrences) {
        await enqueueScheduledJobIdempotent(prisma, {
          companyId: job.companyId,
          jobType: job.jobType,
          referenceModule: 'APPROVAL_STEP',
          referenceId: step.id,
          ruleId: job.ruleId,
          payload: { ...payload, occurrence: occurrence + 1 },
          runAt: addMinutes(now, intervalMinutes),
          idempotencyKey: `${job.ruleId ? `APPROVAL_RULE_ESC:${step.id}:${job.ruleId}` : `APPROVAL_STEP_ESC:${step.id}`}:${occurrence + 1}`,
        });
      }
    }
  }
}

export async function listScheduledJobs(
  prisma: PrismaClient,
  actor: AuthContext,
  query?: { referenceModule?: string; referenceId?: string; status?: ScheduledJobStatus },
) {
  assertSchedulerConfigAuthority(actor);
  return prisma.scheduledJob.findMany({
    where: {
      companyId: actor.companyId,
      ...(query?.referenceModule ? { referenceModule: query.referenceModule } : {}),
      ...(query?.referenceId ? { referenceId: query.referenceId } : {}),
      ...(query?.status ? { status: query.status } : {}),
    },
    orderBy: [{ runAt: 'asc' }],
    take: 100,
  });
}

export function startScheduledJobWorker(
  prisma: PrismaClient,
  deps: SchedulerDependencies,
  intervalMs = 30_000,
): () => void {
  const timer = setInterval(() => {
    void processDueScheduledJobs(prisma, deps).catch((err) => {
      console.error('[scheduler-worker] Job cycle error:', err);
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
