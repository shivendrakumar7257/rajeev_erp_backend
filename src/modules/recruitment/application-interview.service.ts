import {
  ApplicationStage,
  InterviewRecommendation,
  InterviewStatus,
  InterviewType,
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
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../utils/errors';
import { parseCalendarDate, parseTimeToMinutes } from '../hr/hr.utils';
import { submitApprovalRequest } from '../workflow/approval.service';
import { dispatchNotification } from '../workflow/notification-dispatcher.service';
import { findMatchingActiveWorkflow } from '../workflow/workflow.service';
import {
  allocateNextApplicationCode,
  assertRecruitmentFeaturePermission,
  canViewRecruitmentSalary,
  RECRUITMENT_FEATURES,
  resolveRecruitmentReadScope,
} from './recruitment.shared';

const VALID_STAGE_TRANSITIONS: Record<ApplicationStage, ApplicationStage[]> = {
  APPLIED: [
    ApplicationStage.SCREENING,
    ApplicationStage.SHORTLISTED,
    ApplicationStage.ON_HOLD,
    ApplicationStage.REJECTED,
    ApplicationStage.WITHDRAWN,
  ],
  SCREENING: [
    ApplicationStage.SHORTLISTED,
    ApplicationStage.ON_HOLD,
    ApplicationStage.REJECTED,
    ApplicationStage.WITHDRAWN,
  ],
  SHORTLISTED: [
    ApplicationStage.INTERVIEW_SCHEDULED,
    ApplicationStage.ON_HOLD,
    ApplicationStage.REJECTED,
    ApplicationStage.WITHDRAWN,
  ],
  INTERVIEW_SCHEDULED: [
    ApplicationStage.INTERVIEW_IN_PROGRESS,
    ApplicationStage.INTERVIEW_COMPLETED,
    ApplicationStage.ON_HOLD,
    ApplicationStage.REJECTED,
    ApplicationStage.WITHDRAWN,
  ],
  INTERVIEW_IN_PROGRESS: [
    ApplicationStage.INTERVIEW_COMPLETED,
    ApplicationStage.INTERVIEW_SCHEDULED,
    ApplicationStage.ON_HOLD,
    ApplicationStage.REJECTED,
    ApplicationStage.WITHDRAWN,
  ],
  INTERVIEW_COMPLETED: [
    ApplicationStage.INTERVIEW_SCHEDULED,
    ApplicationStage.SELECTED,
    ApplicationStage.ON_HOLD,
    ApplicationStage.REJECTED,
    ApplicationStage.WITHDRAWN,
  ],
  SELECTED: [
    ApplicationStage.OFFER_PENDING_APPROVAL,
    ApplicationStage.OFFER_RELEASED,
    ApplicationStage.ON_HOLD,
    ApplicationStage.REJECTED,
    ApplicationStage.WITHDRAWN,
  ],
  OFFER_PENDING_APPROVAL: [
    ApplicationStage.OFFER_RELEASED,
    ApplicationStage.SELECTED,
    ApplicationStage.REJECTED,
    ApplicationStage.WITHDRAWN,
  ],
  OFFER_RELEASED: [
    ApplicationStage.OFFER_ACCEPTED,
    ApplicationStage.OFFER_DECLINED,
    ApplicationStage.WITHDRAWN,
  ],
  OFFER_ACCEPTED: [
    ApplicationStage.JOINING_PENDING,
    ApplicationStage.JOINED,
    ApplicationStage.WITHDRAWN,
  ],
  OFFER_DECLINED: [ApplicationStage.REJECTED],
  JOINING_PENDING: [ApplicationStage.JOINED, ApplicationStage.WITHDRAWN],
  JOINED: [],
  REJECTED: [],
  WITHDRAWN: [],
  ON_HOLD: [
    ApplicationStage.SCREENING,
    ApplicationStage.SHORTLISTED,
    ApplicationStage.INTERVIEW_SCHEDULED,
    ApplicationStage.SELECTED,
    ApplicationStage.REJECTED,
    ApplicationStage.WITHDRAWN,
  ],
};

function serializeApplication(app: any, includeSalary: boolean) {
  return {
    ...app,
    proposedSalary:
      includeSalary && app.proposedSalary !== null && app.proposedSalary !== undefined
        ? Number(app.proposedSalary)
        : null,
  };
}

export async function createJobApplication(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  input: {
    candidateId: string;
    vacancyId: string;
    sourceId?: string | null;
    sourceName?: string | null;
    assignedRecruiterId?: string | null;
    remarks?: string;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const vacancy = await prisma.jobVacancy.findFirst({
    where: { id: input.vacancyId, companyId: actor.companyId },
  });
  if (!vacancy) throw new NotFoundError('Job vacancy not found', 'VACANCY_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.APPLICATION,
    'WRITE',
    { branchId: vacancy.branchId, departmentId: vacancy.departmentId },
  );

  if (vacancy.status !== VacancyStatus.OPEN) {
    throw new ValidationError(
      `Vacancy ${vacancy.vacancyCode} must be OPEN to accept applications (current: ${vacancy.status})`,
      'VACANCY_NOT_OPEN',
    );
  }
  if (vacancy.filledPositions >= vacancy.openPositions) {
    throw new ConflictError(
      `Vacancy ${vacancy.vacancyCode} has already filled all ${vacancy.openPositions} positions`,
      'VACANCY_FULL',
    );
  }

  const candidate = await prisma.candidate.findFirst({
    where: { id: input.candidateId, companyId: actor.companyId, isArchived: false },
  });
  if (!candidate) throw new NotFoundError('Active candidate not found', 'CANDIDATE_NOT_FOUND');

  const dupActive = await prisma.jobApplication.findFirst({
    where: {
      companyId: actor.companyId,
      candidateId: candidate.id,
      vacancyId: vacancy.id,
      isActive: true,
      currentStage: {
        notIn: [
          ApplicationStage.REJECTED,
          ApplicationStage.WITHDRAWN,
          ApplicationStage.OFFER_DECLINED,
        ],
      },
    },
    select: { id: true, applicationCode: true },
  });
  if (dupActive) {
    throw new ConflictError(
      `Candidate already has an active application (${dupActive.applicationCode}) for this vacancy`,
      'DUPLICATE_APPLICATION',
    );
  }

  const created = await prisma.$transaction(async (tx) => {
    const appCode = await allocateNextApplicationCode(tx, actor.companyId);
    const app = await tx.jobApplication.create({
      data: {
        companyId: actor.companyId,
        applicationCode: appCode,
        candidateId: candidate.id,
        vacancyId: vacancy.id,
        branchId: vacancy.branchId,
        departmentId: vacancy.departmentId,
        sourceId: input.sourceId ?? candidate.sourceId ?? null,
        sourceName: input.sourceName ?? candidate.sourceName ?? null,
        assignedRecruiterId: input.assignedRecruiterId ?? vacancy.recruitmentOwnerId ?? null,
        currentStage: ApplicationStage.APPLIED,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
      include: {
        candidate: { select: { id: true, candidateCode: true, fullName: true, email: true, mobileNumber: true } },
        vacancy: { select: { id: true, vacancyCode: true, jobTitle: true } },
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
      },
    });

    await tx.applicationStageHistory.create({
      data: {
        companyId: actor.companyId,
        applicationId: app.id,
        fromStage: null,
        toStage: ApplicationStage.APPLIED,
        remarks: input.remarks ?? 'Application created',
        changedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'APPLICATION_CREATED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: app.id,
      metadata: {
        applicationCode: app.applicationCode,
        candidateId: candidate.id,
        vacancyId: vacancy.id,
      },
      context,
    });

    return app;
  });

  await dispatchNotification(prisma, deps, {
    companyId: actor.companyId,
    targets: [
      {
        name: created.candidate.fullName,
        email: created.candidate.email,
        mobileNumber: created.candidate.mobileNumber,
      },
    ],
    channel: NotificationChannel.EMAIL,
    eventType: 'APPLICATION_RECEIVED',
    referenceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    referenceId: created.id,
    subject: `Application Received: ${vacancy.jobTitle} (${created.applicationCode})`,
    bodyText: `Dear ${created.candidate.fullName}, we have received your application (${created.applicationCode}) for ${vacancy.jobTitle}.`,
  });

  return created;
}

export async function listApplications(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    page: number;
    limit: number;
    search?: string;
    vacancyId?: string;
    candidateId?: string;
    branchId?: string;
    departmentId?: string;
    stage?: ApplicationStage;
  },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const scope = await resolveRecruitmentReadScope(
    prisma,
    actor,
    RECRUITMENT_FEATURES.APPLICATION,
    query.branchId,
    query.departmentId,
    'READ',
  );

  const where: Prisma.JobApplicationWhereInput = {
    companyId: actor.companyId,
    ...(scope.branchIds !== null ? { branchId: { in: scope.branchIds } } : {}),
    ...(scope.departmentIds !== null ? { departmentId: { in: scope.departmentIds } } : {}),
    ...(query.vacancyId ? { vacancyId: query.vacancyId } : {}),
    ...(query.candidateId ? { candidateId: query.candidateId } : {}),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    ...(query.stage ? { currentStage: query.stage } : {}),
    ...(query.search
      ? {
          OR: [
            { applicationCode: { contains: query.search, mode: 'insensitive' } },
            { candidate: { fullName: { contains: query.search, mode: 'insensitive' } } },
            { candidate: { email: { contains: query.search, mode: 'insensitive' } } },
            { vacancy: { jobTitle: { contains: query.search, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items, canSalary] = await Promise.all([
    prisma.jobApplication.count({ where }),
    prisma.jobApplication.findMany({
      where,
      include: {
        candidate: { select: { id: true, candidateCode: true, fullName: true, email: true, mobileNumber: true } },
        vacancy: { select: { id: true, vacancyCode: true, jobTitle: true, openPositions: true, filledPositions: true } },
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: query.limit,
    }),
    canViewRecruitmentSalary(prisma, actor, query.branchId, query.departmentId),
  ]);

  return {
    items: items.map((a) => serializeApplication(a, canSalary)),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getApplicationById(
  prisma: PrismaClient,
  actor: AuthContext,
  applicationId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const app = await prisma.jobApplication.findFirst({
    where: { id: applicationId, companyId: actor.companyId },
    include: {
      candidate: true,
      vacancy: { select: { id: true, vacancyCode: true, jobTitle: true, openPositions: true, filledPositions: true, status: true } },
      branch: { select: { id: true, branchCode: true, name: true } },
      department: { select: { id: true, name: true, code: true } },
      interviews: { orderBy: { interviewDate: 'asc' } },
      offers: { orderBy: { createdAt: 'desc' } },
      employeeLink: true,
      stageHistory: { orderBy: { changedAt: 'asc' } },
    },
  });
  if (!app) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.APPLICATION,
    'READ',
    { branchId: app.branchId, departmentId: app.departmentId },
  );

  const canSalary = await canViewRecruitmentSalary(prisma, actor, app.branchId, app.departmentId);
  return serializeApplication(app, canSalary);
}

export async function getApplicationHistory(
  prisma: PrismaClient,
  actor: AuthContext,
  applicationId: string,
) {
  const app = await getApplicationById(prisma, actor, applicationId);
  return {
    applicationId: app.id,
    applicationCode: app.applicationCode,
    currentStage: app.currentStage,
    history: app.stageHistory,
  };
}

export async function transitionApplicationStage(
  prisma: PrismaClient,
  actor: AuthContext,
  applicationId: string,
  input: { stage: ApplicationStage; remarks?: string },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.jobApplication.findFirst({
    where: { id: applicationId, companyId: actor.companyId },
  });
  if (!existing) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.APPLICATION,
    'EDIT',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  const allowed = VALID_STAGE_TRANSITIONS[existing.currentStage] ?? [];
  if (!allowed.includes(input.stage)) {
    throw new ValidationError(
      `Invalid application stage transition from ${existing.currentStage} to ${input.stage}`,
      'INVALID_STAGE_TRANSITION',
    );
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.jobApplication.update({
      where: { id: existing.id },
      data: {
        currentStage: input.stage,
        ...(input.stage === ApplicationStage.REJECTED || input.stage === ApplicationStage.WITHDRAWN
          ? { isActive: false }
          : {}),
        updatedById: actor.userId,
      },
    });

    await tx.applicationStageHistory.create({
      data: {
        companyId: actor.companyId,
        applicationId: existing.id,
        fromStage: existing.currentStage,
        toStage: input.stage,
        remarks: input.remarks ?? `Moved to ${input.stage}`,
        changedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'APPLICATION_STAGE_CHANGED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: existing.id,
      metadata: {
        applicationCode: existing.applicationCode,
        fromStage: existing.currentStage,
        toStage: input.stage,
      },
      context,
    });

    return updated;
  });
}

export async function screenApplication(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  applicationId: string,
  input: {
    outcome: 'SHORTLISTED' | 'REJECTED' | 'ON_HOLD';
    screeningScore?: number;
    screeningCriteria?: Record<string, unknown>;
    remarks: string;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.jobApplication.findFirst({
    where: { id: applicationId, companyId: actor.companyId },
    include: {
      candidate: { select: { id: true, fullName: true, email: true, mobileNumber: true } },
      vacancy: { select: { id: true, vacancyCode: true, jobTitle: true } },
    },
  });
  if (!existing) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.SCREENING,
    'WRITE',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  const eligibleFrom: ApplicationStage[] = [
    ApplicationStage.APPLIED,
    ApplicationStage.SCREENING,
    ApplicationStage.ON_HOLD,
  ];
  if (!eligibleFrom.includes(existing.currentStage)) {
    throw new ValidationError(
      `Application in stage ${existing.currentStage} cannot be screened`,
      'INVALID_SCREENING_STAGE',
    );
  }

  const nextStage =
    input.outcome === 'SHORTLISTED'
      ? ApplicationStage.SHORTLISTED
      : input.outcome === 'REJECTED'
        ? ApplicationStage.REJECTED
        : ApplicationStage.ON_HOLD;

  const updated = await prisma.$transaction(async (tx) => {
    const app = await tx.jobApplication.update({
      where: { id: existing.id },
      data: {
        currentStage: nextStage,
        screeningScore: input.screeningScore ?? null,
        ...(input.screeningCriteria
          ? { screeningCriteria: input.screeningCriteria as Prisma.InputJsonValue }
          : {}),
        screeningRemarks: input.remarks,
        screenedById: actor.userId,
        screenedAt: new Date(),
        ...(nextStage === ApplicationStage.REJECTED ? { isActive: false } : {}),
        updatedById: actor.userId,
      },
    });

    await tx.applicationStageHistory.create({
      data: {
        companyId: actor.companyId,
        applicationId: existing.id,
        fromStage: existing.currentStage,
        toStage: nextStage,
        remarks: input.remarks,
        metadata: { screeningScore: input.screeningScore ?? null },
        changedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'CANDIDATE_SCREENED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: existing.id,
      metadata: {
        applicationCode: existing.applicationCode,
        outcome: nextStage,
        screeningScore: input.screeningScore ?? null,
      },
      context,
    });

    return app;
  });

  if (nextStage === ApplicationStage.SHORTLISTED) {
    await dispatchNotification(prisma, deps, {
      companyId: actor.companyId,
      targets: [
        {
          name: existing.candidate.fullName,
          email: existing.candidate.email,
          mobileNumber: existing.candidate.mobileNumber,
        },
      ],
      channel: NotificationChannel.EMAIL,
      eventType: 'CANDIDATE_SHORTLISTED',
      referenceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      referenceId: existing.id,
      subject: `Application Shortlisted: ${existing.vacancy.jobTitle}`,
      bodyText: `Dear ${existing.candidate.fullName}, your application (${existing.applicationCode}) for ${existing.vacancy.jobTitle} has been shortlisted for next steps.`,
    });
  }

  return updated;
}

export async function finalizeApproveSelectionTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    applicationId: string;
    remarks?: string;
    context?: RequestContext;
  },
) {
  const app = await tx.jobApplication.findFirst({
    where: { id: params.applicationId, companyId: params.companyId },
    include: { vacancy: true },
  });
  if (!app) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');

  // Guard vacancy open positions limit against currently selected + joined applications
  const committedCount = await tx.jobApplication.count({
    where: {
      vacancyId: app.vacancyId,
      id: { not: app.id },
      currentStage: {
        in: [
          ApplicationStage.SELECTED,
          ApplicationStage.OFFER_PENDING_APPROVAL,
          ApplicationStage.OFFER_RELEASED,
          ApplicationStage.OFFER_ACCEPTED,
          ApplicationStage.JOINING_PENDING,
          ApplicationStage.JOINED,
        ],
      },
    },
  });

  if (committedCount >= app.vacancy.openPositions) {
    throw new ConflictError(
      `Cannot select candidate: all ${app.vacancy.openPositions} positions in vacancy ${app.vacancy.vacancyCode} are already allocated/filled`,
      'VACANCY_POSITION_LIMIT_EXCEEDED',
    );
  }

  const now = new Date();
  const updated = await tx.jobApplication.update({
    where: { id: app.id },
    data: {
      currentStage: ApplicationStage.SELECTED,
      selectionApprovedById: params.actorUserId,
      selectionApprovedAt: now,
      ...(params.remarks ? { selectionRemarks: params.remarks } : {}),
      updatedById: params.actorUserId,
    },
  });

  await tx.applicationStageHistory.create({
    data: {
      companyId: params.companyId,
      applicationId: app.id,
      fromStage: app.currentStage,
      toStage: ApplicationStage.SELECTED,
      remarks: params.remarks ?? 'Candidate selection approved',
      changedById: params.actorUserId,
    },
  });

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'CANDIDATE_SELECTED',
    entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    entityId: app.id,
    metadata: { applicationCode: app.applicationCode, vacancyId: app.vacancyId },
    context: params.context,
  });

  return updated;
}

export async function selectCandidate(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  applicationId: string,
  input: {
    remarks?: string;
    proposedDesignationId?: string | null;
    proposedDesignationTitle?: string;
    proposedBranchId?: string;
    proposedDepartmentId?: string;
    proposedSalary: number;
    expectedJoiningDate: string;
    submitForApproval?: boolean;
    workflowId?: string;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.jobApplication.findFirst({
    where: { id: applicationId, companyId: actor.companyId },
    include: {
      vacancy: true,
      candidate: { select: { id: true, fullName: true, email: true, mobileNumber: true } },
    },
  });
  if (!existing) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.SELECTION,
    'WRITE',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  const eligibleStages: ApplicationStage[] = [
    ApplicationStage.INTERVIEW_COMPLETED,
    ApplicationStage.SHORTLISTED,
    ApplicationStage.ON_HOLD,
  ];
  if (!eligibleStages.includes(existing.currentStage)) {
    throw new ValidationError(
      `Candidate in stage ${existing.currentStage} cannot be selected`,
      'INVALID_SELECTION_STAGE',
    );
  }

  const activeWf = input.workflowId
    ? await prisma.workflow.findFirst({ where: { id: input.workflowId, companyId: actor.companyId, isActive: true } })
    : input.submitForApproval
      ? await findMatchingActiveWorkflow(prisma, {
          companyId: actor.companyId,
          applicableModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
          requestType: 'CANDIDATE_SELECTION',
          branchId: existing.branchId,
          departmentId: existing.departmentId,
        })
      : null;

  let resolvedDesigTitle = input.proposedDesignationTitle ?? existing.vacancy.designationTitle;
  if (input.proposedDesignationId) {
    const d = await prisma.designation.findFirst({
      where: { id: input.proposedDesignationId, companyId: actor.companyId },
    });
    if (!d) throw new NotFoundError('Designation not found', 'DESIGNATION_NOT_FOUND');
    resolvedDesigTitle = input.proposedDesignationTitle ?? d.name;
  }

  const updated = await prisma.$transaction(async (tx) => {
    await tx.jobApplication.update({
      where: { id: existing.id },
      data: {
        selectionRemarks: input.remarks ?? null,
        selectedById: actor.userId,
        selectedAt: new Date(),
        proposedDesignationId: input.proposedDesignationId ?? existing.vacancy.designationId,
        proposedDesignationTitle: resolvedDesigTitle,
        proposedBranchId: input.proposedBranchId ?? existing.branchId,
        proposedDepartmentId: input.proposedDepartmentId ?? existing.departmentId,
        proposedSalary: new Prisma.Decimal(input.proposedSalary),
        expectedJoiningDate: parseCalendarDate(input.expectedJoiningDate),
        updatedById: actor.userId,
      },
    });

    if (activeWf) {
      return tx.jobApplication.findUnique({ where: { id: existing.id } });
    }

    return finalizeApproveSelectionTx(tx, {
      companyId: actor.companyId,
      actorUserId: actor.userId,
      applicationId: existing.id,
      remarks: input.remarks,
      context,
    });
  });

  if (activeWf) {
    const approval = await submitApprovalRequest(
      prisma,
      deps,
      actor,
      {
        workflowId: activeWf.id,
        sourceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
        requestType: 'CANDIDATE_SELECTION',
        sourceRecordId: existing.id,
        branchId: existing.branchId,
        departmentId: existing.departmentId,
        description: `Candidate Selection Approval: ${existing.candidate.fullName} (${existing.applicationCode})`,
        asDraft: false,
      },
      context,
    );
    return {
      application: serializeApplication(updated, true),
      pendingApproval: true,
      approvalRequestId: approval.id,
      approvalRequestCode: approval.requestCode,
    };
  }

  await dispatchNotification(prisma, deps, {
    companyId: actor.companyId,
    targets: [
      {
        name: existing.candidate.fullName,
        email: existing.candidate.email,
        mobileNumber: existing.candidate.mobileNumber,
      },
    ],
    channel: NotificationChannel.EMAIL,
    eventType: 'CANDIDATE_SELECTED',
    referenceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    referenceId: existing.id,
    subject: `Selection Update: ${existing.vacancy.jobTitle}`,
    bodyText: `Dear ${existing.candidate.fullName}, congratulations! You have been selected for ${existing.vacancy.jobTitle}. HR will share the offer details shortly.`,
  });

  return { application: serializeApplication(updated, true), pendingApproval: false };
}

export async function rejectApplication(
  prisma: PrismaClient,
  actor: AuthContext,
  applicationId: string,
  remarks: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.jobApplication.findFirst({
    where: { id: applicationId, companyId: actor.companyId },
  });
  if (!existing) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.SELECTION,
    'APPROVE',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  if (existing.currentStage === ApplicationStage.JOINED) {
    throw new ValidationError('Cannot reject an application that has already joined', 'ALREADY_JOINED');
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.jobApplication.update({
      where: { id: existing.id },
      data: {
        currentStage: ApplicationStage.REJECTED,
        selectionRemarks: remarks,
        isActive: false,
        updatedById: actor.userId,
      },
    });
    await tx.applicationStageHistory.create({
      data: {
        companyId: actor.companyId,
        applicationId: existing.id,
        fromStage: existing.currentStage,
        toStage: ApplicationStage.REJECTED,
        remarks,
        changedById: actor.userId,
      },
    });
    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'APPLICATION_REJECTED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: existing.id,
      metadata: { applicationCode: existing.applicationCode, remarks },
      context,
    });
    return updated;
  });
}

// =========================================================
// INTERVIEWS & FEEDBACK
// =========================================================

async function assertNoInterviewerOverlap(
  tx: Prisma.TransactionClient | PrismaClient,
  params: {
    companyId: string;
    interviewerEmployeeIds: string[];
    interviewDate: Date;
    startTime: string;
    endTime: string;
    excludeInterviewId?: string;
    overrideOverlap?: boolean;
    overrideReason?: string;
  },
) {
  const newStart = parseTimeToMinutes(params.startTime);
  const newEnd = parseTimeToMinutes(params.endTime);

  const sameDayInterviews = await tx.interview.findMany({
    where: {
      companyId: params.companyId,
      interviewDate: params.interviewDate,
      status: { in: [InterviewStatus.SCHEDULED, InterviewStatus.RESCHEDULED] },
      ...(params.excludeInterviewId ? { id: { not: params.excludeInterviewId } } : {}),
      assignments: {
        some: { interviewerEmployeeId: { in: params.interviewerEmployeeIds } },
      },
    },
    include: {
      assignments: {
        where: { interviewerEmployeeId: { in: params.interviewerEmployeeIds } },
        include: { interviewerEmployee: { select: { id: true, employeeCode: true } } },
      },
    },
  });

  const conflicts = [];
  for (const iv of sameDayInterviews) {
    const s = parseTimeToMinutes(iv.startTime);
    const e = parseTimeToMinutes(iv.endTime);
    if (newStart < e && s < newEnd) {
      conflicts.push({
        interviewId: iv.id,
        startTime: iv.startTime,
        endTime: iv.endTime,
        interviewers: iv.assignments.map((a) => a.interviewerEmployee.employeeCode),
      });
    }
  }

  if (conflicts.length > 0) {
    if (!params.overrideOverlap) {
      throw new ConflictError(
        `One or more interviewers already have an overlapping interview (${conflicts[0].interviewers.join(', ')} at ${conflicts[0].startTime}-${conflicts[0].endTime})`,
        'INTERVIEWER_SCHEDULE_CONFLICT',
      );
    }
    if (!params.overrideReason || params.overrideReason.trim().length < 2) {
      throw new ValidationError(
        'overrideReason is required when overriding an interviewer schedule overlap',
        'OVERRIDE_REASON_REQUIRED',
      );
    }
  }
}

export async function scheduleInterview(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  input: {
    applicationId: string;
    interviewRound: string;
    interviewType: InterviewType;
    interviewDate: string;
    startTime: string;
    endTime: string;
    location?: string | null;
    meetingLink?: string | null;
    instructions?: string | null;
    interviewerEmployeeIds: string[];
    leadInterviewerEmployeeId?: string;
    overrideOverlap?: boolean;
    overrideReason?: string;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const application = await prisma.jobApplication.findFirst({
    where: { id: input.applicationId, companyId: actor.companyId },
    include: {
      candidate: { select: { id: true, fullName: true, email: true, mobileNumber: true } },
      vacancy: { select: { id: true, vacancyCode: true, jobTitle: true } },
    },
  });
  if (!application) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.INTERVIEW_SCHEDULING,
    'WRITE',
    { branchId: application.branchId, departmentId: application.departmentId },
  );

  const uniqueInterviewerIds = Array.from(new Set(input.interviewerEmployeeIds));
  const interviewers = await prisma.employee.findMany({
    where: { id: { in: uniqueInterviewerIds }, companyId: actor.companyId },
    include: { user: { select: { id: true, name: true, email: true, mobileNumber: true, isActive: true } } },
  });
  if (interviewers.length !== uniqueInterviewerIds.length) {
    throw new NotFoundError('One or more interviewer employees were not found', 'EMPLOYEE_NOT_FOUND');
  }
  for (const iv of interviewers) {
    if (!iv.user.isActive) {
      throw new ValidationError(`Interviewer ${iv.employeeCode} is inactive`, 'INACTIVE_INTERVIEWER');
    }
  }

  const interviewDateObj = parseCalendarDate(input.interviewDate);

  const created = await prisma.$transaction(async (tx) => {
    await assertNoInterviewerOverlap(tx, {
      companyId: actor.companyId,
      interviewerEmployeeIds: uniqueInterviewerIds,
      interviewDate: interviewDateObj,
      startTime: input.startTime,
      endTime: input.endTime,
      overrideOverlap: input.overrideOverlap,
      overrideReason: input.overrideReason,
    });

    const iv = await tx.interview.create({
      data: {
        companyId: actor.companyId,
        applicationId: application.id,
        candidateId: application.candidateId,
        vacancyId: application.vacancyId,
        interviewRound: input.interviewRound,
        interviewType: input.interviewType,
        interviewDate: interviewDateObj,
        startTime: input.startTime,
        endTime: input.endTime,
        location: input.location ?? null,
        meetingLink: input.meetingLink ?? null,
        instructions: input.instructions ?? null,
        status: InterviewStatus.SCHEDULED,
        overrideReason: input.overrideOverlap ? input.overrideReason ?? null : null,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
    });

    await tx.interviewAssignment.createMany({
      data: uniqueInterviewerIds.map((empId, idx) => ({
        companyId: actor.companyId,
        interviewId: iv.id,
        interviewerEmployeeId: empId,
        isLead: input.leadInterviewerEmployeeId
          ? empId === input.leadInterviewerEmployeeId
          : idx === 0,
      })),
    });

    if (
      application.currentStage === ApplicationStage.SHORTLISTED ||
      application.currentStage === ApplicationStage.APPLIED ||
      application.currentStage === ApplicationStage.SCREENING ||
      application.currentStage === ApplicationStage.INTERVIEW_COMPLETED
    ) {
      await tx.jobApplication.update({
        where: { id: application.id },
        data: { currentStage: ApplicationStage.INTERVIEW_SCHEDULED },
      });
      await tx.applicationStageHistory.create({
        data: {
          companyId: actor.companyId,
          applicationId: application.id,
          fromStage: application.currentStage,
          toStage: ApplicationStage.INTERVIEW_SCHEDULED,
          remarks: `Scheduled ${input.interviewRound} (${input.interviewDate} ${input.startTime}-${input.endTime})`,
          changedById: actor.userId,
        },
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'INTERVIEW_SCHEDULED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: iv.id,
      metadata: {
        applicationId: application.id,
        interviewRound: iv.interviewRound,
        interviewDate: input.interviewDate,
        interviewerEmployeeIds: uniqueInterviewerIds,
        overridden: Boolean(input.overrideOverlap),
      },
      context,
    });

    return tx.interview.findUnique({
      where: { id: iv.id },
      include: {
        assignments: {
          include: {
            interviewerEmployee: {
              select: { id: true, employeeCode: true, user: { select: { name: true, email: true } } },
            },
          },
        },
      },
    });
  });

  // Notify candidate and interviewers
  await dispatchNotification(prisma, deps, {
    companyId: actor.companyId,
    targets: [
      {
        name: application.candidate.fullName,
        email: application.candidate.email,
        mobileNumber: application.candidate.mobileNumber,
      },
      ...interviewers.map((i) => ({
        userId: i.user.id,
        employeeId: i.id,
        name: i.user.name,
        email: i.user.email,
        mobileNumber: i.user.mobileNumber,
      })),
    ],
    channel: NotificationChannel.EMAIL,
    eventType: 'INTERVIEW_SCHEDULED',
    referenceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    referenceId: created!.id,
    subject: `Interview Scheduled: ${application.vacancy.jobTitle} - ${input.interviewRound}`,
    bodyText: `Interview (${input.interviewRound}, ${input.interviewType}) is scheduled on ${input.interviewDate} from ${input.startTime} to ${input.endTime} IST.`,
  });

  return created!;
}

export async function updateInterview(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  interviewId: string,
  input: {
    interviewRound?: string;
    interviewType?: InterviewType;
    interviewDate?: string;
    startTime?: string;
    endTime?: string;
    location?: string | null;
    meetingLink?: string | null;
    instructions?: string | null;
    interviewerEmployeeIds?: string[];
    status?: InterviewStatus;
    overrideOverlap?: boolean;
    overrideReason?: string;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.interview.findFirst({
    where: { id: interviewId, companyId: actor.companyId },
    include: {
      application: true,
      candidate: { select: { fullName: true, email: true, mobileNumber: true } },
      assignments: true,
    },
  });
  if (!existing) throw new NotFoundError('Interview not found', 'INTERVIEW_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.INTERVIEW_SCHEDULING,
    'EDIT',
    { branchId: existing.application.branchId, departmentId: existing.application.departmentId },
  );

  const nextDate = input.interviewDate ? parseCalendarDate(input.interviewDate) : existing.interviewDate;
  const nextStart = input.startTime ?? existing.startTime;
  const nextEnd = input.endTime ?? existing.endTime;
  if (nextEnd <= nextStart) {
    throw new ValidationError('endTime must be later than startTime', 'INVALID_TIME_RANGE');
  }

  const nextInterviewerIds = input.interviewerEmployeeIds
    ? Array.from(new Set(input.interviewerEmployeeIds))
    : existing.assignments.map((a) => a.interviewerEmployeeId);

  const updated = await prisma.$transaction(async (tx) => {
    if (
      (input.interviewDate || input.startTime || input.endTime || input.interviewerEmployeeIds) &&
      input.status !== InterviewStatus.CANCELLED &&
      input.status !== InterviewStatus.COMPLETED
    ) {
      await assertNoInterviewerOverlap(tx, {
        companyId: actor.companyId,
        interviewerEmployeeIds: nextInterviewerIds,
        interviewDate: nextDate,
        startTime: nextStart,
        endTime: nextEnd,
        excludeInterviewId: existing.id,
        overrideOverlap: input.overrideOverlap,
        overrideReason: input.overrideReason,
      });
    }

    if (input.interviewerEmployeeIds) {
      await tx.interviewAssignment.deleteMany({ where: { interviewId: existing.id } });
      await tx.interviewAssignment.createMany({
        data: nextInterviewerIds.map((empId, idx) => ({
          companyId: actor.companyId,
          interviewId: existing.id,
          interviewerEmployeeId: empId,
          isLead: idx === 0,
        })),
      });
    }

    const nextStatus =
      input.status ??
      (input.interviewDate || input.startTime || input.endTime
        ? InterviewStatus.RESCHEDULED
        : existing.status);

    const iv = await tx.interview.update({
      where: { id: existing.id },
      data: {
        ...(input.interviewRound !== undefined ? { interviewRound: input.interviewRound } : {}),
        ...(input.interviewType !== undefined ? { interviewType: input.interviewType } : {}),
        ...(input.interviewDate !== undefined ? { interviewDate: nextDate } : {}),
        ...(input.startTime !== undefined ? { startTime: nextStart } : {}),
        ...(input.endTime !== undefined ? { endTime: nextEnd } : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...(input.meetingLink !== undefined ? { meetingLink: input.meetingLink } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
        status: nextStatus,
        updatedById: actor.userId,
      },
      include: {
        assignments: {
          include: {
            interviewerEmployee: {
              select: { id: true, employeeCode: true, user: { select: { name: true, email: true } } },
            },
          },
        },
      },
    });

    if (nextStatus === InterviewStatus.COMPLETED) {
      await tx.jobApplication.update({
        where: { id: existing.applicationId },
        data: { currentStage: ApplicationStage.INTERVIEW_COMPLETED },
      });
      await tx.applicationStageHistory.create({
        data: {
          companyId: actor.companyId,
          applicationId: existing.applicationId,
          fromStage: existing.application.currentStage,
          toStage: ApplicationStage.INTERVIEW_COMPLETED,
          remarks: `Completed ${iv.interviewRound}`,
          changedById: actor.userId,
        },
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: `INTERVIEW_${nextStatus}`,
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: iv.id,
      metadata: { status: nextStatus },
      context,
    });

    return iv;
  });

  if (updated.status === InterviewStatus.RESCHEDULED || updated.status === InterviewStatus.CANCELLED) {
    await dispatchNotification(prisma, deps, {
      companyId: actor.companyId,
      targets: [
        {
          name: existing.candidate.fullName,
          email: existing.candidate.email,
          mobileNumber: existing.candidate.mobileNumber,
        },
      ],
      channel: NotificationChannel.EMAIL,
      eventType:
        updated.status === InterviewStatus.RESCHEDULED
          ? 'INTERVIEW_RESCHEDULED'
          : 'INTERVIEW_CANCELLED',
      referenceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      referenceId: updated.id,
      subject: `Interview ${updated.status}: ${updated.interviewRound}`,
      bodyText:
        updated.status === InterviewStatus.CANCELLED
          ? `Your interview for round "${updated.interviewRound}" has been cancelled.`
          : `Your interview for round "${updated.interviewRound}" was rescheduled to ${updated.startTime}-${updated.endTime} IST.`,
    });
  }

  return updated;
}

export async function listInterviews(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    page: number;
    limit: number;
    applicationId?: string;
    candidateId?: string;
    vacancyId?: string;
    interviewerEmployeeId?: string;
    status?: InterviewStatus;
    fromDate?: string;
    toDate?: string;
  },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const actorEmp = await prisma.employee.findFirst({
    where: { companyId: actor.companyId, userId: actor.userId },
    select: { id: true },
  });

  let restrictedToOwnAssignments = false;
  let branchScopeIds: string[] | null = null;
  let deptScopeIds: string[] | null = null;

  if (!hasFullCompanyAuthority(actor)) {
    try {
      const scope = await resolveRecruitmentReadScope(
        prisma,
        actor,
        RECRUITMENT_FEATURES.INTERVIEW_SCHEDULING,
      );
      branchScopeIds = scope.branchIds;
      deptScopeIds = scope.departmentIds;
    } catch {
      if (!actorEmp) {
        throw new ForbiddenError('Access denied to interviews', 'INTERVIEW_ACCESS_DENIED');
      }
      restrictedToOwnAssignments = true;
    }
  }

  const where: Prisma.InterviewWhereInput = {
    companyId: actor.companyId,
    ...(restrictedToOwnAssignments && actorEmp
      ? { assignments: { some: { interviewerEmployeeId: actorEmp.id } } }
      : {
          ...(branchScopeIds !== null || deptScopeIds !== null
            ? {
                application: {
                  ...(branchScopeIds !== null ? { branchId: { in: branchScopeIds } } : {}),
                  ...(deptScopeIds !== null ? { departmentId: { in: deptScopeIds } } : {}),
                },
              }
            : {}),
        }),
    ...(query.applicationId ? { applicationId: query.applicationId } : {}),
    ...(query.candidateId ? { candidateId: query.candidateId } : {}),
    ...(query.vacancyId ? { vacancyId: query.vacancyId } : {}),
    ...(query.interviewerEmployeeId
      ? { assignments: { some: { interviewerEmployeeId: query.interviewerEmployeeId } } }
      : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.fromDate || query.toDate
      ? {
          interviewDate: {
            ...(query.fromDate ? { gte: parseCalendarDate(query.fromDate) } : {}),
            ...(query.toDate ? { lte: parseCalendarDate(query.toDate) } : {}),
          },
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items] = await prisma.$transaction([
    prisma.interview.count({ where }),
    prisma.interview.findMany({
      where,
      include: {
        candidate: { select: { id: true, candidateCode: true, fullName: true } },
        vacancy: { select: { id: true, vacancyCode: true, jobTitle: true } },
        assignments: {
          include: {
            interviewerEmployee: {
              select: { id: true, employeeCode: true, user: { select: { name: true, email: true } } },
            },
          },
        },
      },
      orderBy: [{ interviewDate: 'asc' }, { startTime: 'asc' }],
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

export async function getInterviewById(
  prisma: PrismaClient,
  actor: AuthContext,
  interviewId: string,
) {
  const iv = await prisma.interview.findFirst({
    where: { id: interviewId, companyId: actor.companyId },
    include: {
      application: { select: { id: true, applicationCode: true, branchId: true, departmentId: true, currentStage: true } },
      candidate: { select: { id: true, candidateCode: true, fullName: true, qualification: true } },
      vacancy: { select: { id: true, vacancyCode: true, jobTitle: true } },
      assignments: {
        include: {
          interviewerEmployee: {
            select: { id: true, employeeCode: true, user: { select: { id: true, name: true, email: true } } },
          },
        },
      },
    },
  });
  if (!iv) throw new NotFoundError('Interview not found', 'INTERVIEW_NOT_FOUND');

  const isAssignedInterviewer = iv.assignments.some((a) => a.interviewerEmployee.user.id === actor.userId);
  if (!hasFullCompanyAuthority(actor) && !isAssignedInterviewer) {
    await assertRecruitmentFeaturePermission(
      prisma,
      actor,
      RECRUITMENT_FEATURES.INTERVIEW_SCHEDULING,
      'READ',
      { branchId: iv.application.branchId, departmentId: iv.application.departmentId },
    );
  }
  return iv;
}

export async function submitInterviewFeedback(
  prisma: PrismaClient,
  actor: AuthContext,
  interviewId: string,
  input: {
    communicationScore: number;
    technicalScore: number;
    experienceScore: number;
    suitabilityScore: number;
    scoringScaleMax: number;
    customCriteriaScores?: Record<string, unknown>;
    strengths?: string | null;
    areasOfConcern?: string | null;
    recommendation: InterviewRecommendation;
    remarks?: string | null;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const interview = await prisma.interview.findFirst({
    where: { id: interviewId, companyId: actor.companyId },
    include: { assignments: true },
  });
  if (!interview) throw new NotFoundError('Interview not found', 'INTERVIEW_NOT_FOUND');

  const actorEmp = await prisma.employee.findFirst({
    where: { companyId: actor.companyId, userId: actor.userId },
    select: { id: true },
  });
  if (!actorEmp) {
    throw new ForbiddenError('Only assigned interviewer employees can submit interview feedback', 'INTERVIEWER_REQUIRED');
  }

  const isAssigned = interview.assignments.some((a) => a.interviewerEmployeeId === actorEmp.id);
  if (!isAssigned) {
    throw new ForbiddenError(
      'You are not assigned as an interviewer for this interview',
      'NOT_ASSIGNED_INTERVIEWER',
    );
  }

  const existingFeedback = await prisma.interviewFeedback.findUnique({
    where: {
      interviewId_interviewerEmployeeId: {
        interviewId: interview.id,
        interviewerEmployeeId: actorEmp.id,
      },
    },
  });
  if (existingFeedback) {
    throw new ConflictError(
      'Feedback already submitted for this interview; use the amendment endpoint with a reason',
      'DUPLICATE_INTERVIEW_FEEDBACK',
    );
  }

  const overall = Number(
    (
      (input.communicationScore +
        input.technicalScore +
        input.experienceScore +
        input.suitabilityScore) /
      4
    ).toFixed(2),
  );

  return prisma.$transaction(async (tx) => {
    const fb = await tx.interviewFeedback.create({
      data: {
        companyId: actor.companyId,
        interviewId: interview.id,
        interviewerEmployeeId: actorEmp.id,
        communicationScore: input.communicationScore,
        technicalScore: input.technicalScore,
        experienceScore: input.experienceScore,
        suitabilityScore: input.suitabilityScore,
        overallScore: new Prisma.Decimal(overall),
        scoringScaleMax: input.scoringScaleMax,
        ...(input.customCriteriaScores
          ? { customCriteriaScores: input.customCriteriaScores as Prisma.InputJsonValue }
          : {}),
        strengths: input.strengths ?? null,
        areasOfConcern: input.areasOfConcern ?? null,
        recommendation: input.recommendation,
        remarks: input.remarks ?? null,
        isConfidential: true,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'INTERVIEW_FEEDBACK_SUBMITTED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: fb.id,
      metadata: {
        interviewId: interview.id,
        recommendation: fb.recommendation,
        overallScore: overall,
      },
      context,
    });

    return {
      ...fb,
      overallScore: Number(fb.overallScore),
    };
  });
}

export async function amendInterviewFeedback(
  prisma: PrismaClient,
  actor: AuthContext,
  interviewId: string,
  feedbackId: string,
  input: {
    communicationScore?: number;
    technicalScore?: number;
    experienceScore?: number;
    suitabilityScore?: number;
    strengths?: string | null;
    areasOfConcern?: string | null;
    recommendation?: InterviewRecommendation;
    remarks?: string | null;
    amendmentReason: string;
  },
  context?: RequestContext,
) {
  const existing = await prisma.interviewFeedback.findFirst({
    where: { id: feedbackId, interviewId, companyId: actor.companyId },
    include: {
      interviewerEmployee: { select: { userId: true } },
      interview: { include: { application: true } },
    },
  });
  if (!existing) throw new NotFoundError('Interview feedback not found', 'FEEDBACK_NOT_FOUND');

  if (existing.interviewerEmployee.userId !== actor.userId && !hasFullCompanyAuthority(actor)) {
    await assertRecruitmentFeaturePermission(
      prisma,
      actor,
      RECRUITMENT_FEATURES.INTERVIEW_FEEDBACK,
      'EDIT',
      { branchId: existing.interview.application.branchId, departmentId: existing.interview.application.departmentId },
    );
  }

  const c = input.communicationScore ?? existing.communicationScore;
  const t = input.technicalScore ?? existing.technicalScore;
  const e = input.experienceScore ?? existing.experienceScore;
  const s = input.suitabilityScore ?? existing.suitabilityScore;
  const nextOverall = Number(((c + t + e + s) / 4).toFixed(2));

  return prisma.$transaction(async (tx) => {
    const updated = await tx.interviewFeedback.update({
      where: { id: existing.id },
      data: {
        communicationScore: c,
        technicalScore: t,
        experienceScore: e,
        suitabilityScore: s,
        overallScore: new Prisma.Decimal(nextOverall),
        ...(input.strengths !== undefined ? { strengths: input.strengths } : {}),
        ...(input.areasOfConcern !== undefined ? { areasOfConcern: input.areasOfConcern } : {}),
        ...(input.recommendation !== undefined ? { recommendation: input.recommendation } : {}),
        ...(input.remarks !== undefined ? { remarks: input.remarks } : {}),
      },
    });

    await tx.interviewFeedbackHistory.create({
      data: {
        companyId: actor.companyId,
        feedbackId: existing.id,
        previousValues: {
          overallScore: Number(existing.overallScore),
          recommendation: existing.recommendation,
          remarks: existing.remarks,
        },
        newValues: {
          overallScore: nextOverall,
          recommendation: updated.recommendation,
          remarks: updated.remarks,
        },
        amendmentReason: input.amendmentReason,
        amendedById: actor.userId,
      },
    });

    return { ...updated, overallScore: Number(updated.overallScore) };
  });
}

export async function listInterviewFeedback(
  prisma: PrismaClient,
  actor: AuthContext,
  interviewId: string,
) {
  const interview = await prisma.interview.findFirst({
    where: { id: interviewId, companyId: actor.companyId },
    include: {
      application: true,
      assignments: { include: { interviewerEmployee: { select: { userId: true } } } },
    },
  });
  if (!interview) throw new NotFoundError('Interview not found', 'INTERVIEW_NOT_FOUND');

  if (!hasFullCompanyAuthority(actor)) {
    const isAssigned = interview.assignments.some(
      (a) => a.interviewerEmployee.userId === actor.userId,
    );
    if (!isAssigned) {
      await assertRecruitmentFeaturePermission(
        prisma,
        actor,
        RECRUITMENT_FEATURES.INTERVIEW_FEEDBACK,
        'READ',
        { branchId: interview.application.branchId, departmentId: interview.application.departmentId },
      );
    }
  }

  const items = await prisma.interviewFeedback.findMany({
    where: { interviewId: interview.id, companyId: actor.companyId },
    include: {
      interviewerEmployee: {
        select: { id: true, employeeCode: true, user: { select: { name: true, email: true } } },
      },
      history: { orderBy: { amendedAt: 'asc' } },
    },
    orderBy: { submittedAt: 'asc' },
  });

  return {
    items: items.map((f) => ({ ...f, overallScore: Number(f.overallScore) })),
  };
}
