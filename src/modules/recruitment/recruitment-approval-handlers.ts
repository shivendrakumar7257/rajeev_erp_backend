import { ApplicationStage, OfferStatus, VacancyStatus } from '@prisma/client';
import { SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { registerApprovalSourceHandler } from '../workflow/approval.service';
import { finalizeApproveSelectionTx } from './application-interview.service';
import { finalizeApproveOfferTx, finalizeRejectOfferTx } from './offer-conversion.service';
import { finalizeApproveVacancyTx, finalizeRejectVacancyTx } from './vacancy.service';

let recruitmentHandlersRegistered = false;

export function registerRecruitmentApprovalHandlers(): void {
  if (recruitmentHandlersRegistered) return;
  recruitmentHandlersRegistered = true;

  // 1. Job Vacancy Approval
  registerApprovalSourceHandler(SYSTEM_MODULE_CODES.HR_RECRUITMENT, 'VACANCY_APPROVAL', {
    async validateAndNormalize(tx, { companyId, sourceRecordId }) {
      const vacancy = await tx.jobVacancy.findFirst({
        where: { id: sourceRecordId, companyId },
      });
      if (!vacancy) throw new NotFoundError('Job vacancy not found', 'VACANCY_NOT_FOUND');
      if (vacancy.status !== VacancyStatus.PENDING_APPROVAL && vacancy.status !== VacancyStatus.DRAFT) {
        throw new ValidationError(
          `Vacancy in status ${vacancy.status} cannot be submitted for approval`,
          'INVALID_VACANCY_STATUS',
        );
      }
      return {
        branchId: vacancy.branchId,
        departmentId: vacancy.departmentId,
        description: `Job Vacancy Approval: ${vacancy.vacancyCode} (${vacancy.jobTitle})`,
      };
    },
    async onApproved(tx, { companyId, actorUserId, sourceRecordId, context }) {
      await finalizeApproveVacancyTx(tx, {
        companyId,
        actorUserId,
        vacancyId: sourceRecordId,
        remarks: 'Approved via workflow engine',
        context,
      });
    },
    async onRejected(tx, { companyId, actorUserId, sourceRecordId, remarks, context }) {
      await finalizeRejectVacancyTx(tx, {
        companyId,
        actorUserId,
        vacancyId: sourceRecordId,
        remarks,
        context,
      });
    },
  });

  // 2. Candidate Selection Approval
  registerApprovalSourceHandler(SYSTEM_MODULE_CODES.HR_RECRUITMENT, 'CANDIDATE_SELECTION', {
    async validateAndNormalize(tx, { companyId, sourceRecordId }) {
      const app = await tx.jobApplication.findFirst({
        where: { id: sourceRecordId, companyId },
        include: { candidate: { select: { fullName: true } } },
      });
      if (!app) throw new NotFoundError('Job application not found', 'APPLICATION_NOT_FOUND');
      return {
        branchId: app.branchId,
        departmentId: app.departmentId,
        description: `Candidate Selection Approval: ${app.candidate.fullName} (${app.applicationCode})`,
      };
    },
    async onApproved(tx, { companyId, actorUserId, sourceRecordId, context }) {
      await finalizeApproveSelectionTx(tx, {
        companyId,
        actorUserId,
        applicationId: sourceRecordId,
        remarks: 'Candidate selection approved via workflow engine',
        context,
      });
    },
    async onRejected(tx, { sourceRecordId, actorUserId }) {
      await tx.jobApplication.update({
        where: { id: sourceRecordId },
        data: {
          currentStage: ApplicationStage.ON_HOLD,
          updatedById: actorUserId,
        },
      });
    },
  });

  // 3. Offer Letter Approval
  registerApprovalSourceHandler(SYSTEM_MODULE_CODES.HR_RECRUITMENT, 'OFFER_APPROVAL', {
    async validateAndNormalize(tx, { companyId, sourceRecordId }) {
      const offer = await tx.recruitmentOffer.findFirst({
        where: { id: sourceRecordId, companyId },
      });
      if (!offer) throw new NotFoundError('Offer letter not found', 'OFFER_NOT_FOUND');
      if (offer.status !== OfferStatus.PENDING_APPROVAL && offer.status !== OfferStatus.DRAFT) {
        throw new ValidationError(
          `Offer in status ${offer.status} cannot be submitted for approval`,
          'INVALID_OFFER_STATUS',
        );
      }
      return {
        branchId: offer.branchId,
        departmentId: offer.departmentId,
        description: `Offer Approval: ${offer.offerNumber} (${offer.designationTitle})`,
      };
    },
    async onApproved(tx, { companyId, actorUserId, sourceRecordId, context }) {
      await finalizeApproveOfferTx(tx, {
        companyId,
        actorUserId,
        offerId: sourceRecordId,
        remarks: 'Offer approved via workflow engine',
        context,
      });
    },
    async onRejected(tx, { companyId, actorUserId, sourceRecordId, remarks, context }) {
      await finalizeRejectOfferTx(tx, {
        companyId,
        actorUserId,
        offerId: sourceRecordId,
        remarks,
        context,
      });
    },
  });
}
