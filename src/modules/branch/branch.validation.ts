import { BranchScheduleType } from '@prisma/client';
import { z } from 'zod';
import {
  emailSchema,
  gstNumberSchema,
  mobileSchema,
  permissionFlagsSchema,
  uuidSchema,
} from '../../utils/validation';
import { parseCalendarDate } from '../hr/hr.utils';
import { DEFAULT_BRANCH_TIMEZONE } from './branch.constants';

const calendarDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected date in YYYY-MM-DD format')
  .refine((val) => {
    try {
      parseCalendarDate(val);
      return true;
    } catch {
      return false;
    }
  }, 'Invalid calendar date');

const time24hSchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected 24-hour time in HH:MM format');

const booleanQuerySchema = z
  .enum(['true', 'false'])
  .optional()
  .transform((val) => (val === undefined ? undefined : val === 'true'));

const pinCodeSchema = z
  .string()
  .trim()
  .min(4, 'PIN code must be at least 4 characters')
  .max(12, 'PIN code must not exceed 12 characters');

const codeSchema = z
  .string()
  .trim()
  .min(2, 'Code must be at least 2 characters')
  .max(50, 'Code must not exceed 50 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Code can only contain letters, numbers, hyphens, and underscores')
  .transform((v) => v.toUpperCase());

export const createBranchSchema = z.object({
  name: z.string().trim().min(2, 'Branch name must be at least 2 characters').max(150),
  branchType: z.string().trim().min(2, 'Branch type must be at least 2 characters').max(80),
  addressLine1: z.string().trim().min(3, 'Address line 1 is required').max(250),
  addressLine2: z.string().trim().max(250).nullable().optional(),
  city: z.string().trim().min(2, 'City is required').max(100),
  state: z.string().trim().min(2, 'State is required').max(100),
  pinCode: pinCodeSchema,
  country: z.string().trim().min(2).max(100).default('India'),
  contactNumber: mobileSchema,
  alternateContactNumber: mobileSchema.nullable().optional(),
  email: emailSchema,
  centralHelplineNumber: mobileSchema.nullable().optional(),
  gstNumber: gstNumberSchema.nullable().optional(),
  clinicRegistrationNumber: z.string().trim().max(120).nullable().optional(),
  clinicLicenceNumber: z.string().trim().max(120).nullable().optional(),
  openingDate: calendarDateSchema.nullable().optional(),
  latitude: z.coerce.number().min(-90).max(90).nullable().optional(),
  longitude: z.coerce.number().min(-180).max(180).nullable().optional(),
  timezone: z.string().trim().min(2).max(80).default(DEFAULT_BRANCH_TIMEZONE),
});

export type CreateBranchInput = z.infer<typeof createBranchSchema>;

export const updateBranchSchema = z
  .object({
    name: z.string().trim().min(2).max(150).optional(),
    branchType: z.string().trim().min(2).max(80).optional(),
    addressLine1: z.string().trim().min(3).max(250).optional(),
    addressLine2: z.string().trim().max(250).nullable().optional(),
    city: z.string().trim().min(2).max(100).optional(),
    state: z.string().trim().min(2).max(100).optional(),
    pinCode: pinCodeSchema.optional(),
    country: z.string().trim().min(2).max(100).optional(),
    contactNumber: mobileSchema.optional(),
    alternateContactNumber: mobileSchema.nullable().optional(),
    email: emailSchema.optional(),
    centralHelplineNumber: mobileSchema.nullable().optional(),
    gstNumber: gstNumberSchema.nullable().optional(),
    clinicRegistrationNumber: z.string().trim().max(120).nullable().optional(),
    clinicLicenceNumber: z.string().trim().max(120).nullable().optional(),
    openingDate: calendarDateSchema.nullable().optional(),
    latitude: z.coerce.number().min(-90).max(90).nullable().optional(),
    longitude: z.coerce.number().min(-180).max(180).nullable().optional(),
    timezone: z.string().trim().min(2).max(80).optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateBranchInput = z.infer<typeof updateBranchSchema>;

export const toggleBranchStatusSchema = z.object({
  isActive: z.boolean(),
});

export const listBranchesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  city: z.string().trim().max(100).optional(),
  state: z.string().trim().max(100).optional(),
  branchType: z.string().trim().max(80).optional(),
  isActive: booleanQuerySchema,
  sortBy: z.enum(['branchCode', 'name', 'city', 'state', 'createdAt', 'openingDate']).default('branchCode'),
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
});

export type ListBranchesQuery = z.infer<typeof listBranchesQuerySchema>;

export const branchDashboardQuerySchema = z.object({
  date: calendarDateSchema.optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  expiringWithinDays: z.coerce.number().int().min(1).max(365).default(30),
});

export type BranchDashboardQuery = z.infer<typeof branchDashboardQuerySchema>;

export const operatingHourEntrySchema = z.object({
  scheduleType: z.nativeEnum(BranchScheduleType).default(BranchScheduleType.REGULAR),
  dayOfWeek: z.coerce.number().int().min(0).max(6).nullable().optional(),
  specificDate: calendarDateSchema.nullable().optional(),
  endDate: calendarDateSchema.nullable().optional(),
  periodNumber: z.coerce.number().int().min(1).max(10).default(1),
  isClosed: z.boolean().default(false),
  openTime: time24hSchema.nullable().optional(),
  closeTime: time24hSchema.nullable().optional(),
  breakStartTime: time24hSchema.nullable().optional(),
  breakEndTime: time24hSchema.nullable().optional(),
  timezone: z.string().trim().min(2).max(80).default(DEFAULT_BRANCH_TIMEZONE),
  notes: z.string().trim().max(500).nullable().optional(),
});

export type OperatingHourEntryInput = z.infer<typeof operatingHourEntrySchema>;

export const replaceOperatingHoursSchema = z.object({
  entries: z.array(operatingHourEntrySchema).min(1).max(100),
});

export const createHolidaySchema = z.object({
  branchId: uuidSchema.nullable().optional(),
  name: z.string().trim().min(2).max(150),
  holidayDate: calendarDateSchema,
  holidayType: z.string().trim().min(2).max(60).default('PUBLIC'),
  isOptional: z.boolean().default(false),
  description: z.string().trim().max(500).nullable().optional(),
});

export type CreateHolidayInput = z.infer<typeof createHolidaySchema>;

export const updateHolidaySchema = z
  .object({
    name: z.string().trim().min(2).max(150).optional(),
    holidayDate: calendarDateSchema.optional(),
    holidayType: z.string().trim().min(2).max(60).optional(),
    isOptional: z.boolean().optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateHolidayInput = z.infer<typeof updateHolidaySchema>;

export const listHolidaysQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  includeCompanyWide: booleanQuerySchema,
  isActive: booleanQuerySchema,
});

export const assignBranchManagerSchema = z.object({
  employeeId: uuidSchema,
  reason: z.string().trim().max(500).optional(),
});

export const removeBranchManagerSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

export const assignBranchEmployeesSchema = z.object({
  employeeIds: z.array(uuidSchema).min(1).max(200),
  isPrimary: z.boolean().default(false),
  assignmentStartDate: calendarDateSchema.optional(),
});

export const syncEmployeeBranchesSchema = z.object({
  branchIds: z.array(uuidSchema).min(1, 'At least one branchId is required'),
  primaryBranchId: uuidSchema.optional(),
  assignmentStartDate: calendarDateSchema.optional(),
});

export const setPrimaryBranchSchema = z.object({
  branchId: uuidSchema,
});

export const transferEmployeeBranchSchema = z.object({
  fromBranchId: uuidSchema.optional(),
  toBranchId: uuidSchema,
  effectiveDate: calendarDateSchema.optional(),
  makePrimary: z.boolean().default(true),
  transferReason: z.string().trim().min(3, 'Transfer reason is required').max(500),
  keepSourceBranch: z.boolean().default(false),
  skipApprovalWorkflow: z.boolean().optional(),
});

export type TransferEmployeeBranchInput = z.infer<typeof transferEmployeeBranchSchema>;

export const assignBranchDepartmentsSchema = z.object({
  departmentIds: z.array(uuidSchema).min(1).max(100),
});

export const toggleBranchDepartmentStatusSchema = z.object({
  isActive: z.boolean(),
});

export const branchPermissionEntrySchema = z
  .object({
    branchId: uuidSchema.optional(),
    departmentId: uuidSchema,
    moduleId: uuidSchema.optional(),
    moduleCode: codeSchema.optional(),
    featureId: uuidSchema.optional(),
    featureCode: codeSchema.optional(),
  })
  .and(permissionFlagsSchema)
  .refine((data) => Boolean(data.moduleId || data.moduleCode), {
    message: 'Either moduleId or moduleCode must be provided',
  });

export const setEmployeeBranchPermissionsSchema = z.object({
  branchId: uuidSchema,
  departmentRoles: z
    .array(
      z.object({
        departmentId: uuidSchema,
        roleIds: z.array(uuidSchema),
      }),
    )
    .optional(),
  permissions: z.array(branchPermissionEntrySchema).optional(),
});

export type SetEmployeeBranchPermissionsInput = z.infer<typeof setEmployeeBranchPermissionsSchema>;

export const uploadBranchDocumentSchema = z.object({
  documentName: z.string().trim().min(2).max(180),
  documentCategory: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .transform((v) => v.toUpperCase().replace(/\s+/g, '_')),
  documentNumber: z.string().trim().max(120).nullable().optional(),
  issueDate: calendarDateSchema.nullable().optional(),
  expiryDate: calendarDateSchema.nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

export type UploadBranchDocumentInput = z.infer<typeof uploadBranchDocumentSchema>;

export const updateBranchDocumentSchema = z
  .object({
    documentName: z.string().trim().min(2).max(180).optional(),
    documentCategory: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .transform((v) => v.toUpperCase().replace(/\s+/g, '_'))
      .optional(),
    documentNumber: z.string().trim().max(120).nullable().optional(),
    issueDate: calendarDateSchema.nullable().optional(),
    expiryDate: calendarDateSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateBranchDocumentInput = z.infer<typeof updateBranchDocumentSchema>;

export const listBranchDocumentsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  category: z.string().trim().max(80).optional(),
  expiryStatus: z.enum(['ACTIVE', 'EXPIRING_SOON', 'EXPIRED', 'NO_EXPIRY']).optional(),
  expiringWithinDays: z.coerce.number().int().min(1).max(365).default(30),
  search: z.string().trim().max(120).optional(),
  isActive: booleanQuerySchema,
});

export type ListBranchDocumentsQuery = z.infer<typeof listBranchDocumentsQuerySchema>;

export const downloadBranchDocumentQuerySchema = z.object({
  delivery: z.enum(['stream', 'url']).default('stream'),
  expiresInSeconds: z.coerce.number().int().min(30).max(3600).optional(),
});

export const createDesignationSchema = z.object({
  name: z.string().trim().min(2).max(120),
  code: codeSchema.optional(),
  description: z.string().trim().max(500).nullable().optional(),
  departmentId: uuidSchema.nullable().optional(),
});

export type CreateDesignationInput = z.infer<typeof createDesignationSchema>;

export const updateDesignationSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    code: codeSchema.nullable().optional(),
    description: z.string().trim().max(500).nullable().optional(),
    departmentId: uuidSchema.nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateDesignationInput = z.infer<typeof updateDesignationSchema>;

export const listDesignationsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(50),
  departmentId: uuidSchema.optional(),
  isActive: booleanQuerySchema,
  search: z.string().trim().max(120).optional(),
});

export type ListDesignationsQuery = z.infer<typeof listDesignationsQuerySchema>;

const consultationTypeSchema = z
  .string()
  .trim()
  .min(2)
  .max(60)
  .transform((v) => v.toUpperCase().replace(/[\s-]+/g, '_'));

const positiveMoneySchema = z.coerce
  .number()
  .finite()
  .min(0, 'Amount must be non-negative')
  .max(10_000_000)
  .transform((v) => Math.round(v * 100) / 100);

export const createConsultationFeeSchema = z.object({
  feeName: z.string().trim().min(2).max(150),
  branchId: uuidSchema.nullable().optional(),
  consultationType: consultationTypeSchema,
  amount: positiveMoneySchema,
  currency: z.string().trim().min(3).max(5).transform((v) => v.toUpperCase()).default('INR'),
  effectiveFrom: calendarDateSchema,
  effectiveTo: calendarDateSchema.nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

export type CreateConsultationFeeInput = z.infer<typeof createConsultationFeeSchema>;

export const updateConsultationFeeSchema = z
  .object({
    feeName: z.string().trim().min(2).max(150).optional(),
    branchId: uuidSchema.nullable().optional(),
    consultationType: consultationTypeSchema.optional(),
    amount: positiveMoneySchema.optional(),
    effectiveFrom: calendarDateSchema.optional(),
    effectiveTo: calendarDateSchema.nullable().optional(),
    isActive: z.boolean().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    changeReason: z.string().trim().max(500).optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateConsultationFeeInput = z.infer<typeof updateConsultationFeeSchema>;

export const listConsultationFeesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(50),
  branchId: uuidSchema.optional(),
  companyWideOnly: booleanQuerySchema,
  consultationType: consultationTypeSchema.optional(),
  isActive: booleanQuerySchema,
  search: z.string().trim().max(120).optional(),
});

export type ListConsultationFeesQuery = z.infer<typeof listConsultationFeesQuerySchema>;
