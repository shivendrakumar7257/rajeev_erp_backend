import PDFDocument from 'pdfkit';
import {
  ApplicationStage,
  NotificationChannel,
  OfferStatus,
  PayrollStatus,
  Prisma,
  PrismaClient,
  StorageDriver,
  UserRole,
  VacancyStatus,
} from '@prisma/client';
import { getEnv } from '../../config/env';
import { AuthContext } from '../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../services/audit.service';
import { EmailSender } from '../../services/email.service';
import { buildEmployeeWelcomeEmail } from '../../services/email-templates';
import {
  allocateNextEmployeeCode,
  toEmployeeSummary,
} from '../../services/employee.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import { buildEmployeeCredentialsSms, SmsSender } from '../../services/sms.service';
import { isProductionStorageMode, storageService } from '../../services/storage.service';
import { generateTemporaryPassword, hashPassword } from '../../utils/crypto';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { ALLOWED_DOCUMENT_MIME_TYPES, validateUploadedFileBuffer } from '../../utils/upload';
import { getEmployeeIdCard } from '../hr/employee/id-card.service';
import { ensureHrBootstrap } from '../hr/hr.bootstrap';
import { formatCalendarDate, parseCalendarDate } from '../hr/hr.utils';
import {
  approveApprovalRequest,
  submitApprovalRequest,
} from '../workflow/approval.service';
import { dispatchNotification } from '../workflow/notification-dispatcher.service';
import { findMatchingActiveWorkflow } from '../workflow/workflow.service';
import {
  allocateNextOfferNumber,
  assertRecruitmentFeaturePermission,
  RECRUITMENT_FEATURES,
  resolveRecruitmentReadScope,
} from './recruitment.shared';

export interface OfferPdfInput {
  company: { name: string; address: string; contactNumber: string; email: string };
  branch: { branchCode: string; name: string; city: string; state: string; addressLine1: string };
  department: { name: string };
  candidate: { candidateCode: string; fullName: string; email: string; mobileNumber: string; address: string | null };
  offer: {
    offerNumber: string;
    designationTitle: string;
    employmentType: string;
    proposedJoiningDate: string;
    offerExpiryDate: string;
    probationPeriodMonths: number;
    basicSalary: number;
    hra: number;
    allowances: number;
    grossSalary: number;
    proposedCtc: number;
    termsAndConditions: string;
    signatoryName: string;
    signatoryDesignation: string;
    headerNote?: string | null;
    footerNote?: string | null;
  };
}

export async function generateOfferLetterPdfBuffer(data: OfferPdfInput): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(18).font('Helvetica-Bold').text(data.company.name);
    doc.fontSize(9).font('Helvetica').text(`${data.company.address}`);
    doc.text(`Phone: ${data.company.contactNumber} | Email: ${data.company.email}`);
    doc.moveDown(0.8);

    doc.fontSize(14).font('Helvetica-Bold').text('OFFER OF EMPLOYMENT', { align: 'center' });
    doc.moveDown(0.5);

    doc.fontSize(10).font('Helvetica');
    doc.text(`Offer Reference: ${data.offer.offerNumber}`);
    doc.text(`Branch: ${data.branch.name} (${data.branch.branchCode}) - ${data.branch.city}, ${data.branch.state}`);
    doc.text(`Department: ${data.department.name}`);
    doc.moveDown(0.6);

    if (data.offer.headerNote) {
      doc.font('Helvetica-Oblique').text(data.offer.headerNote);
      doc.font('Helvetica').moveDown(0.5);
    }

    doc.text(`To: ${data.candidate.fullName} (${data.candidate.candidateCode})`);
    doc.text(`Email: ${data.candidate.email} | Mobile: ${data.candidate.mobileNumber}`);
    if (data.candidate.address) doc.text(`Address: ${data.candidate.address}`);
    doc.moveDown(0.8);

    doc.text(
      `We are pleased to offer you the position of ${data.offer.designationTitle} (${data.offer.employmentType}) at ${data.branch.name}, starting on or before ${data.offer.proposedJoiningDate}. This offer remains valid until ${data.offer.offerExpiryDate}.`,
    );
    doc.moveDown(0.6);

    doc.font('Helvetica-Bold').text('Compensation Summary (INR):');
    doc.font('Helvetica');
    doc.text(`- Basic Salary: INR ${data.offer.basicSalary.toFixed(2)} / month`);
    doc.text(`- HRA: INR ${data.offer.hra.toFixed(2)} / month`);
    doc.text(`- Allowances: INR ${data.offer.allowances.toFixed(2)} / month`);
    doc.text(`- Gross Monthly Salary: INR ${data.offer.grossSalary.toFixed(2)} / month`);
    doc.text(`- Proposed Annual CTC: INR ${data.offer.proposedCtc.toFixed(2)}`);
    doc.text(`- Probation Period: ${data.offer.probationPeriodMonths} month(s)`);
    doc.moveDown(0.8);

    doc.font('Helvetica-Bold').text('Terms and Conditions:');
    doc.font('Helvetica').text(data.offer.termsAndConditions);
    doc.moveDown(1.2);

    if (data.offer.footerNote) {
      doc.font('Helvetica-Oblique').text(data.offer.footerNote);
      doc.font('Helvetica').moveDown(0.8);
    }

    doc.text('Authorized Signatory:');
    doc.font('Helvetica-Bold').text(data.offer.signatoryName);
    doc.font('Helvetica').text(data.offer.signatoryDesignation);

    doc.end();
  });
}

// =========================================================
// OFFER TEMPLATES
// =========================================================

export async function createOfferTemplate(
  prisma: PrismaClient,
  actor: AuthContext,
  input: {
    name: string;
    code: string;
    employmentType?: any;
    termsAndConditions: string;
    headerNote?: string | null;
    footerNote?: string | null;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(prisma, actor, RECRUITMENT_FEATURES.OFFER, 'WRITE');

  try {
    const tpl = await prisma.offerTemplate.create({
      data: {
        companyId: actor.companyId,
        name: input.name,
        code: input.code,
        employmentType: input.employmentType ?? null,
        termsAndConditions: input.termsAndConditions,
        headerNote: input.headerNote ?? null,
        footerNote: input.footerNote ?? null,
        isActive: true,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
    });
    await recordAuditLog(prisma, {
      actorId: actor.userId,
      action: 'OFFER_TEMPLATE_CREATED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: tpl.id,
      metadata: { code: tpl.code, name: tpl.name },
      context,
    });
    return tpl;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new ConflictError('Offer template code already exists', 'DUPLICATE_OFFER_TEMPLATE');
    }
    throw err;
  }
}

export async function listOfferTemplates(prisma: PrismaClient, actor: AuthContext) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await assertRecruitmentFeaturePermission(prisma, actor, RECRUITMENT_FEATURES.OFFER, 'READ');
  return prisma.offerTemplate.findMany({
    where: { companyId: actor.companyId },
    orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
  });
}

// =========================================================
// OFFER MANAGEMENT
// =========================================================

function serializeOffer(o: any) {
  return {
    ...o,
    basicSalary: Number(o.basicSalary),
    hra: Number(o.hra),
    allowances: Number(o.allowances),
    grossSalary: Number(o.grossSalary),
    proposedCtc: Number(o.proposedCtc),
    proposedJoiningDate: formatCalendarDate(o.proposedJoiningDate),
    offerExpiryDate: formatCalendarDate(o.offerExpiryDate),
  };
}

export async function createOfferLetter(
  prisma: PrismaClient,
  actor: AuthContext,
  input: {
    applicationId: string;
    templateId?: string | null;
    designationId?: string | null;
    designationTitle?: string;
    branchId?: string;
    departmentId?: string;
    employmentType: any;
    proposedJoiningDate: string;
    offerExpiryDate: string;
    probationPeriodMonths: number;
    basicSalary: number;
    hra: number;
    allowances: number;
    proposedCtc?: number;
    termsAndConditions?: string;
    signatoryName: string;
    signatoryDesignation: string;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const app = await prisma.jobApplication.findFirst({
    where: { id: input.applicationId, companyId: actor.companyId },
    include: { vacancy: true, candidate: true },
  });
  if (!app) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    'WRITE',
    { branchId: app.branchId, departmentId: app.departmentId },
  );

  if (app.currentStage !== ApplicationStage.SELECTED) {
    throw new ValidationError(
      `Offer can only be created when application is SELECTED (current stage: ${app.currentStage})`,
      'CANDIDATE_NOT_SELECTED',
    );
  }

  let templateTerms = input.termsAndConditions;
  if (input.templateId) {
    const tpl = await prisma.offerTemplate.findFirst({
      where: { id: input.templateId, companyId: actor.companyId, isActive: true },
    });
    if (!tpl) throw new NotFoundError('Active offer template not found', 'OFFER_TEMPLATE_NOT_FOUND');
    templateTerms = templateTerms ?? tpl.termsAndConditions;
  }
  if (!templateTerms) {
    throw new ValidationError(
      'termsAndConditions or an active templateId is required (company templates must be configured)',
      'OFFER_TERMS_REQUIRED',
    );
  }

  const grossSalary = Number((input.basicSalary + input.hra + input.allowances).toFixed(2));
  const proposedCtc = input.proposedCtc ?? Number((grossSalary * 12).toFixed(2));

  return prisma.$transaction(async (tx) => {
    const existingActiveOffer = await tx.recruitmentOffer.findFirst({
      where: {
        applicationId: app.id,
        status: {
          in: [
            OfferStatus.DRAFT,
            OfferStatus.PENDING_APPROVAL,
            OfferStatus.APPROVED,
            OfferStatus.RELEASED,
            OfferStatus.ACCEPTED,
          ],
        },
      },
    });
    if (existingActiveOffer) {
      throw new ConflictError(
        `An active offer (${existingActiveOffer.offerNumber}) already exists for this application`,
        'DUPLICATE_ACTIVE_OFFER',
      );
    }

    const offerNumber = await allocateNextOfferNumber(tx, actor.companyId);
    const offer = await tx.recruitmentOffer.create({
      data: {
        companyId: actor.companyId,
        offerNumber,
        candidateId: app.candidateId,
        applicationId: app.id,
        vacancyId: app.vacancyId,
        branchId: input.branchId ?? app.proposedBranchId ?? app.branchId,
        departmentId: input.departmentId ?? app.proposedDepartmentId ?? app.departmentId,
        designationId: input.designationId ?? app.proposedDesignationId ?? app.vacancy.designationId,
        designationTitle:
          input.designationTitle ?? app.proposedDesignationTitle ?? app.vacancy.designationTitle,
        employmentType: input.employmentType,
        templateId: input.templateId ?? null,
        proposedJoiningDate: parseCalendarDate(input.proposedJoiningDate),
        offerExpiryDate: parseCalendarDate(input.offerExpiryDate),
        probationPeriodMonths: input.probationPeriodMonths,
        basicSalary: new Prisma.Decimal(input.basicSalary),
        hra: new Prisma.Decimal(input.hra),
        allowances: new Prisma.Decimal(input.allowances),
        grossSalary: new Prisma.Decimal(grossSalary),
        proposedCtc: new Prisma.Decimal(proposedCtc),
        termsAndConditions: templateTerms,
        signatoryName: input.signatoryName,
        signatoryDesignation: input.signatoryDesignation,
        status: OfferStatus.DRAFT,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'OFFER_DRAFT_CREATED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: offer.id,
      metadata: {
        offerNumber: offer.offerNumber,
        applicationId: app.id,
        grossSalary,
      },
      context,
    });

    return serializeOffer(offer);
  });
}

export async function updateDraftOffer(
  prisma: PrismaClient,
  actor: AuthContext,
  offerId: string,
  input: Record<string, any>,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.recruitmentOffer.findFirst({
    where: { id: offerId, companyId: actor.companyId },
  });
  if (!existing) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    'EDIT',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  if (existing.status !== OfferStatus.DRAFT) {
    throw new ValidationError(
      `Only DRAFT offers can be modified (released offers are immutable)`,
      'OFFER_IMMUTABLE',
    );
  }

  const nextBasic = input.basicSalary ?? Number(existing.basicSalary);
  const nextHra = input.hra ?? Number(existing.hra);
  const nextAllow = input.allowances ?? Number(existing.allowances);
  const nextGross = Number((nextBasic + nextHra + nextAllow).toFixed(2));
  const nextCtc = input.proposedCtc ?? Number(existing.proposedCtc);

  const updated = await prisma.recruitmentOffer.update({
    where: { id: existing.id },
    data: {
      ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
      ...(input.designationId !== undefined ? { designationId: input.designationId } : {}),
      ...(input.designationTitle !== undefined ? { designationTitle: input.designationTitle } : {}),
      ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      ...(input.employmentType !== undefined ? { employmentType: input.employmentType } : {}),
      ...(input.proposedJoiningDate !== undefined
        ? { proposedJoiningDate: parseCalendarDate(input.proposedJoiningDate) }
        : {}),
      ...(input.offerExpiryDate !== undefined
        ? { offerExpiryDate: parseCalendarDate(input.offerExpiryDate) }
        : {}),
      ...(input.probationPeriodMonths !== undefined
        ? { probationPeriodMonths: input.probationPeriodMonths }
        : {}),
      basicSalary: new Prisma.Decimal(nextBasic),
      hra: new Prisma.Decimal(nextHra),
      allowances: new Prisma.Decimal(nextAllow),
      grossSalary: new Prisma.Decimal(nextGross),
      proposedCtc: new Prisma.Decimal(nextCtc),
      ...(input.termsAndConditions !== undefined ? { termsAndConditions: input.termsAndConditions } : {}),
      ...(input.signatoryName !== undefined ? { signatoryName: input.signatoryName } : {}),
      ...(input.signatoryDesignation !== undefined
        ? { signatoryDesignation: input.signatoryDesignation }
        : {}),
      updatedById: actor.userId,
    },
  });

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'OFFER_DRAFT_UPDATED',
    entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    entityId: updated.id,
    metadata: { offerNumber: updated.offerNumber, changes: Object.keys(input) },
    context,
  });

  return serializeOffer(updated);
}

export async function finalizeApproveOfferTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    offerId: string;
    remarks?: string;
    context?: RequestContext;
  },
) {
  const offer = await tx.recruitmentOffer.findFirst({
    where: { id: params.offerId, companyId: params.companyId },
  });
  if (!offer) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  if (offer.status !== OfferStatus.PENDING_APPROVAL && offer.status !== OfferStatus.DRAFT) {
    throw new ValidationError(`Cannot approve offer in status ${offer.status}`, 'INVALID_OFFER_STATUS');
  }

  const updated = await tx.recruitmentOffer.update({
    where: { id: offer.id },
    data: {
      status: OfferStatus.APPROVED,
      approvedById: params.actorUserId,
      approvedAt: new Date(),
      updatedById: params.actorUserId,
    },
  });

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'OFFER_APPROVED',
    entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    entityId: offer.id,
    metadata: { offerNumber: offer.offerNumber, remarks: params.remarks ?? null },
    context: params.context,
  });

  return updated;
}

export async function finalizeRejectOfferTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    offerId: string;
    remarks: string;
    context?: RequestContext;
  },
) {
  const offer = await tx.recruitmentOffer.findFirst({
    where: { id: params.offerId, companyId: params.companyId },
  });
  if (!offer) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  const updated = await tx.recruitmentOffer.update({
    where: { id: offer.id },
    data: {
      status: OfferStatus.WITHDRAWN,
      responseRemarks: params.remarks,
      updatedById: params.actorUserId,
    },
  });

  await tx.jobApplication.update({
    where: { id: offer.applicationId },
    data: { currentStage: ApplicationStage.SELECTED },
  });

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'OFFER_REJECTED',
    entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    entityId: offer.id,
    metadata: { offerNumber: offer.offerNumber, remarks: params.remarks },
    context: params.context,
  });

  return updated;
}

export async function submitOfferForApproval(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  offerId: string,
  workflowId?: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.recruitmentOffer.findFirst({
    where: { id: offerId, companyId: actor.companyId },
    include: { candidate: true },
  });
  if (!existing) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    'WRITE',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  if (existing.status !== OfferStatus.DRAFT) {
    throw new ValidationError('Only DRAFT offers can be submitted for approval', 'INVALID_OFFER_STATUS');
  }

  await prisma.$transaction(async (tx) => {
    await tx.recruitmentOffer.update({
      where: { id: existing.id },
      data: { status: OfferStatus.PENDING_APPROVAL, updatedById: actor.userId },
    });
    await tx.jobApplication.update({
      where: { id: existing.applicationId },
      data: { currentStage: ApplicationStage.OFFER_PENDING_APPROVAL },
    });
    await tx.applicationStageHistory.create({
      data: {
        companyId: actor.companyId,
        applicationId: existing.applicationId,
        fromStage: ApplicationStage.SELECTED,
        toStage: ApplicationStage.OFFER_PENDING_APPROVAL,
        remarks: `Submitted offer ${existing.offerNumber} for approval`,
        changedById: actor.userId,
      },
    });
  });

  const wf = workflowId
    ? await prisma.workflow.findFirst({ where: { id: workflowId, companyId: actor.companyId, isActive: true } })
    : await findMatchingActiveWorkflow(prisma, {
        companyId: actor.companyId,
        applicableModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
        requestType: 'OFFER_APPROVAL',
        branchId: existing.branchId,
        departmentId: existing.departmentId,
      });

  let approval = null;
  if (wf) {
    approval = await submitApprovalRequest(
      prisma,
      deps,
      actor,
      {
        workflowId: wf.id,
        sourceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
        requestType: 'OFFER_APPROVAL',
        sourceRecordId: existing.id,
        branchId: existing.branchId,
        departmentId: existing.departmentId,
        description: `Offer Approval: ${existing.offerNumber} for ${existing.candidate.fullName}`,
        asDraft: false,
      },
      context,
    );
  }

  const refreshed = await prisma.recruitmentOffer.findUnique({ where: { id: existing.id } });
  return {
    offer: serializeOffer(refreshed!),
    ...(approval
      ? { approvalRequestId: approval.id, approvalRequestCode: approval.requestCode }
      : {}),
  };
}

export async function approveOfferDirect(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  offerId: string,
  remarks?: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.recruitmentOffer.findFirst({
    where: { id: offerId, companyId: actor.companyId },
  });
  if (!existing) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    'APPROVE',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  const activeApproval = await prisma.approvalRequest.findFirst({
    where: {
      companyId: actor.companyId,
      sourceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      requestType: 'OFFER_APPROVAL',
      sourceRecordId: existing.id,
      status: { in: ['PENDING', 'IN_PROGRESS', 'RETURNED_FOR_CORRECTION'] },
    },
    select: { id: true },
  });
  if (activeApproval) {
    await approveApprovalRequest(prisma, deps, actor, activeApproval.id, { remarks }, context);
    const refreshed = await prisma.recruitmentOffer.findUnique({ where: { id: existing.id } });
    return serializeOffer(refreshed!);
  }

  const updated = await prisma.$transaction((tx) =>
    finalizeApproveOfferTx(tx, {
      companyId: actor.companyId,
      actorUserId: actor.userId,
      offerId: existing.id,
      remarks,
      context,
    }),
  );

  return serializeOffer(updated);
}

export async function releaseOffer(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  offerId: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.recruitmentOffer.findFirst({
    where: { id: offerId, companyId: actor.companyId },
    include: {
      company: true,
      branch: true,
      department: true,
      candidate: true,
      template: true,
      application: true,
    },
  });
  if (!existing) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    'APPROVE',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  if (existing.status !== OfferStatus.APPROVED) {
    throw new ValidationError(
      `Offer must be APPROVED before release (current status: ${existing.status})`,
      'OFFER_NOT_APPROVED',
    );
  }

  const pdfBuffer = await generateOfferLetterPdfBuffer({
    company: existing.company,
    branch: existing.branch,
    department: existing.department,
    candidate: existing.candidate,
    offer: {
      offerNumber: existing.offerNumber,
      designationTitle: existing.designationTitle,
      employmentType: existing.employmentType,
      proposedJoiningDate: formatCalendarDate(existing.proposedJoiningDate),
      offerExpiryDate: formatCalendarDate(existing.offerExpiryDate),
      probationPeriodMonths: existing.probationPeriodMonths,
      basicSalary: Number(existing.basicSalary),
      hra: Number(existing.hra),
      allowances: Number(existing.allowances),
      grossSalary: Number(existing.grossSalary),
      proposedCtc: Number(existing.proposedCtc),
      termsAndConditions: existing.termsAndConditions,
      signatoryName: existing.signatoryName,
      signatoryDesignation: existing.signatoryDesignation,
      headerNote: existing.template?.headerNote ?? null,
      footerNote: existing.template?.footerNote ?? null,
    },
  });

  const stored = await storageService.uploadFile({
    folder: `recruitment/offers/${actor.companyId}/${existing.id}`,
    buffer: pdfBuffer,
    mimeType: 'application/pdf',
    extension: '.pdf',
    originalName: `${existing.offerNumber}.pdf`,
  });

  let updatedOffer;
  try {
    updatedOffer = await prisma.$transaction(async (tx) => {
      const versionCount = await tx.offerVersion.count({ where: { offerId: existing.id } });
      await tx.offerVersion.create({
        data: {
          companyId: actor.companyId,
          offerId: existing.id,
          versionNumber: versionCount + 1,
          snapshotPayload: serializeOffer(existing) as Prisma.InputJsonValue,
          pdfStorageKey: stored.key,
          pdfStorageDriver: stored.driver === 'S3' ? StorageDriver.S3 : StorageDriver.LOCAL,
          createdById: actor.userId,
        },
      });

      const updated = await tx.recruitmentOffer.update({
        where: { id: existing.id },
        data: {
          status: OfferStatus.RELEASED,
          pdfStorageKey: stored.key,
          pdfStorageDriver: stored.driver === 'S3' ? StorageDriver.S3 : StorageDriver.LOCAL,
          releasedAt: new Date(),
          updatedById: actor.userId,
        },
      });

      await tx.jobApplication.update({
        where: { id: existing.applicationId },
        data: { currentStage: ApplicationStage.OFFER_RELEASED },
      });

      await tx.applicationStageHistory.create({
        data: {
          companyId: actor.companyId,
          applicationId: existing.applicationId,
          fromStage: existing.application.currentStage,
          toStage: ApplicationStage.OFFER_RELEASED,
          remarks: `Offer letter ${existing.offerNumber} released`,
          changedById: actor.userId,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'OFFER_RELEASED',
        entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
        entityId: existing.id,
        metadata: { offerNumber: existing.offerNumber, storageKey: stored.key },
        context,
      });

      return updated;
    });
  } catch (err) {
    await storageService.deleteFile(stored.key, stored.driver).catch(() => undefined);
    throw err;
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
    eventType: 'OFFER_LETTER_RELEASED',
    referenceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    referenceId: existing.id,
    subject: `Offer Letter: ${existing.offerNumber} - ${existing.designationTitle}`,
    bodyText: `Dear ${existing.candidate.fullName}, please find your formal offer letter (${existing.offerNumber}) for the role of ${existing.designationTitle} at ${existing.branch.name}. Valid until ${formatCalendarDate(existing.offerExpiryDate)}.`,
  });

  return serializeOffer(updatedOffer);
}

export async function recordOfferResponse(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  actor: AuthContext,
  offerId: string,
  outcome: 'ACCEPTED' | 'DECLINED',
  remarks?: string,
  file?: Express.Multer.File,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const existing = await prisma.recruitmentOffer.findFirst({
    where: { id: offerId, companyId: actor.companyId },
    include: { candidate: true, application: true, vacancy: true },
  });
  if (!existing) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    'EDIT',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  if (existing.status !== OfferStatus.RELEASED) {
    throw new ValidationError(
      `Offer must be in RELEASED status to record candidate response (current: ${existing.status})`,
      'OFFER_NOT_RELEASED',
    );
  }

  let storedProof: { key: string; driver: StorageDriver } | null = null;
  if (file) {
    const validated = validateUploadedFileBuffer(file, ALLOWED_DOCUMENT_MIME_TYPES, 'offer acceptance document');
    const uploaded = await storageService.uploadFile({
      folder: `recruitment/offers/${actor.companyId}/${existing.id}/acceptance`,
      buffer: file.buffer,
      mimeType: validated.mimeType,
      extension: validated.extension,
      originalName: file.originalname,
    });
    storedProof = {
      key: uploaded.key,
      driver: uploaded.driver === 'S3' ? StorageDriver.S3 : StorageDriver.LOCAL,
    };
  }

  const nextOfferStatus = outcome === 'ACCEPTED' ? OfferStatus.ACCEPTED : OfferStatus.DECLINED;
  const nextAppStage =
    outcome === 'ACCEPTED' ? ApplicationStage.OFFER_ACCEPTED : ApplicationStage.OFFER_DECLINED;

  const updated = await prisma.$transaction(async (tx) => {
    const offer = await tx.recruitmentOffer.update({
      where: { id: existing.id },
      data: {
        status: nextOfferStatus,
        respondedAt: new Date(),
        responseRemarks: remarks ?? null,
        ...(storedProof
          ? { acceptanceDocKey: storedProof.key, acceptanceDocDriver: storedProof.driver }
          : {}),
        updatedById: actor.userId,
      },
    });

    await tx.jobApplication.update({
      where: { id: existing.applicationId },
      data: {
        currentStage: nextAppStage,
        ...(outcome === 'DECLINED' ? { isActive: false } : {}),
      },
    });

    await tx.applicationStageHistory.create({
      data: {
        companyId: actor.companyId,
        applicationId: existing.applicationId,
        fromStage: existing.application.currentStage,
        toStage: nextAppStage,
        remarks: remarks ?? `Candidate ${outcome.toLowerCase()} offer ${existing.offerNumber}`,
        changedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: outcome === 'ACCEPTED' ? 'OFFER_ACCEPTED' : 'OFFER_DECLINED',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: existing.id,
      metadata: { offerNumber: existing.offerNumber, outcome, remarks },
      context,
    });

    return offer;
  });

  if (existing.vacancy.recruitmentOwnerId) {
    const owner = await prisma.employee.findUnique({
      where: { id: existing.vacancy.recruitmentOwnerId },
      include: { user: { select: { id: true, name: true, email: true } } },
    });
    if (owner?.user) {
      await dispatchNotification(prisma, deps, {
        companyId: actor.companyId,
        targets: [
          { userId: owner.user.id, employeeId: owner.id, name: owner.user.name, email: owner.user.email },
        ],
        channel: NotificationChannel.EMAIL,
        eventType: outcome === 'ACCEPTED' ? 'OFFER_ACCEPTED' : 'OFFER_DECLINED',
        referenceModule: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
        referenceId: existing.id,
        subject: `Offer ${outcome}: ${existing.offerNumber}`,
        bodyText: `Candidate ${existing.candidate.fullName} has ${outcome.toLowerCase()} offer ${existing.offerNumber}.`,
      });
    }
  }

  return serializeOffer(updated);
}

export async function withdrawOffer(
  prisma: PrismaClient,
  actor: AuthContext,
  offerId: string,
  remarks?: string,
  context?: RequestContext,
) {
  const existing = await prisma.recruitmentOffer.findFirst({
    where: { id: offerId, companyId: actor.companyId },
  });
  if (!existing) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    'EDIT',
    { branchId: existing.branchId, departmentId: existing.departmentId },
  );

  if (existing.status === OfferStatus.ACCEPTED || existing.status === OfferStatus.WITHDRAWN) {
    throw new ValidationError(`Cannot withdraw offer in status ${existing.status}`, 'INVALID_OFFER_STATUS');
  }

  const updated = await prisma.recruitmentOffer.update({
    where: { id: existing.id },
    data: {
      status: OfferStatus.WITHDRAWN,
      responseRemarks: remarks ?? 'Offer withdrawn by HR',
      updatedById: actor.userId,
    },
  });

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'OFFER_WITHDRAWN',
    entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    entityId: existing.id,
    metadata: { offerNumber: existing.offerNumber, remarks },
    context,
  });

  return serializeOffer(updated);
}

export async function listOffers(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    page: number;
    limit: number;
    applicationId?: string;
    candidateId?: string;
    vacancyId?: string;
    branchId?: string;
    status?: OfferStatus;
  },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const scope = await resolveRecruitmentReadScope(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    query.branchId,
    undefined,
    'READ',
  );

  const where: Prisma.RecruitmentOfferWhereInput = {
    companyId: actor.companyId,
    ...(scope.branchIds !== null ? { branchId: { in: scope.branchIds } } : {}),
    ...(scope.departmentIds !== null ? { departmentId: { in: scope.departmentIds } } : {}),
    ...(query.applicationId ? { applicationId: query.applicationId } : {}),
    ...(query.candidateId ? { candidateId: query.candidateId } : {}),
    ...(query.vacancyId ? { vacancyId: query.vacancyId } : {}),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.status ? { status: query.status } : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items] = await prisma.$transaction([
    prisma.recruitmentOffer.count({ where }),
    prisma.recruitmentOffer.findMany({
      where,
      include: {
        candidate: { select: { id: true, candidateCode: true, fullName: true, email: true } },
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
        versions: { orderBy: { versionNumber: 'desc' } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: items.map(serializeOffer),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getOfferById(prisma: PrismaClient, actor: AuthContext, offerId: string) {
  const offer = await prisma.recruitmentOffer.findFirst({
    where: { id: offerId, companyId: actor.companyId },
    include: {
      candidate: true,
      branch: true,
      department: true,
      vacancy: { select: { id: true, vacancyCode: true, jobTitle: true } },
      versions: { orderBy: { versionNumber: 'desc' } },
    },
  });
  if (!offer) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    'READ',
    { branchId: offer.branchId, departmentId: offer.departmentId },
  );

  return serializeOffer(offer);
}

export async function downloadOfferPdf(prisma: PrismaClient, actor: AuthContext, offerId: string) {
  const offer = await prisma.recruitmentOffer.findFirst({
    where: { id: offerId, companyId: actor.companyId },
    include: { company: true, branch: true, department: true, candidate: true, template: true },
  });
  if (!offer) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.OFFER,
    'READ',
    { branchId: offer.branchId, departmentId: offer.departmentId },
  );

  if (offer.pdfStorageKey) {
    const driver = offer.pdfStorageDriver ?? StorageDriver.LOCAL;
    if (isProductionStorageMode() || driver === StorageDriver.S3) {
      const signedUrl = await storageService.getSignedUrl(
        offer.pdfStorageKey,
        { downloadFilename: `${offer.offerNumber}.pdf`, contentType: 'application/pdf', expiresInSeconds: 300 },
        driver,
      );
      return { mode: 'SIGNED_URL' as const, signedUrl, offerNumber: offer.offerNumber };
    }
    const storedFile = await storageService.getFile(offer.pdfStorageKey, driver);
    return { mode: 'BUFFER' as const, buffer: storedFile.buffer, offerNumber: offer.offerNumber };
  }

  // Generate on the fly if draft preview
  const buffer = await generateOfferLetterPdfBuffer({
    company: offer.company,
    branch: offer.branch,
    department: offer.department,
    candidate: offer.candidate,
    offer: {
      offerNumber: offer.offerNumber,
      designationTitle: offer.designationTitle,
      employmentType: offer.employmentType,
      proposedJoiningDate: formatCalendarDate(offer.proposedJoiningDate),
      offerExpiryDate: formatCalendarDate(offer.offerExpiryDate),
      probationPeriodMonths: offer.probationPeriodMonths,
      basicSalary: Number(offer.basicSalary),
      hra: Number(offer.hra),
      allowances: Number(offer.allowances),
      grossSalary: Number(offer.grossSalary),
      proposedCtc: Number(offer.proposedCtc),
      termsAndConditions: offer.termsAndConditions,
      signatoryName: offer.signatoryName,
      signatoryDesignation: offer.signatoryDesignation,
      headerNote: offer.template?.headerNote ?? null,
      footerNote: offer.template?.footerNote ?? null,
    },
  });
  return { mode: 'BUFFER' as const, buffer, offerNumber: offer.offerNumber };
}

// =========================================================
// CANDIDATE-TO-EMPLOYEE CONVERSION (SECTION 6.10)
// =========================================================

export async function convertApplicationToEmployee(
  prisma: PrismaClient,
  deps: { emailSender: EmailSender; smsSender: SmsSender },
  actor: AuthContext,
  applicationId: string,
  input: {
    address?: string;
    bloodGroup: string;
    joiningDate?: string;
    branchId?: string;
    departmentId?: string;
    designationId?: string;
    designation?: string;
    initializeSalaryStructure: boolean;
    linkCandidateDocuments: boolean;
    roleIds?: string[];
    remarks?: string;
  },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await ensureHrBootstrap(prisma, actor.companyId);

  const app = await prisma.jobApplication.findFirst({
    where: { id: applicationId, companyId: actor.companyId },
    include: {
      candidate: { include: { documents: { where: { isActive: true } } } },
      vacancy: true,
      offers: { orderBy: { createdAt: 'desc' } },
      employeeLink: true,
    },
  });
  if (!app) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');

  await assertRecruitmentFeaturePermission(
    prisma,
    actor,
    RECRUITMENT_FEATURES.CONVERSION,
    'WRITE',
    { branchId: app.branchId, departmentId: app.departmentId },
  );

  // Prevent duplicate conversion
  if (app.employeeLink || app.currentStage === ApplicationStage.JOINED) {
    throw new ConflictError(
      'This application has already been converted into an employee account',
      'DUPLICATE_CONVERSION',
    );
  }

  const candidateAlreadyConverted = await prisma.candidateEmployeeLink.findFirst({
    where: {
      companyId: actor.companyId,
      candidateId: app.candidateId,
      employee: { user: { isActive: true } },
    },
  });
  if (candidateAlreadyConverted) {
    throw new ConflictError(
      'This candidate already has an active employee account in the company',
      'DUPLICATE_EMPLOYEE_ACCOUNT',
    );
  }

  const eligibleStages: ApplicationStage[] = [
    ApplicationStage.OFFER_ACCEPTED,
    ApplicationStage.JOINING_PENDING,
  ];
  if (!eligibleStages.includes(app.currentStage)) {
    throw new ValidationError(
      `Only candidates with accepted offer / joining pending can be converted to employees (current stage: ${app.currentStage})`,
      'INVALID_CONVERSION_STAGE',
    );
  }

  const acceptedOffer = app.offers.find((o) => o.status === OfferStatus.ACCEPTED);

  if (app.vacancy.filledPositions >= app.vacancy.openPositions) {
    throw new ConflictError(
      `Vacancy ${app.vacancy.vacancyCode} has already reached its open position limit (${app.vacancy.openPositions})`,
      'VACANCY_POSITION_LIMIT_EXCEEDED',
    );
  }

  const effectiveAddress = input.address ?? app.candidate.address;
  if (!effectiveAddress || effectiveAddress.trim().length < 5) {
    throw new ValidationError(
      'Candidate address (at least 5 characters) is required before converting to an employee',
      'ADDRESS_REQUIRED_FOR_CONVERSION',
    );
  }

  const targetBranchId =
    input.branchId ?? acceptedOffer?.branchId ?? app.proposedBranchId ?? app.branchId;
  const targetDepartmentId =
    input.departmentId ?? acceptedOffer?.departmentId ?? app.proposedDepartmentId ?? app.departmentId;
  const targetDesignationId =
    input.designationId ?? acceptedOffer?.designationId ?? app.proposedDesignationId ?? app.vacancy.designationId;
  const targetDesignationTitle =
    input.designation ??
    acceptedOffer?.designationTitle ??
    app.proposedDesignationTitle ??
    app.vacancy.designationTitle;
  const effectiveJoiningDate = input.joiningDate
    ? parseCalendarDate(input.joiningDate)
    : acceptedOffer?.proposedJoiningDate ?? app.expectedJoiningDate ?? new Date();

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);

  const txResult = await prisma.$transaction(async (tx) => {
    const [company, branch, dept] = await Promise.all([
      tx.company.findUnique({ where: { id: actor.companyId } }),
      tx.branch.findFirst({ where: { id: targetBranchId, companyId: actor.companyId, isActive: true } }),
      tx.department.findFirst({ where: { id: targetDepartmentId, companyId: actor.companyId, isActive: true } }),
    ]);
    if (!company) throw new NotFoundError('Company not found', 'COMPANY_NOT_FOUND');
    if (!branch) throw new NotFoundError('Active target branch not found', 'BRANCH_NOT_FOUND');
    if (!dept) throw new NotFoundError('Active target department not found', 'DEPARTMENT_NOT_FOUND');

    const duplicateUser = await tx.user.findFirst({
      where: {
        OR: [{ email: app.candidate.email }, { mobileNumber: app.candidate.mobileNumber }],
      },
      select: { id: true },
    });
    if (duplicateUser) {
      throw new ConflictError(
        'An ERP user account with this candidate email or mobile number already exists',
        'DUPLICATE_USER',
      );
    }

    const employeeCode = await allocateNextEmployeeCode(tx, actor.companyId);

    const user = await tx.user.create({
      data: {
        companyId: actor.companyId,
        role: UserRole.EMPLOYEE,
        name: app.candidate.fullName,
        email: app.candidate.email,
        mobileNumber: app.candidate.mobileNumber,
        address: effectiveAddress,
        passwordHash,
        mustChangePassword: true,
        mfaEnabled: false,
        isActive: true,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
    });

    const employee = await tx.employee.create({
      data: {
        companyId: actor.companyId,
        userId: user.id,
        departmentId: dept.id,
        employeeCode,
        ...(targetDesignationId ? { designationId: targetDesignationId } : {}),
        designation: targetDesignationTitle,
        bloodGroup: input.bloodGroup,
        joiningDate: effectiveJoiningDate,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
    });

    await tx.employeeDepartment.create({
      data: {
        companyId: actor.companyId,
        employeeId: employee.id,
        departmentId: dept.id,
        isPrimary: true,
        assignedById: actor.userId,
      },
    });

    await tx.employeeBranchAssignment.create({
      data: {
        companyId: actor.companyId,
        employeeId: employee.id,
        branchId: branch.id,
        isPrimary: true,
        assignmentStartDate: effectiveJoiningDate,
        status: 'ACTIVE',
        assignedById: actor.userId,
      },
    });

    if (input.roleIds && input.roleIds.length > 0) {
      const roles = await tx.role.findMany({
        where: { id: { in: input.roleIds }, companyId: actor.companyId, isActive: true },
        select: { id: true },
      });
      if (roles.length !== input.roleIds.length) {
        throw new NotFoundError('One or more explicitly authorized roles were not found', 'ROLE_NOT_FOUND');
      }
      for (const r of roles) {
        await tx.branchRoleAssignment.create({
          data: {
            companyId: actor.companyId,
            userId: user.id,
            branchId: branch.id,
            departmentId: dept.id,
            roleId: r.id,
            assignedById: actor.userId,
          },
        });
      }
    }

    // Initialize SalaryStructure if approved salary exists (without creating duplicates)
    if (input.initializeSalaryStructure && (acceptedOffer || app.proposedSalary)) {
      const basic = acceptedOffer ? acceptedOffer.basicSalary : app.proposedSalary!;
      const hra = acceptedOffer ? acceptedOffer.hra : new Prisma.Decimal(0);
      const allowances = acceptedOffer ? acceptedOffer.allowances : new Prisma.Decimal(0);
      const gross = acceptedOffer ? acceptedOffer.grossSalary : app.proposedSalary!;
      await tx.salaryStructure.create({
        data: {
          companyId: actor.companyId,
          employeeId: employee.id,
          basicSalary: basic,
          hra,
          allowances,
          grossSalary: gross,
          netSalary: gross,
          currency: 'INR',
          effectiveFrom: effectiveJoiningDate,
          notes: `Initialized from recruitment ${acceptedOffer ? `offer ${acceptedOffer.offerNumber}` : `application ${app.applicationCode}`}`,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });
    }

    // Link eligible non-confidential CandidateDocuments to EmployeeDocument reusing existing storage keys
    let linkedDocCount = 0;
    if (input.linkCandidateDocuments && app.candidate.documents.length > 0) {
      const fallbackCat = await tx.documentCategory.findFirst({
        where: { companyId: actor.companyId, isActive: true },
        orderBy: { createdAt: 'asc' },
      });
      if (fallbackCat) {
        for (const cDoc of app.candidate.documents) {
          if (cDoc.isConfidential) continue;
          await tx.employeeDocument.create({
            data: {
              companyId: actor.companyId,
              employeeId: employee.id,
              categoryId: fallbackCat.id,
              documentName: cDoc.documentName,
              description: `Linked from candidate profile (${cDoc.documentType})`,
              originalFileName: cDoc.originalFileName,
              fileType: cDoc.mimeType,
              fileExtension: `.${(cDoc.originalFileName.split('.').pop() ?? 'pdf').toLowerCase()}`,
              fileSize: cDoc.fileSize,
              storageKey: cDoc.storageKey,
              storageDriver: cDoc.storageDriver,
              uploadedById: actor.userId,
              updatedById: actor.userId,
            },
          });
          linkedDocCount += 1;
        }
      }
    }

    const link = await tx.candidateEmployeeLink.create({
      data: {
        companyId: actor.companyId,
        candidateId: app.candidateId,
        applicationId: app.id,
        employeeId: employee.id,
        convertedById: actor.userId,
      },
    });

    await tx.jobApplication.update({
      where: { id: app.id },
      data: {
        currentStage: ApplicationStage.JOINED,
        updatedById: actor.userId,
      },
    });

    await tx.applicationStageHistory.create({
      data: {
        companyId: actor.companyId,
        applicationId: app.id,
        fromStage: app.currentStage,
        toStage: ApplicationStage.JOINED,
        remarks: input.remarks ?? `Converted to employee ${employee.employeeCode}`,
        changedById: actor.userId,
      },
    });

    const nextFilled = app.vacancy.filledPositions + 1;
    await tx.jobVacancy.update({
      where: { id: app.vacancyId },
      data: {
        filledPositions: nextFilled,
        ...(nextFilled >= app.vacancy.openPositions ? { status: VacancyStatus.FILLED } : {}),
        updatedById: actor.userId,
      },
    });

    await tx.vacancyHistory.create({
      data: {
        companyId: actor.companyId,
        vacancyId: app.vacancyId,
        previousStatus: app.vacancy.status,
        newStatus: nextFilled >= app.vacancy.openPositions ? VacancyStatus.FILLED : app.vacancy.status,
        action: 'POSITION_FILLED',
        remarks: `Employee ${employee.employeeCode} joined (${nextFilled}/${app.vacancy.openPositions})`,
        actorUserId: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'CANDIDATE_CONVERTED_TO_EMPLOYEE',
      entityType: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
      entityId: link.id,
      metadata: {
        candidateId: app.candidateId,
        applicationId: app.id,
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        branchId: branch.id,
        departmentId: dept.id,
        linkedDocuments: linkedDocCount,
      },
      context,
    });

    const hydratedEmployee = await tx.employee.findUnique({
      where: { id: employee.id },
      include: {
        user: {
          include: {
            departmentRoles: { include: { role: true } },
          },
        },
        department: true,
        employeeDepartments: { include: { department: true } },
        branchAssignments: { where: { status: 'ACTIVE' }, include: { branch: true } },
      },
    });

    return {
      company,
      dept,
      employee: hydratedEmployee!,
      link,
      linkedDocCount,
    };
  });

  // POST-COMMIT ONLY: Generate Employee ID card and send credentials notifications!
  const env = getEnv();
  let emailSent = false;
  let smsSent = false;

  const welcomeEmail = buildEmployeeWelcomeEmail({
    appName: env.APP_NAME,
    companyName: txResult.company.name,
    employeeName: txResult.employee.user.name,
    employeeCode: txResult.employee.employeeCode,
    departmentName: txResult.dept.name,
    designation: txResult.employee.designation,
    email: txResult.employee.user.email,
    temporaryPassword,
    loginUrl: env.APP_LOGIN_URL,
  });

  try {
    await deps.emailSender.sendEmail(welcomeEmail);
    emailSent = true;
  } catch {
    emailSent = false;
  }

  try {
    await deps.smsSender.sendSms(
      txResult.employee.user.mobileNumber,
      buildEmployeeCredentialsSms({
        appName: env.APP_NAME,
        companyName: txResult.company.name,
        employeeName: txResult.employee.user.name,
        employeeCode: txResult.employee.employeeCode,
        email: txResult.employee.user.email,
        temporaryPassword,
      }),
    );
    smsSent = true;
  } catch {
    smsSent = false;
  }

  const idCard = await getEmployeeIdCard(prisma, actor, txResult.employee.id, context, {
    skipPermissionCheck: true,
  });

  return {
    employee: toEmployeeSummary(txResult.employee as any),
    link: txResult.link,
    idCard,
    linkedDocumentsCount: txResult.linkedDocCount,
    notifications: { emailSent, smsSent },
  };
}

// Preserve unused PayrollStatus check clean
export { PayrollStatus };
