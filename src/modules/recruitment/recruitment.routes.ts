import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../../middleware/auth.middleware';
import { getRequestContext } from '../../services/audit.service';
import { EmailSender } from '../../services/email.service';
import { SmsSender } from '../../services/sms.service';
import { ValidationError } from '../../utils/errors';
import { createDocumentFileUploadMiddleware } from '../../utils/upload';
import { parseWithSchema, uuidSchema } from '../../utils/validation';
import {
  amendInterviewFeedback,
  createJobApplication,
  getApplicationById,
  getApplicationHistory,
  getInterviewById,
  listApplications,
  listInterviewFeedback,
  listInterviews,
  rejectApplication,
  scheduleInterview,
  screenApplication,
  selectCandidate,
  submitInterviewFeedback,
  transitionApplicationStage,
  updateInterview,
} from './application-interview.service';
import {
  createCandidate,
  createCandidateSource,
  getCandidateById,
  getCandidateDocumentDownload,
  listCandidates,
  listCandidateSources,
  updateCandidate,
  uploadCandidateDocument,
} from './candidate.service';
import {
  approveOfferDirect,
  convertApplicationToEmployee,
  createOfferLetter,
  createOfferTemplate,
  downloadOfferPdf,
  getOfferById,
  listOffers,
  listOfferTemplates,
  recordOfferResponse,
  releaseOffer,
  submitOfferForApproval,
  updateDraftOffer,
  withdrawOffer,
} from './offer-conversion.service';
import {
  getRecruitmentAccessOverview,
  getRecruitmentDashboard,
} from './recruitment-dashboard.service';
import {
  amendInterviewFeedbackSchema,
  convertCandidateToEmployeeSchema,
  createApplicationSchema,
  createCandidateSchema,
  createCandidateSourceSchema,
  createOfferSchema,
  createOfferTemplateSchema,
  createVacancySchema,
  listApplicationsQuerySchema,
  listCandidatesQuerySchema,
  listInterviewsQuerySchema,
  listOffersQuerySchema,
  listVacanciesQuerySchema,
  offerResponseSchema,
  recruitmentDashboardQuerySchema,
  rejectApplicationSchema,
  scheduleInterviewSchema,
  screenApplicationSchema,
  selectCandidateSchema,
  submitInterviewFeedbackSchema,
  submitVacancyApprovalSchema,
  updateApplicationStageSchema,
  updateCandidateSchema,
  updateInterviewSchema,
  updateOfferSchema,
  updateVacancySchema,
  uploadCandidateDocumentSchema,
  vacancyStatusTransitionSchema,
} from './recruitment.validation';
import {
  createVacancy,
  getVacancyById,
  listVacancies,
  submitVacancyForApproval,
  transitionVacancyStatus,
  updateVacancy,
} from './vacancy.service';

export function createRecruitmentRouter(
  prisma: PrismaClient,
  emailSender: EmailSender,
  smsSender: SmsSender,
): Router {
  const router = Router();
  const uploadDoc = createDocumentFileUploadMiddleware();
  router.use(requireAuth(prisma));

  // Dashboard & Access Matrix
  router.get('/dashboard', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(recruitmentDashboardQuerySchema, req.query);
      const dashboard = await getRecruitmentDashboard(prisma, req.auth!, query);
      res.json({ dashboard });
    } catch (error) {
      next(error);
    }
  });

  router.get('/access-overview', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await getRecruitmentAccessOverview(prisma, req.auth!);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Vacancies
  router.get('/vacancies', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listVacanciesQuerySchema, req.query);
      const result = await listVacancies(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/vacancies', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createVacancySchema, req.body);
      const vacancy = await createVacancy(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ vacancy });
    } catch (error) {
      next(error);
    }
  });

  router.get('/vacancies/:vacancyId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const vacancyId = parseWithSchema(uuidSchema, req.params.vacancyId);
      const vacancy = await getVacancyById(prisma, req.auth!, vacancyId);
      res.json({ vacancy });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/vacancies/:vacancyId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const vacancyId = parseWithSchema(uuidSchema, req.params.vacancyId);
      const input = parseWithSchema(updateVacancySchema, req.body);
      const vacancy = await updateVacancy(prisma, req.auth!, vacancyId, input, getRequestContext(req));
      res.json({ vacancy });
    } catch (error) {
      next(error);
    }
  });

  router.post('/vacancies/:vacancyId/submit', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const vacancyId = parseWithSchema(uuidSchema, req.params.vacancyId);
      const input = parseWithSchema(submitVacancyApprovalSchema, req.body ?? {});
      const result = await submitVacancyForApproval(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        vacancyId,
        input,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/vacancies/:vacancyId/status', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const vacancyId = parseWithSchema(uuidSchema, req.params.vacancyId);
      const input = parseWithSchema(vacancyStatusTransitionSchema, req.body);
      const vacancy = await transitionVacancyStatus(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        vacancyId,
        input,
        getRequestContext(req),
      );
      res.json({ vacancy });
    } catch (error) {
      next(error);
    }
  });

  // Candidate Sources & Candidates
  router.get('/candidate-sources', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const items = await listCandidateSources(prisma, req.auth!);
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.post('/candidate-sources', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createCandidateSourceSchema, req.body);
      const source = await createCandidateSource(prisma, req.auth!, input);
      res.status(201).json({ source });
    } catch (error) {
      next(error);
    }
  });

  router.get('/candidates', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listCandidatesQuerySchema, req.query);
      const result = await listCandidates(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/candidates', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createCandidateSchema, req.body);
      const result = await createCandidate(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/candidates/:candidateId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const candidateId = parseWithSchema(uuidSchema, req.params.candidateId);
      const result = await getCandidateById(prisma, req.auth!, candidateId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/candidates/:candidateId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const candidateId = parseWithSchema(uuidSchema, req.params.candidateId);
      const input = parseWithSchema(updateCandidateSchema, req.body);
      const candidate = await updateCandidate(prisma, req.auth!, candidateId, input, getRequestContext(req));
      res.json({ candidate });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/candidates/:candidateId/documents',
    uploadDoc,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const candidateId = parseWithSchema(uuidSchema, req.params.candidateId);
        if (!req.file) {
          throw new ValidationError('Document file is required', 'FILE_REQUIRED');
        }
        const input = parseWithSchema(uploadCandidateDocumentSchema, req.body ?? {});
        const document = await uploadCandidateDocument(
          prisma,
          req.auth!,
          candidateId,
          req.file,
          input,
          getRequestContext(req),
        );
        res.status(201).json({ document });
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/candidates/:candidateId/documents/:documentId/download',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const candidateId = parseWithSchema(uuidSchema, req.params.candidateId);
        const documentId = parseWithSchema(uuidSchema, req.params.documentId);
        const result = await getCandidateDocumentDownload(prisma, req.auth!, candidateId, documentId);
        if (result.mode === 'SIGNED_URL') {
          res.json({
            downloadUrl: result.signedUrl.url,
            expiresInSeconds: result.signedUrl.expiresInSeconds,
            document: result.document,
          });
          return;
        }
        res.setHeader('Content-Type', result.document.mimeType);
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${result.document.originalFileName.replace(/["\\\r\n]/g, '_')}"`,
        );
        res.send(result.buffer);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/candidates/:candidateId/applications', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const candidateId = parseWithSchema(uuidSchema, req.params.candidateId);
      const query = parseWithSchema(listApplicationsQuerySchema, { ...req.query, candidateId });
      const result = await listApplications(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Job Applications
  router.get('/applications', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listApplicationsQuerySchema, req.query);
      const result = await listApplications(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/applications', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createApplicationSchema, req.body);
      const application = await createJobApplication(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ application });
    } catch (error) {
      next(error);
    }
  });

  router.get('/applications/:applicationId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const applicationId = parseWithSchema(uuidSchema, req.params.applicationId);
      const application = await getApplicationById(prisma, req.auth!, applicationId);
      res.json({ application });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/applications/:applicationId/stage', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const applicationId = parseWithSchema(uuidSchema, req.params.applicationId);
      const input = parseWithSchema(updateApplicationStageSchema, req.body);
      const application = await transitionApplicationStage(
        prisma,
        req.auth!,
        applicationId,
        input,
        getRequestContext(req),
      );
      res.json({ application });
    } catch (error) {
      next(error);
    }
  });

  router.post('/applications/:applicationId/screen', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const applicationId = parseWithSchema(uuidSchema, req.params.applicationId);
      const input = parseWithSchema(screenApplicationSchema, req.body);
      const application = await screenApplication(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        applicationId,
        input,
        getRequestContext(req),
      );
      res.json({ application });
    } catch (error) {
      next(error);
    }
  });

  router.post('/applications/:applicationId/select', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const applicationId = parseWithSchema(uuidSchema, req.params.applicationId);
      const input = parseWithSchema(selectCandidateSchema, req.body);
      const result = await selectCandidate(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        applicationId,
        input,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/applications/:applicationId/reject', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const applicationId = parseWithSchema(uuidSchema, req.params.applicationId);
      const { remarks } = parseWithSchema(rejectApplicationSchema, req.body);
      const application = await rejectApplication(
        prisma,
        req.auth!,
        applicationId,
        remarks,
        getRequestContext(req),
      );
      res.json({ application });
    } catch (error) {
      next(error);
    }
  });

  router.get('/applications/:applicationId/history', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const applicationId = parseWithSchema(uuidSchema, req.params.applicationId);
      const history = await getApplicationHistory(prisma, req.auth!, applicationId);
      res.json(history);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/applications/:applicationId/convert-to-employee',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const applicationId = parseWithSchema(uuidSchema, req.params.applicationId);
        const input = parseWithSchema(convertCandidateToEmployeeSchema, req.body ?? {});
        const result = await convertApplicationToEmployee(
          prisma,
          { emailSender, smsSender },
          req.auth!,
          applicationId,
          input,
          getRequestContext(req),
        );
        res.status(201).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  // Interviews & Feedback
  router.get('/interviews', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listInterviewsQuerySchema, req.query);
      const result = await listInterviews(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/interviews', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(scheduleInterviewSchema, req.body);
      const interview = await scheduleInterview(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ interview });
    } catch (error) {
      next(error);
    }
  });

  router.get('/interviews/:interviewId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const interviewId = parseWithSchema(uuidSchema, req.params.interviewId);
      const interview = await getInterviewById(prisma, req.auth!, interviewId);
      res.json({ interview });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/interviews/:interviewId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const interviewId = parseWithSchema(uuidSchema, req.params.interviewId);
      const input = parseWithSchema(updateInterviewSchema, req.body);
      const interview = await updateInterview(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        interviewId,
        input,
        getRequestContext(req),
      );
      res.json({ interview });
    } catch (error) {
      next(error);
    }
  });

  router.post('/interviews/:interviewId/feedback', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const interviewId = parseWithSchema(uuidSchema, req.params.interviewId);
      const input = parseWithSchema(submitInterviewFeedbackSchema, req.body);
      const feedback = await submitInterviewFeedback(
        prisma,
        req.auth!,
        interviewId,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ feedback });
    } catch (error) {
      next(error);
    }
  });

  router.patch(
    '/interviews/:interviewId/feedback/:feedbackId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const interviewId = parseWithSchema(uuidSchema, req.params.interviewId);
        const feedbackId = parseWithSchema(uuidSchema, req.params.feedbackId);
        const input = parseWithSchema(amendInterviewFeedbackSchema, req.body);
        const feedback = await amendInterviewFeedback(
          prisma,
          req.auth!,
          interviewId,
          feedbackId,
          input,
          getRequestContext(req),
        );
        res.json({ feedback });
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/interviews/:interviewId/feedback', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const interviewId = parseWithSchema(uuidSchema, req.params.interviewId);
      const result = await listInterviewFeedback(prisma, req.auth!, interviewId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Offer Templates & Offer Letters
  router.get('/offer-templates', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const items = await listOfferTemplates(prisma, req.auth!);
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.post('/offer-templates', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createOfferTemplateSchema, req.body);
      const template = await createOfferTemplate(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ template });
    } catch (error) {
      next(error);
    }
  });

  router.get('/offers', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listOffersQuerySchema, req.query);
      const result = await listOffers(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/offers', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createOfferSchema, req.body);
      const offer = await createOfferLetter(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ offer });
    } catch (error) {
      next(error);
    }
  });

  router.get('/offers/:offerId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const offerId = parseWithSchema(uuidSchema, req.params.offerId);
      const offer = await getOfferById(prisma, req.auth!, offerId);
      res.json({ offer });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/offers/:offerId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const offerId = parseWithSchema(uuidSchema, req.params.offerId);
      const input = parseWithSchema(updateOfferSchema, req.body);
      const offer = await updateDraftOffer(prisma, req.auth!, offerId, input, getRequestContext(req));
      res.json({ offer });
    } catch (error) {
      next(error);
    }
  });

  router.post('/offers/:offerId/submit', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const offerId = parseWithSchema(uuidSchema, req.params.offerId);
      const workflowId =
        typeof req.body?.workflowId === 'string'
          ? parseWithSchema(uuidSchema, req.body.workflowId)
          : undefined;
      const result = await submitOfferForApproval(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        offerId,
        workflowId,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/offers/:offerId/approve', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const offerId = parseWithSchema(uuidSchema, req.params.offerId);
      const remarks = typeof req.body?.remarks === 'string' ? req.body.remarks : undefined;
      const offer = await approveOfferDirect(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        offerId,
        remarks,
        getRequestContext(req),
      );
      res.json({ offer });
    } catch (error) {
      next(error);
    }
  });

  router.post('/offers/:offerId/release', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const offerId = parseWithSchema(uuidSchema, req.params.offerId);
      const offer = await releaseOffer(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        offerId,
        getRequestContext(req),
      );
      res.json({ offer });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/offers/:offerId/accept',
    uploadDoc,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const offerId = parseWithSchema(uuidSchema, req.params.offerId);
        const { remarks } = parseWithSchema(offerResponseSchema, req.body ?? {});
        const offer = await recordOfferResponse(
          prisma,
          { emailSender, smsSender },
          req.auth!,
          offerId,
          'ACCEPTED',
          remarks,
          req.file,
          getRequestContext(req),
        );
        res.json({ offer });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/offers/:offerId/decline', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const offerId = parseWithSchema(uuidSchema, req.params.offerId);
      const { remarks } = parseWithSchema(offerResponseSchema, req.body ?? {});
      const offer = await recordOfferResponse(
        prisma,
        { emailSender, smsSender },
        req.auth!,
        offerId,
        'DECLINED',
        remarks,
        undefined,
        getRequestContext(req),
      );
      res.json({ offer });
    } catch (error) {
      next(error);
    }
  });

  router.post('/offers/:offerId/withdraw', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const offerId = parseWithSchema(uuidSchema, req.params.offerId);
      const { remarks } = parseWithSchema(offerResponseSchema, req.body ?? {});
      const offer = await withdrawOffer(
        prisma,
        req.auth!,
        offerId,
        remarks,
        getRequestContext(req),
      );
      res.json({ offer });
    } catch (error) {
      next(error);
    }
  });

  router.get('/offers/:offerId/download', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const offerId = parseWithSchema(uuidSchema, req.params.offerId);
      const result = await downloadOfferPdf(prisma, req.auth!, offerId);
      if (result.mode === 'SIGNED_URL') {
        res.json({
          downloadUrl: result.signedUrl.url,
          expiresInSeconds: result.signedUrl.expiresInSeconds,
          offerNumber: result.offerNumber,
        });
        return;
      }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${result.offerNumber}.pdf"`);
      res.send(result.buffer);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
