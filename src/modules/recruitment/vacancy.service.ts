import {
  NotificationChannel,
  Prisma,
  PrismaClient,
  VacancyStatus,
} from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../services/audit.service';
import { EmailSender } from '../../services/email.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import { hasFullCompanyAuthority } from '../../services/permission.service';
import { SmsSender } from '../../services/sms.service';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { parseCalendarDate } from '../hr/hr.utils';
import {
  approveApprovalRequest,
  submitApprovalRequest,
} from '../workflow/approval.service';
import { dispatchNotification } from '../workflow/notification-dispatcher.service';
import { findMatchingActiveWorkflow } from '../workflow/workflow.service';
import {
  allocateNextVacancyCode,
  assertRecruitmentFeaturePermission,
  canViewRecruitmentSalary,
  RECRUITMENT_FEATURES,
  resolveRecruitmentReadScope,
  serializeVacancyForActor,
} from './recruitment.shared';
import { CreateVacancyInput, UpdateVacancyInput } from './recruitment.validation';

const VALID_VACANCY_TRANSITIONS: Record<VacancyStatus, VacancyStatus[]> = {
  DRAFT: [VacancyStatus.PENDING_APPROVAL, VacancyStatus.APPROVED, VacancyStatus.CANCELLED],
  PENDING_APPROVAL: [VacancyStatus.APPROVED, VacancyStatus.REJECTED, VacancyStatus.CANCELLED],
  APPROVED: [VacancyStatus.OPEN, VacancyStatus.ON_HOLD, VacancyStatus.CANCELLED],
  OPEN: [VacancyStatus.ON_HOLD, VacancyStatus.CLOSED, VacancyStatus.FILLED, VacancyStatus.CANCELLED],
  ON_HOLD: [VacancyStatus.OPEN, VacancyStatus.CLOSED, VacancyStatus.CANCELLED],
  FILLED: [VacancyStatus.CLOSED],
  CLOSED: [],
  REJECTED: [VacancyStatus.DRAFT, VacancyStatus.CANCELLED],
  CANCELLED: [],
};

const vacancyInclude = {
  branch: { select: { id: true, branchCode: true, name: true, city: true, state: true } },
  department: { select: { id: true, name: true, code: true } },
  designationMaster: { select: { id: true, name: true, code: true } },
  hiringManager: {
    select: { id: true, employeeCode: true, user: { select: { id: true, name: true, email: true, mobileNumber: true } } },
  },
  recruitmentOwner: {
    select: { id: true, employeeCode: true, user: { select: { id: true, name: true, email: true } } },
  },
} satisfies Prisma.JobVacancyInclude;

export async function createVacancy(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateVacancyInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.VACANCY,
    'WRITE',
    { branchId: input.branchId, departmentId: input.departmentId },
  );

  return prisma.$transaction(async (tx) => {
    const [branch, dept] = await Promise.all([
      tx.branch.findFirst({ where: { id: input.branchId, companyId: actor.companyId, isActive: true } }),
      tx.department.findFirst({ where: { id: input.departmentId, companyId: actor.companyId, isActive: true } }),
    ]);
    if (!branch) throw new NotFoundError('Active branch not found', 'BRANCH_NOT_FOUND');
    if (!dept) throw new NotFoundError('Active department not found', 'DEPARTMENT_NOT_FOUND');

    let designationTitle = input.designationTitle ?? '';
    if (input.designationId) {
      const desig = await tx.designation.findFirst({
        where: { id: input.designationId, companyId: actor.companyId, isActive: true },
      });
      if (!desig) throw new NotFoundError('Active designation not found', 'DESIGNATION_NOT_FOUND');
      designationTitle = designationTitle || desig.name;
    }

    if (input.hiringManagerId) {
      const mgr = await tx.employee.findFirst({
        where: { id: input.hiringManagerId, companyId: actor.companyId },
        include: { user: { select: { isActive: true } } },
      });
      if (!mgr || !mgr.user.isActive) throw new NotFoundError('Active hiring manager not found', 'EMPLOYEE_NOT_FOUND');
    }

    if (input.recruitmentOwnerId) {
      const owner = await tx.employee.findFirst({
        where: { id: input.recruitmentOwnerId, companyId: actor.companyId },
        include: { user: { select: { isActive: true } } },
      });
      if (!owner || !owner.user.isActive) throw new NotFoundError('Active recruitment owner not found', 'EMPLOYEE_NOT_FOUND');
    }

    const vacancyCode = await allocateNextVacancyCode(tx, actor.companyId);
    const created = await tx.jobVacancy.create({
      data: {
        companyId: actor.companyId,
        vacancyCode,
        jobTitle: input.jobTitle,
        designationId: input.designationId ?? null,
        designationTitle,
        departmentId: dept.id,
        branchId: branch.id,
        openPositions: input.openPositions,
        employmentType: input.employmentType,
        minQualification: input.minQualification,
        requiredExperience: new Prisma.Decimal(input.requiredExperience),
        requiredSkills: input.requiredSkills as Prisma.InputJsonValue,
        jobDescription: input.jobDescription,
        responsibilities: input.responsibilities,
        minSalary: input.minSalary !== undefined && input.minSalary !== null ? new Prisma.Decimal(input.minSalary) : null,
        maxSalary: input.maxSalary !== undefined && input.maxSalary !== null ? new Prisma.Decimal(input.maxSalary) : null,
        applicationDeadline: input.applicationDeadline ? parseCalendarDate(input.applicationDeadline) : null,
        expectedJoiningDate: input.expectedJoiningDate ? parseCalendarDate(input.expectedJoiningDate) : null,
        hiringManagerId: input.hiringManagerId ?? null,
        recruitmentOwnerId: input.recruitmentOwnerId ?? null,
        status: VacancyStatus.DRAFT,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
      include: vacancyInclude,
    });

    await tx.vacancyHistory.create({
      data: {
        companyId: actor.companyId,
        vacancyId: created.id,
        previousStatus: null,
        newStatus: VacancyStatus.DRAFT,
        action: 'VACANCY_CREATED',
        remarks: 'Vacancy draft created',
        actorUserId: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'VACANCY_CREATED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: created.id,
      metadata: {
        vacancyCode: created.vacancyCode,
        branchId: created.branchId,
        departmentId: created.departmentId,
        openPositions: created.openPositions,
      },
      context,
    });

    return serializeVacancyForActor(created, true);
  });
}

export async function updateVacancy(
  prisma: PrismaClient,
  actor: AuthContext,
  vacancyId: string,
  input: UpdateVacancyInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.jobVacancy.findFirst({
    where: { id: vacancyId, companyId: actor.companyId },
  });
  if (!existing) throw new NotFoundError('Job vacancy not found', 'VACANCY_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.VACANCY,
    'EDIT',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  if (existing.status === VacancyStatus.CLOSED || existing.status === VacancyStatus.CANCELLED) {
    throw new ValidationError(
      `Cannot edit vacancy in status ${existing.status}`,
      'VACANCY_LOCKED',
    );
  }

  if (input.openPositions !== undefined && input.openPositions < existing.filledPositions) {
    throw new ValidationError(
      `openPositions cannot be reduced below filledPositions (${existing.filledPositions})`,
      'INVALID_OPEN_POSITIONS',
    );
  }

  if (
    input.openPositions !== undefined &&
    input.openPositions > existing.openPositions &&
    (existing.status === VacancyStatus.APPROVED || existing.status === VacancyStatus.OPEN)
  ) {
    const activeWf = await findMatchingActiveWorkflow(prisma, {
      companyId: actor.companyId,
      applicableModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      requestType: 'VACANCY_APPROVAL',
      branchId: existing.branchId,
      departmentId: existing.departmentId,
    });
    if (activeWf) {
      throw new ValidationError(
        'Increasing openPositions on an approved/open vacancy requires updating it in DRAFT/PENDING_APPROVAL and submitting for approval',
        'POSITION_INCREASE_REQUIRES_APPROVAL',
      );
    }
  }

  const nextMinSal = input.minSalary !== undefined ? input.minSalary : existing.minSalary ? Number(existing.minSalary) : null;
  const nextMaxSal = input.maxSalary !== undefined ? input.maxSalary : existing.maxSalary ? Number(existing.maxSalary) : null;
  if (nextMinSal !== null && nextMaxSal !== null && nextMaxSal < nextMinSal) {
    throw new ValidationError('maxSalary cannot be lower than minSalary', 'INVALID_SALARY_RANGE');
  }

  return prisma.$transaction(async (tx) => {
    let designationTitle = input.designationTitle ?? existing.designationTitle;
    if (input.designationId) {
      const desig = await tx.designation.findFirst({
        where: { id: input.designationId, companyId: actor.companyId, isActive: true },
      });
      if (!desig) throw new NotFoundError('Active designation not found', 'DESIGNATION_NOT_FOUND');
      designationTitle = input.designationTitle ?? desig.name;
    }

    const updated = await tx.jobVacancy.update({
      where: { id: existing.id },
      data: {
        ...(input.jobTitle !== undefined ? { jobTitle: input.jobTitle } : {}),
        ...(input.designationId !== undefined ? { designationId: input.designationId } : {}),
        ...(input.designationId !== undefined || input.designationTitle !== undefined
          ? { designationTitle }
          : {}),
        ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
        ...(input.openPositions !== undefined ? { openPositions: input.openPositions } : {}),
        ...(input.employmentType !== undefined ? { employmentType: input.employmentType } : {}),
        ...(input.minQualification !== undefined ? { minQualification: input.minQualification } : {}),
        ...(input.requiredExperience !== undefined
          ? { requiredExperience: new Prisma.Decimal(input.requiredExperience) }
          : {}),
        ...(input.requiredSkills !== undefined
          ? { requiredSkills: input.requiredSkills as Prisma.InputJsonValue }
          : {}),
        ...(input.jobDescription !== undefined ? { jobDescription: input.jobDescription } : {}),
        ...(input.responsibilities !== undefined ? { responsibilities: input.responsibilities } : {}),
        ...(input.minSalary !== undefined
          ? { minSalary: input.minSalary === null ? null : new Prisma.Decimal(input.minSalary) }
          : {}),
        ...(input.maxSalary !== undefined
          ? { maxSalary: input.maxSalary === null ? null : new Prisma.Decimal(input.maxSalary) }
          : {}),
        ...(input.applicationDeadline !== undefined
          ? {
              applicationDeadline: input.applicationDeadline
                ? parseCalendarDate(input.applicationDeadline)
                : null,
            }
          : {}),
        ...(input.expectedJoiningDate !== undefined
          ? {
              expectedJoiningDate: input.expectedJoiningDate
                ? parseCalendarDate(input.expectedJoiningDate)
                : null,
            }
          : {}),
        ...(input.hiringManagerId !== undefined ? { hiringManagerId: input.hiringManagerId } : {}),
        ...(input.recruitmentOwnerId !== undefined ? { recruitmentOwnerId: input.recruitmentOwnerId } : {}),
        updatedById: actor.userId,
      },
      include: vacancyInclude,
    });

    await tx.vacancyHistory.create({
      data: {
        companyId: actor.companyId,
        vacancyId: updated.id,
        previousStatus: existing.status,
        newStatus: updated.status,
        action: 'VACANCY_UPDATED',
        remarks: `Updated fields: ${Object.keys(input).join(', ')}`,
        actorUserId: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'VACANCY_UPDATED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: updated.id,
      metadata: { vacancyCode: updated.vacancyCode, changes: Object.keys(input) },
      context,
    });

    const canSalary = await canViewRecruitmentSalary(prisma, actor, updated.branchId, updated.departmentId);
    return serializeVacancyForActor(updated, canSalary);
  });
}

export async function listVacancies(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    page: number;
    limit: number;
    search?: string;
    branchId?: string;
    departmentId?: string;
    designationId?: string;
    status?: VacancyStatus;
  },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const scope = await resolveRecruitmentReadScope(
    prisma,
    actor,
    RECRUITMENT_FEATURES.VACANCY,
    query.branchId,
    query.departmentId,
    'READ',
  );

  const where: Prisma.JobVacancyWhereInput = {
    companyId: actor.companyId,
    ...(scope.branchIds !== null ? { branchId: { in: scope.branchIds } } : {}),
    ...(scope.departmentIds !== null ? { departmentId: { in: scope.departmentIds } } : {}),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    ...(query.designationId ? { designationId: query.designationId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.search
      ? {
          OR: [
            { vacancyCode: { contains: query.search, mode: 'insensitive' } },
            { jobTitle: { contains: query.search, mode: 'insensitive' } },
            { designationTitle: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items, canSalary] = await Promise.all([
    prisma.jobVacancy.count({ where }),
    prisma.jobVacancy.findMany({
      where,
      include: vacancyInclude,
      orderBy: [{ createdAt: 'desc' }],
      skip,
      take: query.limit,
    }),
    canViewRecruitmentSalary(prisma, actor, query.branchId, query.departmentId),
  ]);

  return {
    items: items.map((v) => serializeVacancyForActor(v, canSalary)),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getVacancyById(
  prisma: PrismaClient,
  actor: AuthContext,
  vacancyId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const vacancy = await prisma.jobVacancy.findFirst({
    where: { id: vacancyId, companyId: actor.companyId },
    include: {
      ...vacancyInclude,
      history: {
        orderBy: { createdAt: 'asc' },
        include: { actorUser: { select: { id: true, name: true, email: true } } },
      },
      _count: { select: { applications: true, offers: true } },
    },
  });
  if (!vacancy) throw new NotFoundError('Job vacancy not found', 'VACANCY_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.VACANCY,
    'READ',
    { branchId: vacancy.branchId, departmentId: vacancy.departmentId },
  );

  const canSalary = await canViewRecruitmentSalary(prisma, actor, vacancy.branchId, vacancy.departmentId);
  return serializeVacancyForActor(vacancy, canSalary);
}

export async function finalizeApproveVacancyTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    vacancyId: string;
    remarks?: string;
    context?: RequestContext;
  },
) {
  const existing = await tx.jobVacancy.findFirst({
    where: { id: params.vacancyId, companyId: params.companyId },
  });
  if (!existing) throw new NotFoundError('Job vacancy not found', 'VACANCY_NOT_FOUND');
  if (existing.status !== VacancyStatus.PENDING_APPROVAL && existing.status !== VacancyStatus.DRAFT) {
    throw new ValidationError(
      `Cannot approve vacancy in status ${existing.status}`,
      'INVALID_VACANCY_STATUS',
    );
  }
  const now = new Date();
  const updated = await tx.jobVacancy.update({
    where: { id: existing.id },
    data: {
      status: VacancyStatus.APPROVED,
      approvedById: params.actorUserId,
      approvedAt: now,
      updatedById: params.actorUserId,
    },
    include: vacancyInclude,
  });

  await tx.vacancyHistory.create({
    data: {
      companyId: params.companyId,
      vacancyId: existing.id,
      previousStatus: existing.status,
      newStatus: VacancyStatus.APPROVED,
      action: 'VACANCY_APPROVED',
      remarks: params.remarks ?? 'Vacancy approved',
      actorUserId: params.actorUserId,
    },
  });

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'VACANCY_APPROVED',
    entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    entityId: existing.id,
    metadata: { vacancyCode: existing.vacancyCode, openPositions: existing.openPositions },
    context: params.context,
  });

  return updated;
}

export async function finalizeRejectVacancyTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    vacancyId: string;
    remarks: string;
    context?: RequestContext;
  },
) {
  const existing = await tx.jobVacancy.findFirst({
    where: { id: params.vacancyId, companyId: params.companyId },
  });
  if (!existing) throw new NotFoundError('Job vacancy not found', 'VACANCY_NOT_FOUND');

  const updated = await tx.jobVacancy.update({
    where: { id: existing.id },
    data: { status: VacancyStatus.REJECTED, updatedById: params.actorUserId },
    include: vacancyInclude,
  });

  await tx.vacancyHistory.create({
    data: {
      companyId: params.companyId,
      vacancyId: existing.id,
      previousStatus: existing.status,
      newStatus: VacancyStatus.REJECTED,
      action: 'VACANCY_REJECTED',
      remarks: params.remarks,
      actorUserId: params.actorUserId,
    },
  });

  return updated;
}

export async function submitVacancyForApproval(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  vacancyId: string,
  input: { workflowId?: string; remarks?: string },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.jobVacancy.findFirst({
    where: { id: vacancyId, companyId: actor.companyId },
    include: vacancyInclude,
  });
  if (!existing) throw new NotFoundError('Job vacancy not found', 'VACANCY_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.VACANCY,
    'WRITE',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  if (existing.status !== VacancyStatus.DRAFT && existing.status !== VacancyStatus.REJECTED) {
    throw new ValidationError(
      `Only DRAFT or REJECTED vacancies can be submitted for approval`,
      'INVALID_VACANCY_STATUS',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.jobVacancy.update({
      where: { id: existing.id },
      data: { status: VacancyStatus.PENDING_APPROVAL, updatedById: actor.userId },
    });
    await tx.vacancyHistory.create({
      data: {
        companyId: actor.companyId,
        vacancyId: existing.id,
        previousStatus: existing.status,
        newStatus: VacancyStatus.PENDING_APPROVAL,
        action: 'VACANCY_SUBMITTED_FOR_APPROVAL',
        remarks: input.remarks ?? 'Submitted for approval',
        actorUserId: actor.userId,
      },
    });
  });

  const wf = input.workflowId
    ? await prisma.workflow.findFirst({ where: { id: input.workflowId, companyId: actor.companyId, isActive: true } })
    : await findMatchingActiveWorkflow(prisma, {
        companyId: actor.companyId,
        applicableModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
        requestType: 'VACANCY_APPROVAL',
        branchId: existing.branchId,
        departmentId: existing.departmentId,
      });

  let approvalRequest = null;
  if (wf) {
    approvalRequest = await submitApprovalRequest(
      prisma,
      deps,
      actor,
      {
        workflowId: wf.id,
        sourceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
        requestType: 'VACANCY_APPROVAL',
        sourceRecordId: existing.id,
        branchId: existing.branchId,
        departmentId: existing.departmentId,
        description: `Vacancy Approval: ${existing.vacancyCode} (${existing.jobTitle})`,
        asDraft: false,
      },
      context,
    );
  } else if (existing.hiringManager?.user) {
    await dispatchNotification(prisma, deps, {
      companyId: actor.companyId,
      targets: [
        {
          userId: existing.hiringManager.user.id,
          employeeId: existing.hiringManager.id,
          name: existing.hiringManager.user.name,
          email: existing.hiringManager.user.email,
          mobileNumber: existing.hiringManager.user.mobileNumber,
        },
      ],
      channel: NotificationChannel.EMAIL_AND_SMS,
      eventType: 'VACANCY_APPROVAL_REQUESTED',
      referenceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      referenceId: existing.id,
      subject: `Vacancy Approval Requested: ${existing.vacancyCode}`,
      bodyText: `Vacancy ${existing.vacancyCode} (${existing.jobTitle}) has been submitted for approval.`,
    });
  }

  const refreshed = await getVacancyById(prisma, actor, existing.id);
  return {
    vacancy: refreshed,
    ...(approvalRequest
      ? { approvalRequestId: approvalRequest.id, approvalRequestCode: approvalRequest.requestCode }
      : {}),
  };
}

export async function transitionVacancyStatus(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  vacancyId: string,
  input: { status: VacancyStatus; remarks?: string },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.jobVacancy.findFirst({
    where: { id: vacancyId, companyId: actor.companyId },
    include: vacancyInclude,
  });
  if (!existing) throw new NotFoundError('Job vacancy not found', 'VACANCY_NOT_FOUND');

  const requiredAction =
    input.status === VacancyStatus.APPROVED || input.status === VacancyStatus.REJECTED
      ? 'APPROVE'
      : 'EDIT';
  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.VACANCY,
    requiredAction,
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  // If transitioning APPROVED/REJECTED and an active workflow ApprovalRequest exists, delegate cleanly
  if (input.status === VacancyStatus.APPROVED) {
    const activeApproval = await prisma.approvalRequest.findFirst({
      where: {
        companyId: actor.companyId,
        sourceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
        requestType: 'VACANCY_APPROVAL',
        sourceRecordId: existing.id,
        status: { in: ['PENDING', 'IN_PROGRESS', 'RETURNED_FOR_CORRECTION'] },
      },
      select: { id: true },
    });
    if (activeApproval) {
      await approveApprovalRequest(prisma, deps, actor, activeApproval.id, { remarks: input.remarks }, context);
      return getVacancyById(prisma, actor, existing.id);
    }
  }

  const allowed = VALID_VACANCY_TRANSITIONS[existing.status] ?? [];
  if (!allowed.includes(input.status)) {
    throw new ValidationError(
      `Invalid vacancy status transition from ${existing.status} to ${input.status}`,
      'INVALID_VACANCY_TRANSITION',
    );
  }

  const updated = await prisma.$transaction(async (tx) => {
    if (input.status === VacancyStatus.APPROVED) {
      return finalizeApproveVacancyTx(tx, {
        companyId: actor.companyId,
        actorUserId: actor.userId,
        vacancyId: existing.id,
        remarks: input.remarks,
        context,
      });
    }
    if (input.status === VacancyStatus.REJECTED) {
      return finalizeRejectVacancyTx(tx, {
        companyId: actor.companyId,
        actorUserId: actor.userId,
        vacancyId: existing.id,
        remarks: input.remarks ?? 'Vacancy rejected',
        context,
      });
    }

    const next = await tx.jobVacancy.update({
      where: { id: existing.id },
      data: { status: input.status, updatedById: actor.userId },
      include: vacancyInclude,
    });
    await tx.vacancyHistory.create({
      data: {
        companyId: actor.companyId,
        vacancyId: existing.id,
        previousStatus: existing.status,
        newStatus: input.status,
        action: `VACANCY_${input.status}`,
        remarks: input.remarks ?? `Status transitioned to ${input.status}`,
        actorUserId: actor.userId,
      },
    });
    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: `VACANCY_${input.status}`,
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: existing.id,
      metadata: { vacancyCode: existing.vacancyCode, fromStatus: existing.status, toStatus: input.status },
      context,
    });
    return next;
  });

  if (
    (input.status === VacancyStatus.APPROVED || input.status === VacancyStatus.REJECTED) &&
    existing.recruitmentOwner?.user
  ) {
    await dispatchNotification(prisma, deps, {
      companyId: actor.companyId,
      targets: [
        {
          userId: existing.recruitmentOwner.user.id,
          employeeId: existing.recruitmentOwner.id,
          name: existing.recruitmentOwner.user.name,
          email: existing.recruitmentOwner.user.email,
        },
      ],
      channel: NotificationChannel.EMAIL_AND_SMS,
      eventType: input.status === VacancyStatus.APPROVED ? 'VACANCY_APPROVED' : 'VACANCY_REJECTED',
      referenceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      referenceId: existing.id,
      subject: `Vacancy ${input.status}: ${existing.vacancyCode}`,
      bodyText: `Vacancy ${existing.vacancyCode} (${existing.jobTitle}) is now ${input.status}.`,
    });
  }

  const canSalary = await canViewRecruitmentSalary(prisma, actor, updated.branchId, updated.departmentId);
  return serializeVacancyForActor(updated, canSalary);
}

// Keep unused ConflictError or remove if unused
export { ConflictError, hasFullCompanyAuthority };
