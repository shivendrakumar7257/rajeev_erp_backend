import {
  ApplicationStage,
  CandidateDocumentType,
  EmploymentType,
  InterviewRecommendation,
  InterviewStatus,
  InterviewType,
  OfferStatus,
  VacancyStatus,
} from '@prisma/client';
import { z } from 'zod';
import {
  bloodGroupSchema,
  emailSchema,
  mobileSchema,
  uuidSchema,
} from '../../utils/validation';

const calendarDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected date in YYYY-MM-DD format');

const hhmmSchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected time in HH:MM 24-hour format');

const booleanQuerySchema = z.preprocess((val) => {
  if (val === 'true' || val === true) return true;
  if (val === 'false' || val === false) return false;
  return undefined;
}, z.boolean().optional());

export const recruitmentDashboardQuerySchema = z.object({
  branchId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  designationId: uuidSchema.optional(),
  vacancyId: uuidSchema.optional(),
  status: z.nativeEnum(ApplicationStage).optional(),
  startDate: calendarDateSchema.optional(),
  endDate: calendarDateSchema.optional(),
});

export const createVacancySchema = z
  .object({
    jobTitle: z.string().trim().min(2).max(150),
    designationId: uuidSchema.optional(),
    designationTitle: z.string().trim().min(2).max(120).optional(),
    departmentId: uuidSchema,
    branchId: uuidSchema,
    openPositions: z.coerce.number().int().min(1).max(500),
    employmentType: z.nativeEnum(EmploymentType).default(EmploymentType.FULL_TIME),
    minQualification: z.string().trim().min(2).max(200),
    requiredExperience: z.coerce.number().min(0).max(60),
    requiredSkills: z.array(z.string().trim().min(1).max(80)).min(1),
    jobDescription: z.string().trim().min(5).max(5000),
    responsibilities: z.string().trim().min(5).max(5000),
    minSalary: z.coerce.number().nonnegative().nullable().optional(),
    maxSalary: z.coerce.number().nonnegative().nullable().optional(),
    applicationDeadline: calendarDateSchema.nullable().optional(),
    expectedJoiningDate: calendarDateSchema.nullable().optional(),
    hiringManagerId: uuidSchema.nullable().optional(),
    recruitmentOwnerId: uuidSchema.nullable().optional(),
  })
  .refine(
    (d) =>
      d.minSalary === undefined ||
      d.minSalary === null ||
      d.maxSalary === undefined ||
      d.maxSalary === null ||
      d.maxSalary >= d.minSalary,
    { message: 'maxSalary must be greater than or equal to minSalary' },
  )
  .refine((d) => Boolean(d.designationId || d.designationTitle), {
    message: 'designationId or designationTitle is required',
  });

export type CreateVacancyInput = z.infer<typeof createVacancySchema>;

export const updateVacancySchema = z
  .object({
    jobTitle: z.string().trim().min(2).max(150).optional(),
    designationId: uuidSchema.nullable().optional(),
    designationTitle: z.string().trim().min(2).max(120).optional(),
    departmentId: uuidSchema.optional(),
    branchId: uuidSchema.optional(),
    openPositions: z.coerce.number().int().min(1).max(500).optional(),
    employmentType: z.nativeEnum(EmploymentType).optional(),
    minQualification: z.string().trim().min(2).max(200).optional(),
    requiredExperience: z.coerce.number().min(0).max(60).optional(),
    requiredSkills: z.array(z.string().trim().min(1).max(80)).min(1).optional(),
    jobDescription: z.string().trim().min(5).max(5000).optional(),
    responsibilities: z.string().trim().min(5).max(5000).optional(),
    minSalary: z.coerce.number().nonnegative().nullable().optional(),
    maxSalary: z.coerce.number().nonnegative().nullable().optional(),
    applicationDeadline: calendarDateSchema.nullable().optional(),
    expectedJoiningDate: calendarDateSchema.nullable().optional(),
    hiringManagerId: uuidSchema.nullable().optional(),
    recruitmentOwnerId: uuidSchema.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateVacancyInput = z.infer<typeof updateVacancySchema>;

export const listVacanciesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  branchId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  designationId: uuidSchema.optional(),
  status: z.nativeEnum(VacancyStatus).optional(),
});

export const vacancyStatusTransitionSchema = z.object({
  status: z.nativeEnum(VacancyStatus),
  remarks: z.string().trim().max(1000).optional(),
});

export const submitVacancyApprovalSchema = z.object({
  workflowId: uuidSchema.optional(),
  remarks: z.string().trim().max(1000).optional(),
});

export const createCandidateSourceSchema = z.object({
  name: z.string().trim().min(2).max(120),
  code: z
    .string()
    .trim()
    .min(2)
    .max(50)
    .regex(/^[A-Za-z0-9_-]+$/)
    .transform((v) => v.toUpperCase()),
  description: z.string().trim().max(500).optional(),
});

export const createCandidateSchema = z.object({
  fullName: z.string().trim().min(2).max(150),
  email: emailSchema,
  mobileNumber: mobileSchema,
  alternateContactNumber: z.string().trim().max(25).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  city: z.string().trim().max(100).nullable().optional(),
  state: z.string().trim().max(100).nullable().optional(),
  qualification: z.string().trim().max(150).nullable().optional(),
  specialization: z.string().trim().max(150).nullable().optional(),
  totalExperienceYears: z.coerce.number().min(0).max(60).nullable().optional(),
  currentCompany: z.string().trim().max(150).nullable().optional(),
  currentDesignation: z.string().trim().max(120).nullable().optional(),
  currentSalary: z.coerce.number().nonnegative().nullable().optional(),
  expectedSalary: z.coerce.number().nonnegative().nullable().optional(),
  noticePeriodDays: z.coerce.number().int().min(0).max(365).nullable().optional(),
  skills: z.array(z.string().trim().min(1).max(80)).optional(),
  sourceId: uuidSchema.nullable().optional(),
  sourceName: z.string().trim().max(100).nullable().optional(),
  consentGiven: z.boolean().default(true),
  retentionUntil: calendarDateSchema.nullable().optional(),
  duplicateReviewNotes: z.string().trim().max(500).nullable().optional(),
});

export type CreateCandidateInput = z.infer<typeof createCandidateSchema>;

export const updateCandidateSchema = createCandidateSchema.partial().extend({
  isArchived: z.boolean().optional(),
  duplicateFlagged: z.boolean().optional(),
});

export type UpdateCandidateInput = z.infer<typeof updateCandidateSchema>;

export const listCandidatesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  sourceId: uuidSchema.optional(),
  city: z.string().trim().max(100).optional(),
  isArchived: booleanQuerySchema,
  duplicateFlagged: booleanQuerySchema,
});

export const uploadCandidateDocumentSchema = z.object({
  documentType: z.nativeEnum(CandidateDocumentType).default(CandidateDocumentType.SUPPORTING_DOCUMENT),
  documentName: z.string().trim().min(2).max(150).optional(),
  isConfidential: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional(),
  retentionUntil: calendarDateSchema.optional(),
});

export const createApplicationSchema = z.object({
  candidateId: uuidSchema,
  vacancyId: uuidSchema,
  sourceId: uuidSchema.nullable().optional(),
  sourceName: z.string().trim().max(100).nullable().optional(),
  assignedRecruiterId: uuidSchema.nullable().optional(),
  remarks: z.string().trim().max(1000).optional(),
});

export const listApplicationsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  vacancyId: uuidSchema.optional(),
  candidateId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  stage: z.nativeEnum(ApplicationStage).optional(),
});

export const updateApplicationStageSchema = z.object({
  stage: z.nativeEnum(ApplicationStage),
  remarks: z.string().trim().max(1000).optional(),
});

export const screenApplicationSchema = z.object({
  outcome: z.enum(['SHORTLISTED', 'REJECTED', 'ON_HOLD']),
  screeningScore: z.coerce.number().int().min(0).max(100).optional(),
  screeningCriteria: z.record(z.any()).optional(),
  remarks: z.string().trim().min(2).max(1000),
});

export const selectCandidateSchema = z.object({
  remarks: z.string().trim().min(2).max(1000).optional(),
  proposedDesignationId: uuidSchema.nullable().optional(),
  proposedDesignationTitle: z.string().trim().min(2).max(120).optional(),
  proposedBranchId: uuidSchema.optional(),
  proposedDepartmentId: uuidSchema.optional(),
  proposedSalary: z.coerce.number().positive(),
  expectedJoiningDate: calendarDateSchema,
  submitForApproval: z.boolean().default(false),
  workflowId: uuidSchema.optional(),
});

export const rejectApplicationSchema = z.object({
  remarks: z.string().trim().min(2, 'Rejection remarks are required').max(1000),
});

export const scheduleInterviewSchema = z
  .object({
    applicationId: uuidSchema,
    interviewRound: z.string().trim().min(2).max(100),
    interviewType: z.nativeEnum(InterviewType),
    interviewDate: calendarDateSchema,
    startTime: hhmmSchema,
    endTime: hhmmSchema,
    location: z.string().trim().max(300).nullable().optional(),
    meetingLink: z.string().trim().max(500).nullable().optional(),
    instructions: z.string().trim().max(1500).nullable().optional(),
    interviewerEmployeeIds: z.array(uuidSchema).min(1, 'At least one interviewer is required'),
    leadInterviewerEmployeeId: uuidSchema.optional(),
    overrideOverlap: z.boolean().default(false),
    overrideReason: z.string().trim().max(500).optional(),
  })
  .refine((d) => d.endTime > d.startTime, {
    message: 'endTime must be later than startTime',
  });

export const updateInterviewSchema = z
  .object({
    interviewRound: z.string().trim().min(2).max(100).optional(),
    interviewType: z.nativeEnum(InterviewType).optional(),
    interviewDate: calendarDateSchema.optional(),
    startTime: hhmmSchema.optional(),
    endTime: hhmmSchema.optional(),
    location: z.string().trim().max(300).nullable().optional(),
    meetingLink: z.string().trim().max(500).nullable().optional(),
    instructions: z.string().trim().max(1500).nullable().optional(),
    interviewerEmployeeIds: z.array(uuidSchema).min(1).optional(),
    status: z.nativeEnum(InterviewStatus).optional(),
    overrideOverlap: z.boolean().optional(),
    overrideReason: z.string().trim().max(500).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided for update',
  });

export const listInterviewsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  applicationId: uuidSchema.optional(),
  candidateId: uuidSchema.optional(),
  vacancyId: uuidSchema.optional(),
  interviewerEmployeeId: uuidSchema.optional(),
  status: z.nativeEnum(InterviewStatus).optional(),
  fromDate: calendarDateSchema.optional(),
  toDate: calendarDateSchema.optional(),
});

export const submitInterviewFeedbackSchema = z.object({
  communicationScore: z.coerce.number().int().min(1).max(10),
  technicalScore: z.coerce.number().int().min(1).max(10),
  experienceScore: z.coerce.number().int().min(1).max(10),
  suitabilityScore: z.coerce.number().int().min(1).max(10),
  scoringScaleMax: z.coerce.number().int().min(5).max(10).default(5),
  customCriteriaScores: z.record(z.any()).optional(),
  strengths: z.string().trim().max(1500).nullable().optional(),
  areasOfConcern: z.string().trim().max(1500).nullable().optional(),
  recommendation: z.nativeEnum(InterviewRecommendation),
  remarks: z.string().trim().max(1500).nullable().optional(),
});

export const amendInterviewFeedbackSchema = submitInterviewFeedbackSchema.partial().extend({
  amendmentReason: z.string().trim().min(2, 'amendmentReason is required').max(500),
});

export const createOfferTemplateSchema = z.object({
  name: z.string().trim().min(2).max(150),
  code: z
    .string()
    .trim()
    .min(2)
    .max(50)
    .regex(/^[A-Za-z0-9_-]+$/)
    .transform((v) => v.toUpperCase()),
  employmentType: z.nativeEnum(EmploymentType).nullable().optional(),
  termsAndConditions: z.string().trim().min(10).max(10000),
  headerNote: z.string().trim().max(1000).nullable().optional(),
  footerNote: z.string().trim().max(1000).nullable().optional(),
});

export const createOfferSchema = z.object({
  applicationId: uuidSchema,
  templateId: uuidSchema.nullable().optional(),
  designationId: uuidSchema.nullable().optional(),
  designationTitle: z.string().trim().min(2).max(120).optional(),
  branchId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  employmentType: z.nativeEnum(EmploymentType).default(EmploymentType.FULL_TIME),
  proposedJoiningDate: calendarDateSchema,
  offerExpiryDate: calendarDateSchema,
  probationPeriodMonths: z.coerce.number().int().min(0).max(36).default(6),
  basicSalary: z.coerce.number().positive(),
  hra: z.coerce.number().nonnegative().default(0),
  allowances: z.coerce.number().nonnegative().default(0),
  proposedCtc: z.coerce.number().positive().optional(),
  termsAndConditions: z.string().trim().min(10).max(10000).optional(),
  signatoryName: z.string().trim().min(2).max(120),
  signatoryDesignation: z.string().trim().min(2).max(120),
});

export const updateOfferSchema = createOfferSchema
  .omit({ applicationId: true })
  .partial()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided for update',
  });

export const listOffersQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  applicationId: uuidSchema.optional(),
  candidateId: uuidSchema.optional(),
  vacancyId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  status: z.nativeEnum(OfferStatus).optional(),
});

export const offerResponseSchema = z.object({
  remarks: z.string().trim().max(1000).optional(),
});

export const convertCandidateToEmployeeSchema = z.object({
  address: z.string().trim().min(5).max(500).optional(),
  bloodGroup: bloodGroupSchema.default('O+'),
  joiningDate: calendarDateSchema.optional(),
  branchId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  designationId: uuidSchema.optional(),
  designation: z.string().trim().min(2).max(120).optional(),
  initializeSalaryStructure: z.boolean().default(true),
  linkCandidateDocuments: z.boolean().default(true),
  roleIds: z.array(uuidSchema).optional(),
  remarks: z.string().trim().max(500).optional(),
});
