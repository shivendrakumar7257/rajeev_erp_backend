import {
  ApprovalActionType,
  ApprovalRequestStatus,
  ApprovalStepStatus,
  NotificationChannel,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { DbClient, recordAuditLog, RequestContext } from '../../services/audit.service';
import { EmailSender } from '../../services/email.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import {
  getUserEffectiveAccess,
  hasFullCompanyAuthority,
} from '../../services/permission.service';
import { SmsSender } from '../../services/sms.service';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../utils/errors';
import { resolveStepApproverTargets } from './approver-resolver';
import { dispatchNotification, NotificationTarget } from './notification-dispatcher.service';
import {
  addMinutes,
  cancelPendingJobsForReference,
  scheduleApprovalStepJobs,
} from './scheduler.service';
import { findMatchingActiveWorkflow } from './workflow.service';
import { SubmitApprovalRequestInput } from './workflow.validation';

export interface ApprovalDependencies {
  emailSender?: EmailSender;
  smsSender?: SmsSender;
}

export interface ValidatedApprovalSource {
  branchId?: string | null;
  departmentId?: string | null;
  subjectEmployeeId?: string | null;
  description?: string;
}

export interface ApprovalSourceHandler {
  validateAndNormalize: (
    tx: Prisma.TransactionClient,
    params: {
      companyId: string;
      actor: AuthContext;
      sourceRecordId: string;
      requestPayload?: Record<string, unknown> | null;
    },
  ) => Promise<ValidatedApprovalSource>;
  onApproved: (
    tx: Prisma.TransactionClient,
    params: {
      companyId: string;
      actorUserId: string;
      approvalRequestId: string;
      requestCode: string;
      sourceRecordId: string;
      requestPayload?: Record<string, unknown> | null;
      context?: RequestContext;
    },
  ) => Promise<void>;
  onRejected?: (
    tx: Prisma.TransactionClient,
    params: {
      companyId: string;
      actorUserId: string;
      approvalRequestId: string;
      requestCode: string;
      sourceRecordId: string;
      remarks: string;
      context?: RequestContext;
    },
  ) => Promise<void>;
  onCancelled?: (
    tx: Prisma.TransactionClient,
    params: {
      companyId: string;
      actorUserId: string;
      approvalRequestId: string;
      requestCode: string;
      sourceRecordId: string;
      remarks?: string;
      context?: RequestContext;
    },
  ) => Promise<void>;
}

const sourceHandlers = new Map<string, ApprovalSourceHandler>();

export function registerApprovalSourceHandler(
  sourceModule: string,
  requestType: string,
  handler: ApprovalSourceHandler,
): void {
  const key = `${sourceModule.toUpperCase()}:${requestType.toUpperCase()}`;
  sourceHandlers.set(key, handler);
}

function getSourceHandlerOrThrow(sourceModule: string, requestType: string): ApprovalSourceHandler {
  const key = `${sourceModule.toUpperCase()}:${requestType.toUpperCase()}`;
  const handler = sourceHandlers.get(key);
  if (!handler) {
    throw new ValidationError(
      `Unsupported approval source ${sourceModule}:${requestType}`,
      'UNSUPPORTED_APPROVAL_SOURCE',
    );
  }
  return handler;
}

async function allocateNextApprovalCode(
  tx: Prisma.TransactionClient,
  companyId: string,
): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ last_value: number | bigint }>>`
    INSERT INTO "approval_sequences" ("company_id", "last_value", "updated_at")
    VALUES (${companyId}::uuid, 1, NOW())
    ON CONFLICT ("company_id")
    DO UPDATE SET
      "last_value" = "approval_sequences"."last_value" + 1,
      "updated_at" = NOW()
    RETURNING "last_value"
  `;
  const val = Number(rows[0]?.last_value ?? 1);
  return `APR-${String(val).padStart(4, '0')}`;
}

async function getActorEmployeeId(
  db: PrismaClient | DbClient,
  companyId: string,
  userId: string,
): Promise<string | null> {
  const emp = await db.employee.findFirst({
    where: { companyId, userId },
    select: { id: true },
  });
  return emp?.id ?? null;
}

export async function createAndSubmitApprovalRequestTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actor: AuthContext;
    input: SubmitApprovalRequestInput;
    skipSourceValidation?: boolean;
    context?: RequestContext;
  },
) {
  const { companyId, actor, input } = params;
  const handler = getSourceHandlerOrThrow(input.sourceModule, input.requestType);

  let sourceInfo: ValidatedApprovalSource = {};
  if (!params.skipSourceValidation) {
    sourceInfo = await handler.validateAndNormalize(tx, {
      companyId,
      actor,
      sourceRecordId: input.sourceRecordId,
      requestPayload: input.requestPayload ?? null,
    });
  }

  const resolvedBranchId = input.branchId ?? sourceInfo.branchId ?? null;
  const resolvedDepartmentId = input.departmentId ?? sourceInfo.departmentId ?? null;

  const activeDuplicate = await tx.approvalRequest.findFirst({
    where: {
      companyId,
      sourceModule: input.sourceModule,
      requestType: input.requestType,
      sourceRecordId: input.sourceRecordId,
      status: {
        in: [
          ApprovalRequestStatus.DRAFT,
          ApprovalRequestStatus.PENDING,
          ApprovalRequestStatus.IN_PROGRESS,
          ApprovalRequestStatus.RETURNED_FOR_CORRECTION,
        ],
      },
    },
    select: { id: true, requestCode: true },
  });
  if (activeDuplicate) {
    throw new ConflictError(
      `An active approval request (${activeDuplicate.requestCode}) already exists for this record`,
      'DUPLICATE_APPROVAL_REQUEST',
    );
  }

  const workflow = input.workflowId
    ? await tx.workflow.findFirst({
        where: { id: input.workflowId, companyId, isActive: true },
        include: {
          versions: {
            where: { isActive: true },
            orderBy: { versionNumber: 'desc' },
            take: 1,
            include: { steps: { orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }] } },
          },
        },
      })
    : await findMatchingActiveWorkflow(tx, {
        companyId,
        applicableModule: input.sourceModule,
        requestType: input.requestType,
        branchId: resolvedBranchId,
        departmentId: resolvedDepartmentId,
      });

  if (!workflow || workflow.versions.length === 0 || workflow.versions[0].steps.length === 0) {
    throw new NotFoundError(
      `No active configured workflow found for ${input.sourceModule}:${input.requestType}`,
      'WORKFLOW_NOT_FOUND',
    );
  }

  const activeVersion = workflow.versions[0];
  const requesterEmployeeId = await getActorEmployeeId(tx, companyId, actor.userId);
  const now = new Date();
  const requestCode = await allocateNextApprovalCode(tx, companyId);

  const initialStatus = input.asDraft ? ApprovalRequestStatus.DRAFT : ApprovalRequestStatus.PENDING;
  const effectivePayload =
    sourceInfo.subjectEmployeeId || input.requestPayload
      ? {
          ...(input.requestPayload ?? {}),
          ...(sourceInfo.subjectEmployeeId
            ? { __subjectEmployeeId: sourceInfo.subjectEmployeeId }
            : {}),
        }
      : undefined;

  const approvalRequest = await tx.approvalRequest.create({
    data: {
      companyId,
      requestCode,
      workflowId: workflow.id,
      workflowVersionId: activeVersion.id,
      workflowVersion: activeVersion.versionNumber,
      sourceModule: input.sourceModule,
      sourceFeature: input.sourceFeature ?? null,
      requestType: input.requestType,
      sourceRecordId: input.sourceRecordId,
      requestedByUserId: actor.userId,
      requestedByEmployeeId: requesterEmployeeId,
      branchId: resolvedBranchId,
      departmentId: resolvedDepartmentId,
      currentStepNumber: input.asDraft ? null : 1,
      description: input.description ?? sourceInfo.description ?? null,
      ...(effectivePayload ? { requestPayload: effectivePayload as Prisma.InputJsonValue } : {}),
      status: initialStatus,
      submittedAt: input.asDraft ? null : now,
    },
  });

  const createdSteps = [];
  for (const s of activeVersion.steps) {
    const isFirstStep = !input.asDraft && s.stepNumber === 1;
    const dueAt =
      isFirstStep && s.approvalDeadlineHours
        ? addMinutes(now, s.approvalDeadlineHours * 60)
        : null;
    const escalationAt =
      isFirstStep && s.escalationDelayHours
        ? addMinutes(now, s.escalationDelayHours * 60)
        : null;

    const stepInstance = await tx.approvalStepInstance.create({
      data: {
        companyId,
        approvalRequestId: approvalRequest.id,
        workflowStepId: s.id,
        stepNumber: s.stepNumber,
        stepName: s.stepName,
        executionMode: s.executionMode,
        approverType: s.approverType,
        assignedRoleId: s.assignedRoleId,
        assignedEmployeeId: s.assignedEmployeeId,
        branchScope: s.branchScope,
        specificBranchId: s.specificBranchId,
        isMandatory: s.isMandatory,
        dueAt,
        escalationAt,
        escalationTargetType: s.escalationTargetType,
        maxEscalationAttempts: s.maxEscalationAttempts,
        status: isFirstStep ? ApprovalStepStatus.PENDING : ApprovalStepStatus.WAITING,
      },
    });
    createdSteps.push({ stepInstance, template: s });
  }

  if (!input.asDraft) {
    await tx.approvalAction.create({
      data: {
        companyId,
        approvalRequestId: approvalRequest.id,
        stepNumber: 1,
        actionType: ApprovalActionType.SUBMIT,
        actorUserId: actor.userId,
        actorEmployeeId: requesterEmployeeId,
        remarks: input.description ?? 'Submitted for approval',
      },
    });

    for (const item of createdSteps) {
      if (item.stepInstance.stepNumber === 1) {
        await scheduleApprovalStepJobs(tx, {
          companyId,
          approvalRequestId: approvalRequest.id,
          requestCode: approvalRequest.requestCode,
          branchId: resolvedBranchId,
          departmentId: resolvedDepartmentId,
          stepInstanceId: item.stepInstance.id,
          stepNumber: 1,
          dueAt: item.stepInstance.dueAt,
          escalationAt: item.stepInstance.escalationAt,
          escalationTargetType: item.stepInstance.escalationTargetType,
          maxEscalationAttempts: item.stepInstance.maxEscalationAttempts,
          submittedAt: now,
        });
      }
    }
  }

  await recordAuditLog(tx, {
    actorId: actor.userId,
    action: input.asDraft ? 'APPROVAL_DRAFT_CREATED' : 'APPROVAL_REQUEST_SUBMITTED',
    entityType: SYSTEM_MODULE_CODES.APPROVAL_MANAGEMENT,
    entityId: approvalRequest.id,
    metadata: {
      requestCode: approvalRequest.requestCode,
      workflowId: workflow.id,
      workflowVersion: activeVersion.versionNumber,
      sourceModule: approvalRequest.sourceModule,
      requestType: approvalRequest.requestType,
      sourceRecordId: approvalRequest.sourceRecordId,
      branchId: approvalRequest.branchId,
      departmentId: approvalRequest.departmentId,
    },
    context: params.context,
  });

  const hydrated = await tx.approvalRequest.findUnique({
    where: { id: approvalRequest.id },
    include: {
      workflow: { select: { id: true, workflowCode: true, name: true } },
      branch: { select: { id: true, branchCode: true, name: true } },
      department: { select: { id: true, name: true, code: true } },
      stepInstances: { orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }] },
      actions: { orderBy: { createdAt: 'asc' } },
    },
  });

  return {
    approvalRequest: hydrated!,
    firstStepTemplates: createdSteps
      .filter((c) => c.stepInstance.stepNumber === 1)
      .map((c) => c.template),
  };
}

export async function notifyActiveStepApprovers(
  prisma: PrismaClient,
  deps: ApprovalDependencies,
  params: {
    companyId: string;
    approvalRequest: {
      id: string;
      requestCode: string;
      requestType: string;
      sourceModule: string;
      branchId: string | null;
      departmentId: string | null;
      requestedByEmployeeId: string | null;
    };
    stepNumber: number;
    stepTemplates: Array<{
      stepName: string;
      approverType: any;
      assignedRoleId?: string | null;
      assignedEmployeeId?: string | null;
      assignedDepartmentId?: string | null;
      branchScope?: any;
      specificBranchId?: string | null;
    }>;
  },
) {
  const targets: NotificationTarget[] = [];
  for (const tpl of params.stepTemplates) {
    const res = await resolveStepApproverTargets(prisma, tpl, {
      companyId: params.companyId,
      branchId: params.approvalRequest.branchId,
      departmentId: params.approvalRequest.departmentId,
      requestedByEmployeeId: params.approvalRequest.requestedByEmployeeId,
    });
    targets.push(...res.targets);
  }

  if (targets.length > 0) {
    await dispatchNotification(prisma, deps, {
      companyId: params.companyId,
      targets,
      channel: NotificationChannel.EMAIL_AND_SMS,
      eventType: 'APPROVAL_REQUESTED',
      referenceModule: 'APPROVAL_REQUEST',
      referenceId: params.approvalRequest.id,
      subject: `Approval Required: ${params.approvalRequest.requestCode} (${params.approvalRequest.requestType})`,
      bodyText: `Request ${params.approvalRequest.requestCode} (${params.approvalRequest.sourceModule}:${params.approvalRequest.requestType}) awaits your approval at Step ${params.stepNumber}.`,
    });
  }
}

export async function submitApprovalRequest(
  prisma: PrismaClient,
  deps: ApprovalDependencies,
  actor: AuthContext,
  input: SubmitApprovalRequestInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const result = await prisma.$transaction((tx) =>
    createAndSubmitApprovalRequestTx(tx, {
      companyId: actor.companyId,
      actor,
      input,
      context,
    }),
  );

  if (!input.asDraft) {
    await notifyActiveStepApprovers(prisma, deps, {
      companyId: actor.companyId,
      approvalRequest: result.approvalRequest,
      stepNumber: 1,
      stepTemplates: result.firstStepTemplates,
    });
  }

  return result.approvalRequest;
}

async function resolveStepEligibilityAndAssert(
  tx: Prisma.TransactionClient,
  actor: AuthContext,
  approvalRequest: {
    id: string;
    companyId: string;
    requestedByUserId: string;
    requestedByEmployeeId: string | null;
    requestPayload?: unknown;
    branchId: string | null;
    departmentId: string | null;
    currentStepNumber: number | null;
  },
  stepInstanceId?: string,
) {
  if (approvalRequest.requestedByUserId === actor.userId) {
    throw new ForbiddenError(
      'You cannot approve, reject, or return your own approval request',
      'SELF_APPROVAL_FORBIDDEN',
    );
  }

  const pendingSteps = await tx.approvalStepInstance.findMany({
    where: {
      approvalRequestId: approvalRequest.id,
      stepNumber: approvalRequest.currentStepNumber ?? -1,
      status: ApprovalStepStatus.PENDING,
    },
    include: { workflowStep: true },
    orderBy: { createdAt: 'asc' },
  });

  if (pendingSteps.length === 0) {
    throw new ValidationError(
      'No active pending approval step found for this request',
      'NO_PENDING_APPROVAL_STEP',
    );
  }

  const candidates = stepInstanceId
    ? pendingSteps.filter((s) => s.id === stepInstanceId)
    : pendingSteps;

  if (stepInstanceId && candidates.length === 0) {
    throw new ValidationError(
      'Specified step instance is not active at the current approval level',
      'INVALID_APPROVAL_STEP',
    );
  }

  for (const candidate of candidates) {
    if (candidate.actedByUserId === actor.userId) {
      throw new ConflictError('You have already acted on this approval step', 'DUPLICATE_APPROVAL');
    }

    const subjectEmpId =
      ((approvalRequest.requestPayload as Record<string, unknown> | null)?.__subjectEmployeeId as
        | string
        | undefined) ?? approvalRequest.requestedByEmployeeId;
    const eligible = await resolveStepApproverTargets(tx, candidate.workflowStep, {
      companyId: approvalRequest.companyId,
      branchId: approvalRequest.branchId,
      departmentId: approvalRequest.departmentId,
      requestedByEmployeeId: subjectEmpId,
    });

    if (eligible.userIds.includes(actor.userId)) {
      return candidate;
    }
  }

  throw new ForbiddenError(
    'You are not an eligible approver for the current step of this approval request',
    'NOT_ELIGIBLE_APPROVER',
  );
}

export async function approveApprovalRequest(
  prisma: PrismaClient,
  deps: ApprovalDependencies,
  actor: AuthContext,
  approvalId: string,
  input: { stepInstanceId?: string; remarks?: string },
  context?: RequestContext,
) {
  const outcome = await prisma.$transaction(async (tx) => {
    const existing = await tx.approvalRequest.findFirst({
      where: { id: approvalId, companyId: actor.companyId },
      include: {
        requestedByUser: { select: { id: true, name: true, email: true, mobileNumber: true } },
      },
    });
    if (!existing) {
      throw new NotFoundError('Approval request not found', 'APPROVAL_NOT_FOUND');
    }
    if (
      existing.status !== ApprovalRequestStatus.PENDING &&
      existing.status !== ApprovalRequestStatus.IN_PROGRESS
    ) {
      throw new ValidationError(
        `Cannot approve request in status ${existing.status}`,
        'INVALID_APPROVAL_STATUS',
      );
    }

    const step = await resolveStepEligibilityAndAssert(tx, actor, existing, input.stepInstanceId);
    const actorEmpId = await getActorEmployeeId(tx, actor.companyId, actor.userId);
    const now = new Date();

    const stepUpdate = await tx.approvalStepInstance.updateMany({
      where: { id: step.id, status: ApprovalStepStatus.PENDING },
      data: {
        status: ApprovalStepStatus.APPROVED,
        actedByUserId: actor.userId,
        actedAt: now,
        remarks: input.remarks ?? null,
      },
    });
    if (stepUpdate.count === 0) {
      throw new ConflictError('This approval step has already been processed', 'DUPLICATE_APPROVAL');
    }

    await cancelPendingJobsForReference(tx, actor.companyId, 'APPROVAL_STEP', step.id);

    await tx.approvalAction.create({
      data: {
        companyId: actor.companyId,
        approvalRequestId: existing.id,
        stepInstanceId: step.id,
        stepNumber: step.stepNumber,
        actionType: ApprovalActionType.APPROVE,
        actorUserId: actor.userId,
        actorEmployeeId: actorEmpId,
        remarks: input.remarks ?? null,
      },
    });

    // Check if any mandatory steps remain pending at currentStepNumber
    const remainingAtCurrentLevel = await tx.approvalStepInstance.count({
      where: {
        approvalRequestId: existing.id,
        stepNumber: existing.currentStepNumber ?? step.stepNumber,
        status: ApprovalStepStatus.PENDING,
        isMandatory: true,
      },
    });

    if (remainingAtCurrentLevel > 0) {
      await tx.approvalRequest.update({
        where: { id: existing.id },
        data: { status: ApprovalRequestStatus.IN_PROGRESS },
      });
      const updated = await getHydratedApprovalTx(tx, existing.id);
      return {
        updated,
        finalDecision: null as null | 'APPROVED',
        advancedToStep: null as number | null,
        nextStepTemplates: [] as Array<typeof step.workflowStep>,
        requester: existing.requestedByUser,
      };
    }

    // Cancel any optional remaining steps at currentStepNumber
    await tx.approvalStepInstance.updateMany({
      where: {
        approvalRequestId: existing.id,
        stepNumber: existing.currentStepNumber ?? step.stepNumber,
        status: ApprovalStepStatus.PENDING,
        isMandatory: false,
      },
      data: { status: ApprovalStepStatus.SKIPPED },
    });

    // Check next step number
    const nextWaitingSteps = await tx.approvalStepInstance.findMany({
      where: {
        approvalRequestId: existing.id,
        stepNumber: { gt: existing.currentStepNumber ?? step.stepNumber },
        status: ApprovalStepStatus.WAITING,
      },
      include: { workflowStep: true },
      orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }],
    });

    if (nextWaitingSteps.length > 0) {
      const nextStepNum = nextWaitingSteps[0].stepNumber;
      const stepsToActivate = nextWaitingSteps.filter((s) => s.stepNumber === nextStepNum);

      for (const nextStep of stepsToActivate) {
        const dueAt = nextStep.workflowStep.approvalDeadlineHours
          ? addMinutes(now, nextStep.workflowStep.approvalDeadlineHours * 60)
          : null;
        const escalationAt = nextStep.workflowStep.escalationDelayHours
          ? addMinutes(now, nextStep.workflowStep.escalationDelayHours * 60)
          : null;
        await tx.approvalStepInstance.update({
          where: { id: nextStep.id },
          data: {
            status: ApprovalStepStatus.PENDING,
            dueAt,
            escalationAt,
          },
        });
        await scheduleApprovalStepJobs(tx, {
          companyId: actor.companyId,
          approvalRequestId: existing.id,
          requestCode: existing.requestCode,
          branchId: existing.branchId,
          departmentId: existing.departmentId,
          stepInstanceId: nextStep.id,
          stepNumber: nextStepNum,
          dueAt,
          escalationAt,
          escalationTargetType: nextStep.escalationTargetType,
          maxEscalationAttempts: nextStep.maxEscalationAttempts,
          submittedAt: now,
        });
      }

      await tx.approvalRequest.update({
        where: { id: existing.id },
        data: {
          status: ApprovalRequestStatus.IN_PROGRESS,
          currentStepNumber: nextStepNum,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'APPROVAL_STEP_APPROVED',
        entityType: SYSTEM_MODULE_CODES.APPROVAL_MANAGEMENT,
        entityId: existing.id,
        metadata: {
          requestCode: existing.requestCode,
          approvedStep: step.stepNumber,
          advancedToStep: nextStepNum,
        },
        context,
      });

      const updated = await getHydratedApprovalTx(tx, existing.id);
      return {
        updated,
        finalDecision: null as null | 'APPROVED',
        advancedToStep: nextStepNum,
        nextStepTemplates: stepsToActivate.map((s) => s.workflowStep),
        requester: existing.requestedByUser,
      };
    }

    // Final approval reached! Execute source handler inside same transaction
    await tx.approvalRequest.update({
      where: { id: existing.id },
      data: {
        status: ApprovalRequestStatus.APPROVED,
        completedAt: now,
      },
    });

    const handler = getSourceHandlerOrThrow(existing.sourceModule, existing.requestType);
    await handler.onApproved(tx, {
      companyId: actor.companyId,
      actorUserId: actor.userId,
      approvalRequestId: existing.id,
      requestCode: existing.requestCode,
      sourceRecordId: existing.sourceRecordId,
      requestPayload: (existing.requestPayload as Record<string, unknown> | null) ?? null,
      context,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'APPROVAL_REQUEST_APPROVED',
      entityType: SYSTEM_MODULE_CODES.APPROVAL_MANAGEMENT,
      entityId: existing.id,
      metadata: {
        requestCode: existing.requestCode,
        sourceModule: existing.sourceModule,
        requestType: existing.requestType,
        sourceRecordId: existing.sourceRecordId,
      },
      context,
    });

    const updated = await getHydratedApprovalTx(tx, existing.id);
    return {
      updated,
      finalDecision: 'APPROVED' as const,
      advancedToStep: null,
      nextStepTemplates: [],
      requester: existing.requestedByUser,
    };
  });

  if (outcome.advancedToStep && outcome.nextStepTemplates.length > 0) {
    await notifyActiveStepApprovers(prisma, deps, {
      companyId: actor.companyId,
      approvalRequest: outcome.updated,
      stepNumber: outcome.advancedToStep,
      stepTemplates: outcome.nextStepTemplates,
    });
  } else if (outcome.finalDecision === 'APPROVED') {
    await dispatchNotification(prisma, deps, {
      companyId: actor.companyId,
      targets: [
        {
          userId: outcome.requester.id,
          employeeId: outcome.updated.requestedByEmployeeId,
          name: outcome.requester.name,
          email: outcome.requester.email,
          mobileNumber: outcome.requester.mobileNumber,
        },
      ],
      channel: NotificationChannel.EMAIL_AND_SMS,
      eventType: 'APPROVAL_APPROVED',
      referenceModule: 'APPROVAL_REQUEST',
      referenceId: outcome.updated.id,
      subject: `Request Approved: ${outcome.updated.requestCode}`,
      bodyText: `Your approval request ${outcome.updated.requestCode} (${outcome.updated.sourceModule}:${outcome.updated.requestType}) has received final approval.`,
    });
  }

  return outcome.updated;
}

export async function rejectApprovalRequest(
  prisma: PrismaClient,
  deps: ApprovalDependencies,
  actor: AuthContext,
  approvalId: string,
  input: { stepInstanceId?: string; remarks: string },
  context?: RequestContext,
) {
  const outcome = await prisma.$transaction(async (tx) => {
    const existing = await tx.approvalRequest.findFirst({
      where: { id: approvalId, companyId: actor.companyId },
      include: {
        requestedByUser: { select: { id: true, name: true, email: true, mobileNumber: true } },
      },
    });
    if (!existing) throw new NotFoundError('Approval request not found', 'APPROVAL_NOT_FOUND');
    if (
      existing.status !== ApprovalRequestStatus.PENDING &&
      existing.status !== ApprovalRequestStatus.IN_PROGRESS
    ) {
      throw new ValidationError(
        `Cannot reject request in status ${existing.status}`,
        'INVALID_APPROVAL_STATUS',
      );
    }

    const step = await resolveStepEligibilityAndAssert(tx, actor, existing, input.stepInstanceId);
    const actorEmpId = await getActorEmployeeId(tx, actor.companyId, actor.userId);
    const now = new Date();

    await tx.approvalStepInstance.update({
      where: { id: step.id },
      data: {
        status: ApprovalStepStatus.REJECTED,
        actedByUserId: actor.userId,
        actedAt: now,
        remarks: input.remarks,
      },
    });

    const otherSteps = await tx.approvalStepInstance.findMany({
      where: {
        approvalRequestId: existing.id,
        id: { not: step.id },
        status: { in: [ApprovalStepStatus.PENDING, ApprovalStepStatus.WAITING] },
      },
      select: { id: true },
    });

    await cancelPendingJobsForReference(tx, actor.companyId, 'APPROVAL_STEP', step.id);
    for (const s of otherSteps) {
      await cancelPendingJobsForReference(tx, actor.companyId, 'APPROVAL_STEP', s.id);
    }

    await tx.approvalStepInstance.updateMany({
      where: {
        approvalRequestId: existing.id,
        id: { not: step.id },
        status: { in: [ApprovalStepStatus.PENDING, ApprovalStepStatus.WAITING] },
      },
      data: { status: ApprovalStepStatus.CANCELLED },
    });

    await tx.approvalRequest.update({
      where: { id: existing.id },
      data: {
        status: ApprovalRequestStatus.REJECTED,
        completedAt: now,
      },
    });

    await tx.approvalAction.create({
      data: {
        companyId: actor.companyId,
        approvalRequestId: existing.id,
        stepInstanceId: step.id,
        stepNumber: step.stepNumber,
        actionType: ApprovalActionType.REJECT,
        actorUserId: actor.userId,
        actorEmployeeId: actorEmpId,
        remarks: input.remarks,
      },
    });

    const handler = getSourceHandlerOrThrow(existing.sourceModule, existing.requestType);
    if (handler.onRejected) {
      await handler.onRejected(tx, {
        companyId: actor.companyId,
        actorUserId: actor.userId,
        approvalRequestId: existing.id,
        requestCode: existing.requestCode,
        sourceRecordId: existing.sourceRecordId,
        remarks: input.remarks,
        context,
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'APPROVAL_REQUEST_REJECTED',
      entityType: SYSTEM_MODULE_CODES.APPROVAL_MANAGEMENT,
      entityId: existing.id,
      metadata: {
        requestCode: existing.requestCode,
        stepNumber: step.stepNumber,
        remarks: input.remarks,
      },
      context,
    });

    return {
      updated: await getHydratedApprovalTx(tx, existing.id),
      requester: existing.requestedByUser,
    };
  });

  await dispatchNotification(prisma, deps, {
    companyId: actor.companyId,
    targets: [
      {
        userId: outcome.requester.id,
        employeeId: outcome.updated.requestedByEmployeeId,
        name: outcome.requester.name,
        email: outcome.requester.email,
        mobileNumber: outcome.requester.mobileNumber,
      },
    ],
    channel: NotificationChannel.EMAIL_AND_SMS,
    eventType: 'APPROVAL_REJECTED',
    referenceModule: 'APPROVAL_REQUEST',
    referenceId: outcome.updated.id,
    subject: `Request Rejected: ${outcome.updated.requestCode}`,
    bodyText: `Your approval request ${outcome.updated.requestCode} was rejected. Remarks: ${input.remarks}`,
  });

  return outcome.updated;
}

export async function returnApprovalRequestForCorrection(
  prisma: PrismaClient,
  deps: ApprovalDependencies,
  actor: AuthContext,
  approvalId: string,
  input: { stepInstanceId?: string; remarks: string },
  context?: RequestContext,
) {
  const outcome = await prisma.$transaction(async (tx) => {
    const existing = await tx.approvalRequest.findFirst({
      where: { id: approvalId, companyId: actor.companyId },
      include: {
        requestedByUser: { select: { id: true, name: true, email: true, mobileNumber: true } },
      },
    });
    if (!existing) throw new NotFoundError('Approval request not found', 'APPROVAL_NOT_FOUND');
    if (
      existing.status !== ApprovalRequestStatus.PENDING &&
      existing.status !== ApprovalRequestStatus.IN_PROGRESS
    ) {
      throw new ValidationError(
        `Cannot return request in status ${existing.status}`,
        'INVALID_APPROVAL_STATUS',
      );
    }

    const step = await resolveStepEligibilityAndAssert(tx, actor, existing, input.stepInstanceId);
    const actorEmpId = await getActorEmployeeId(tx, actor.companyId, actor.userId);
    const now = new Date();

    await tx.approvalStepInstance.update({
      where: { id: step.id },
      data: {
        status: ApprovalStepStatus.RETURNED,
        actedByUserId: actor.userId,
        actedAt: now,
        remarks: input.remarks,
      },
    });

    const activeSteps = await tx.approvalStepInstance.findMany({
      where: { approvalRequestId: existing.id },
      select: { id: true },
    });
    for (const s of activeSteps) {
      await cancelPendingJobsForReference(tx, actor.companyId, 'APPROVAL_STEP', s.id);
    }

    await tx.approvalRequest.update({
      where: { id: existing.id },
      data: {
        status: ApprovalRequestStatus.RETURNED_FOR_CORRECTION,
      },
    });

    await tx.approvalAction.create({
      data: {
        companyId: actor.companyId,
        approvalRequestId: existing.id,
        stepInstanceId: step.id,
        stepNumber: step.stepNumber,
        actionType: ApprovalActionType.RETURN,
        actorUserId: actor.userId,
        actorEmployeeId: actorEmpId,
        remarks: input.remarks,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'APPROVAL_REQUEST_RETURNED',
      entityType: SYSTEM_MODULE_CODES.APPROVAL_MANAGEMENT,
      entityId: existing.id,
      metadata: {
        requestCode: existing.requestCode,
        stepNumber: step.stepNumber,
        remarks: input.remarks,
      },
      context,
    });

    return {
      updated: await getHydratedApprovalTx(tx, existing.id),
      requester: existing.requestedByUser,
    };
  });

  await dispatchNotification(prisma, deps, {
    companyId: actor.companyId,
    targets: [
      {
        userId: outcome.requester.id,
        employeeId: outcome.updated.requestedByEmployeeId,
        name: outcome.requester.name,
        email: outcome.requester.email,
        mobileNumber: outcome.requester.mobileNumber,
      },
    ],
    channel: NotificationChannel.EMAIL_AND_SMS,
    eventType: 'APPROVAL_RETURNED',
    referenceModule: 'APPROVAL_REQUEST',
    referenceId: outcome.updated.id,
    subject: `Correction Requested: ${outcome.updated.requestCode}`,
    bodyText: `Your approval request ${outcome.updated.requestCode} was returned for correction. Remarks: ${input.remarks}`,
  });

  return outcome.updated;
}

export async function resubmitApprovalRequest(
  prisma: PrismaClient,
  deps: ApprovalDependencies,
  actor: AuthContext,
  approvalId: string,
  input: {
    description?: string;
    requestPayload?: Record<string, unknown>;
    remarks?: string;
  },
  context?: RequestContext,
) {
  const outcome = await prisma.$transaction(async (tx) => {
    const existing = await tx.approvalRequest.findFirst({
      where: { id: approvalId, companyId: actor.companyId },
    });
    if (!existing) throw new NotFoundError('Approval request not found', 'APPROVAL_NOT_FOUND');

    if (existing.requestedByUserId !== actor.userId && !hasFullCompanyAuthority(actor)) {
      throw new ForbiddenError(
        'Only the requester or authorized admin can resubmit this approval request',
        'RESUBMIT_FORBIDDEN',
      );
    }

    if (
      existing.status !== ApprovalRequestStatus.RETURNED_FOR_CORRECTION &&
      existing.status !== ApprovalRequestStatus.DRAFT
    ) {
      throw new ValidationError(
        `Cannot resubmit approval request from status ${existing.status}`,
        'INVALID_APPROVAL_STATUS',
      );
    }

    const now = new Date();
    const actorEmpId = await getActorEmployeeId(tx, actor.companyId, actor.userId);
    const stepInstances = await tx.approvalStepInstance.findMany({
      where: { approvalRequestId: existing.id },
      include: { workflowStep: true },
      orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }],
    });

    for (const s of stepInstances) {
      const isFirst = s.stepNumber === 1;
      const dueAt =
        isFirst && s.workflowStep.approvalDeadlineHours
          ? addMinutes(now, s.workflowStep.approvalDeadlineHours * 60)
          : null;
      const escalationAt =
        isFirst && s.workflowStep.escalationDelayHours
          ? addMinutes(now, s.workflowStep.escalationDelayHours * 60)
          : null;

      await tx.approvalStepInstance.update({
        where: { id: s.id },
        data: {
          status: isFirst ? ApprovalStepStatus.PENDING : ApprovalStepStatus.WAITING,
          actedByUserId: null,
          actedAt: null,
          remarks: null,
          dueAt,
          escalationAt,
        },
      });

      if (isFirst) {
        await scheduleApprovalStepJobs(tx, {
          companyId: actor.companyId,
          approvalRequestId: existing.id,
          requestCode: existing.requestCode,
          branchId: existing.branchId,
          departmentId: existing.departmentId,
          stepInstanceId: s.id,
          stepNumber: 1,
          dueAt,
          escalationAt,
          escalationTargetType: s.escalationTargetType,
          maxEscalationAttempts: s.maxEscalationAttempts,
          submittedAt: now,
        });
      }
    }

    await tx.approvalRequest.update({
      where: { id: existing.id },
      data: {
        status: ApprovalRequestStatus.PENDING,
        currentStepNumber: 1,
        submittedAt: existing.submittedAt ?? now,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.requestPayload !== undefined
          ? { requestPayload: input.requestPayload as Prisma.InputJsonValue }
          : {}),
      },
    });

    await tx.approvalAction.create({
      data: {
        companyId: actor.companyId,
        approvalRequestId: existing.id,
        stepNumber: 1,
        actionType:
          existing.status === ApprovalRequestStatus.DRAFT
            ? ApprovalActionType.SUBMIT
            : ApprovalActionType.RESUBMIT,
        actorUserId: actor.userId,
        actorEmployeeId: actorEmpId,
        remarks: input.remarks ?? 'Resubmitted for approval',
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'APPROVAL_REQUEST_RESUBMITTED',
      entityType: SYSTEM_MODULE_CODES.APPROVAL_MANAGEMENT,
      entityId: existing.id,
      metadata: { requestCode: existing.requestCode },
      context,
    });

    return {
      updated: await getHydratedApprovalTx(tx, existing.id),
      firstStepTemplates: stepInstances
        .filter((s) => s.stepNumber === 1)
        .map((s) => s.workflowStep),
    };
  });

  await notifyActiveStepApprovers(prisma, deps, {
    companyId: actor.companyId,
    approvalRequest: outcome.updated,
    stepNumber: 1,
    stepTemplates: outcome.firstStepTemplates,
  });

  return outcome.updated;
}

export async function cancelApprovalRequest(
  prisma: PrismaClient,
  actor: AuthContext,
  approvalId: string,
  remarks?: string,
  context?: RequestContext,
) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.approvalRequest.findFirst({
      where: { id: approvalId, companyId: actor.companyId },
    });
    if (!existing) throw new NotFoundError('Approval request not found', 'APPROVAL_NOT_FOUND');

    if (existing.requestedByUserId !== actor.userId && !hasFullCompanyAuthority(actor)) {
      throw new ForbiddenError(
        'Only the requester or authorized admin can cancel this approval request',
        'CANCEL_APPROVAL_FORBIDDEN',
      );
    }

    if (
      existing.status === ApprovalRequestStatus.APPROVED ||
      existing.status === ApprovalRequestStatus.REJECTED ||
      existing.status === ApprovalRequestStatus.CANCELLED
    ) {
      throw new ValidationError(
        `Cannot cancel request in status ${existing.status}`,
        'INVALID_APPROVAL_STATUS',
      );
    }

    const actorEmpId = await getActorEmployeeId(tx, actor.companyId, actor.userId);
    const now = new Date();
    const steps = await tx.approvalStepInstance.findMany({
      where: { approvalRequestId: existing.id },
      select: { id: true },
    });
    for (const s of steps) {
      await cancelPendingJobsForReference(tx, actor.companyId, 'APPROVAL_STEP', s.id);
    }

    await tx.approvalStepInstance.updateMany({
      where: {
        approvalRequestId: existing.id,
        status: { in: [ApprovalStepStatus.PENDING, ApprovalStepStatus.WAITING] },
      },
      data: { status: ApprovalStepStatus.CANCELLED },
    });

    await tx.approvalRequest.update({
      where: { id: existing.id },
      data: { status: ApprovalRequestStatus.CANCELLED, cancelledAt: now },
    });

    await tx.approvalAction.create({
      data: {
        companyId: actor.companyId,
        approvalRequestId: existing.id,
        stepNumber: existing.currentStepNumber,
        actionType: ApprovalActionType.CANCEL,
        actorUserId: actor.userId,
        actorEmployeeId: actorEmpId,
        remarks: remarks ?? 'Cancelled by requester',
      },
    });

    const handler = getSourceHandlerOrThrow(existing.sourceModule, existing.requestType);
    if (handler.onCancelled) {
      await handler.onCancelled(tx, {
        companyId: actor.companyId,
        actorUserId: actor.userId,
        approvalRequestId: existing.id,
        requestCode: existing.requestCode,
        sourceRecordId: existing.sourceRecordId,
        remarks,
        context,
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'APPROVAL_REQUEST_CANCELLED',
      entityType: SYSTEM_MODULE_CODES.APPROVAL_MANAGEMENT,
      entityId: existing.id,
      metadata: { requestCode: existing.requestCode, remarks },
      context,
    });

    return getHydratedApprovalTx(tx, existing.id);
  });
}

async function getHydratedApprovalTx(tx: Prisma.TransactionClient | PrismaClient, id: string) {
  const rec = await tx.approvalRequest.findUnique({
    where: { id },
    include: {
      workflow: { select: { id: true, workflowCode: true, name: true } },
      branch: { select: { id: true, branchCode: true, name: true } },
      department: { select: { id: true, name: true, code: true } },
      requestedByUser: { select: { id: true, name: true, email: true } },
      stepInstances: {
        orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }],
        include: {
          actedByUser: { select: { id: true, name: true, email: true } },
          assignedRole: { select: { id: true, name: true, code: true } },
          assignedEmployee: {
            select: { id: true, employeeCode: true, user: { select: { name: true, email: true } } },
          },
        },
      },
      actions: {
        orderBy: { createdAt: 'asc' },
        include: {
          actorUser: { select: { id: true, name: true, email: true } },
        },
      },
    },
  });
  return rec!;
}

export async function listApprovals(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    page: number;
    limit: number;
    status?: ApprovalRequestStatus;
    sourceModule?: string;
    requestType?: string;
    branchId?: string;
    departmentId?: string;
    sourceRecordId?: string;
    onlyMine?: boolean;
  },
) {
  const skip = (query.page - 1) * query.limit;
  const isFullAdmin = hasFullCompanyAuthority(actor);
  let scopeFilter: Prisma.ApprovalRequestWhereInput = {};

  if (query.onlyMine) {
    scopeFilter = { requestedByUserId: actor.userId };
  } else if (!isFullAdmin) {
    const [actorEmp, access] = await Promise.all([
      prisma.employee.findFirst({
        where: { companyId: actor.companyId, userId: actor.userId },
        select: {
          id: true,
          branchAssignments: { where: { status: 'ACTIVE' }, select: { branchId: true } },
        },
      }),
      getUserEffectiveAccess(prisma, actor.companyId, actor.userId),
    ]);
    const actorBranchIds = actorEmp?.branchAssignments.map((b) => b.branchId) ?? [];
    const actorDeptIds = access.departments.map((d) => d.departmentId);
    scopeFilter = {
      OR: [
        { requestedByUserId: actor.userId },
        ...(actorEmp
          ? [{ stepInstances: { some: { assignedEmployeeId: actorEmp.id } } }]
          : []),
        ...(actorBranchIds.length > 0 ? [{ branchId: { in: actorBranchIds } }] : []),
        ...(actorDeptIds.length > 0 ? [{ departmentId: { in: actorDeptIds } }] : []),
      ],
    };
  }

  const where: Prisma.ApprovalRequestWhereInput = {
    companyId: actor.companyId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.sourceModule
      ? { sourceModule: { equals: query.sourceModule, mode: 'insensitive' } }
      : {}),
    ...(query.requestType
      ? { requestType: { equals: query.requestType, mode: 'insensitive' } }
      : {}),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    ...(query.sourceRecordId ? { sourceRecordId: query.sourceRecordId } : {}),
    ...scopeFilter,
  };

  const [total, items] = await prisma.$transaction([
    prisma.approvalRequest.count({ where }),
    prisma.approvalRequest.findMany({
      where,
      include: {
        workflow: { select: { id: true, workflowCode: true, name: true } },
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
        requestedByUser: { select: { id: true, name: true, email: true } },
        stepInstances: { orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }] },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function listPendingApprovalsForActor(
  prisma: PrismaClient,
  actor: AuthContext,
  query: { page: number; limit: number },
) {
  const candidates = await prisma.approvalRequest.findMany({
    where: {
      companyId: actor.companyId,
      status: { in: [ApprovalRequestStatus.PENDING, ApprovalRequestStatus.IN_PROGRESS] },
      requestedByUserId: { not: actor.userId },
    },
    include: {
      workflow: { select: { id: true, workflowCode: true, name: true } },
      branch: { select: { id: true, branchCode: true, name: true } },
      department: { select: { id: true, name: true, code: true } },
      requestedByUser: { select: { id: true, name: true, email: true } },
      stepInstances: {
        where: { status: ApprovalStepStatus.PENDING },
        include: { workflowStep: true },
        orderBy: { createdAt: 'asc' },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  const eligibleItems: typeof candidates = [];
  for (const reqItem of candidates) {
    const currentSteps = reqItem.stepInstances.filter(
      (s) => s.stepNumber === reqItem.currentStepNumber,
    );
    let isEligible = false;
    for (const s of currentSteps) {
      const resolved = await resolveStepApproverTargets(prisma, s.workflowStep, {
        companyId: reqItem.companyId,
        branchId: reqItem.branchId,
        departmentId: reqItem.departmentId,
        requestedByEmployeeId: reqItem.requestedByEmployeeId,
      });
      if (resolved.userIds.includes(actor.userId)) {
        isEligible = true;
        break;
      }
    }
    if (isEligible) {
      eligibleItems.push(reqItem);
    }
  }

  const total = eligibleItems.length;
  const skip = (query.page - 1) * query.limit;
  return {
    items: eligibleItems.slice(skip, skip + query.limit),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getApprovalById(
  prisma: PrismaClient,
  actor: AuthContext,
  approvalId: string,
) {
  const rec = await prisma.approvalRequest.findFirst({
    where: { id: approvalId, companyId: actor.companyId },
    include: {
      workflow: { select: { id: true, workflowCode: true, name: true } },
      branch: { select: { id: true, branchCode: true, name: true } },
      department: { select: { id: true, name: true, code: true } },
      requestedByUser: { select: { id: true, name: true, email: true } },
      stepInstances: {
        orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }],
        include: {
          workflowStep: true,
          actedByUser: { select: { id: true, name: true, email: true } },
          assignedRole: { select: { id: true, name: true, code: true } },
          assignedEmployee: {
            select: { id: true, employeeCode: true, user: { select: { name: true, email: true } } },
          },
        },
      },
      actions: {
        orderBy: { createdAt: 'asc' },
        include: {
          actorUser: { select: { id: true, name: true, email: true } },
        },
      },
    },
  });
  if (!rec) {
    throw new NotFoundError('Approval request not found', 'APPROVAL_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor) && rec.requestedByUserId !== actor.userId) {
    // Allow viewing if actor is an eligible approver on any step OR has acted before OR shares branch/dept permission
    let allowed = rec.actions.some((a) => a.actorUserId === actor.userId);
    if (!allowed) {
      for (const s of rec.stepInstances) {
        const res = await resolveStepApproverTargets(prisma, s.workflowStep, {
          companyId: rec.companyId,
          branchId: rec.branchId,
          departmentId: rec.departmentId,
          requestedByEmployeeId: rec.requestedByEmployeeId,
        });
        if (res.userIds.includes(actor.userId)) {
          allowed = true;
          break;
        }
      }
    }
    if (!allowed) {
      throw new ForbiddenError('Access denied to this approval request', 'APPROVAL_ACCESS_DENIED');
    }
  }

  return rec;
}

export async function getApprovalHistory(
  prisma: PrismaClient,
  actor: AuthContext,
  approvalId: string,
) {
  const approval = await getApprovalById(prisma, actor, approvalId);
  return {
    approvalRequestId: approval.id,
    requestCode: approval.requestCode,
    status: approval.status,
    workflowVersion: approval.workflowVersion,
    history: approval.actions,
  };
}
