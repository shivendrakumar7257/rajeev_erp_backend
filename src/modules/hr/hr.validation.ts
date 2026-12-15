import { AttendanceStatus, LeaveRequestStatus } from '@prisma/client';
import { z } from 'zod';
import { uuidSchema } from '../../utils/validation';
import { parseCalendarDate } from './hr.utils';

const calendarDateStringSchema = z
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

const isoTimestampSchema = z
  .string()
  .trim()
  .refine((val) => !Number.isNaN(new Date(val).getTime()), 'Invalid ISO timestamp')
  .transform((val) => new Date(val));

export const hrDashboardQuerySchema = z.object({
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  date: calendarDateStringSchema.optional(),
  recentLimit: z.coerce.number().int().positive().max(50).default(10),
});

export type HrDashboardQuery = z.infer<typeof hrDashboardQuerySchema>;

export const employeeScanQuerySchema = z.object({
  code: z.string().trim().min(1, 'QR or barcode payload is required').max(500),
});

export const idCardDownloadQuerySchema = z.object({
  format: z.enum(['svg', 'html']).default('svg'),
});

export const updateHrSettingsSchema = z
  .object({
    workStartTime: time24hSchema.optional(),
    workEndTime: time24hSchema.optional(),
    lateGraceMinutes: z.coerce.number().int().min(0).max(180).optional(),
    standardWorkMinutes: z.coerce.number().int().min(60).max(1440).optional(),
    halfDayMinutes: z.coerce.number().int().min(30).max(720).optional(),
    timezoneOffsetMinutes: z.coerce.number().int().min(-720).max(840).optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one HR setting field must be provided',
  });

export type UpdateHrSettingsInput = z.infer<typeof updateHrSettingsSchema>;

export const attendanceCheckInSchema = z.object({
  notes: z.string().trim().max(500).optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
});

export type AttendanceCheckInInput = z.infer<typeof attendanceCheckInSchema>;

export const attendanceCheckOutSchema = z.object({
  notes: z.string().trim().max(500).optional(),
});

export type AttendanceCheckOutInput = z.infer<typeof attendanceCheckOutSchema>;

export const attendanceStatusSchema = z.nativeEnum(AttendanceStatus);

export const listAttendanceQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  employeeId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  status: attendanceStatusSchema.optional(),
  isLate: booleanQuerySchema,
  date: calendarDateStringSchema.optional(),
  startDate: calendarDateStringSchema.optional(),
  endDate: calendarDateStringSchema.optional(),
  search: z.string().trim().max(120).optional(),
});

export type ListAttendanceQuery = z.infer<typeof listAttendanceQuerySchema>;

export const dailyAttendanceQuerySchema = z.object({
  date: calendarDateStringSchema.optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  status: attendanceStatusSchema.optional(),
  search: z.string().trim().max(120).optional(),
});

export type DailyAttendanceQuery = z.infer<typeof dailyAttendanceQuerySchema>;

export const monthlyAttendanceQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  employeeId: uuidSchema.optional(),
});

export type MonthlyAttendanceQuery = z.infer<typeof monthlyAttendanceQuerySchema>;

export const attendanceReportQuerySchema = z.object({
  startDate: calendarDateStringSchema.optional(),
  endDate: calendarDateStringSchema.optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  employeeId: uuidSchema.optional(),
  format: z.enum(['json', 'csv']).default('json'),
});

export type AttendanceReportQuery = z.infer<typeof attendanceReportQuerySchema>;

export const correctAttendanceSchema = z
  .object({
    checkInAt: isoTimestampSchema.nullable().optional(),
    checkOutAt: isoTimestampSchema.nullable().optional(),
    status: attendanceStatusSchema.optional(),
    isLate: z.boolean().optional(),
    lateMinutes: z.coerce.number().int().min(0).max(1440).optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    correctionReason: z
      .string()
      .trim()
      .min(3, 'Correction reason must be at least 3 characters')
      .max(500),
  })
  .refine(
    (data) =>
      data.checkInAt !== undefined ||
      data.checkOutAt !== undefined ||
      data.status !== undefined ||
      data.isLate !== undefined ||
      data.lateMinutes !== undefined ||
      data.notes !== undefined,
    { message: 'At least one attendance field must be updated' },
  );

export type CorrectAttendanceInput = z.infer<typeof correctAttendanceSchema>;

export const markAttendanceSchema = z.object({
  employeeId: uuidSchema,
  branchId: uuidSchema.optional(),
  attendanceDate: calendarDateStringSchema,
  checkInAt: isoTimestampSchema.nullable().optional(),
  checkOutAt: isoTimestampSchema.nullable().optional(),
  status: attendanceStatusSchema,
  notes: z.string().trim().max(500).nullable().optional(),
  reason: z.string().trim().min(3, 'Reason must be at least 3 characters').max(500),
});

export type MarkAttendanceInput = z.infer<typeof markAttendanceSchema>;

const leaveTypeCodeSchema = z
  .string()
  .trim()
  .min(1, 'Leave type code is required')
  .max(20, 'Leave type code must not exceed 20 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Code can only contain letters, numbers, hyphens, and underscores')
  .transform((v) => v.toUpperCase());

export const createLeaveTypeSchema = z.object({
  name: z.string().trim().min(2, 'Leave type name must be at least 2 characters').max(100),
  code: leaveTypeCodeSchema,
  description: z.string().trim().max(500).optional(),
  annualAllowance: z.coerce.number().int().min(0).max(366).default(12),
  isPaid: z.boolean().default(true),
  requiresBalance: z.boolean().default(true),
});

export type CreateLeaveTypeInput = z.infer<typeof createLeaveTypeSchema>;

export const updateLeaveTypeSchema = z
  .object({
    name: z.string().trim().min(2, 'Leave type name must be at least 2 characters').max(100).optional(),
    code: leaveTypeCodeSchema.optional(),
    description: z.string().trim().max(500).nullable().optional(),
    annualAllowance: z.coerce.number().int().min(0).max(366).optional(),
    isPaid: z.boolean().optional(),
    requiresBalance: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateLeaveTypeInput = z.infer<typeof updateLeaveTypeSchema>;

export const listLeaveTypesQuerySchema = z.object({
  isActive: booleanQuerySchema,
});

export const allocateLeaveBalanceSchema = z.object({
  employeeId: uuidSchema,
  leaveTypeId: uuidSchema,
  year: z.coerce.number().int().min(2000).max(2100),
  allocatedDays: z.coerce.number().min(0).max(366),
});

export type AllocateLeaveBalanceInput = z.infer<typeof allocateLeaveBalanceSchema>;

export const listLeaveBalancesQuerySchema = z.object({
  employeeId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

export type ListLeaveBalancesQuery = z.infer<typeof listLeaveBalancesQuerySchema>;

export const createLeaveRequestSchema = z.object({
  employeeId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  leaveTypeId: uuidSchema,
  startDate: calendarDateStringSchema,
  endDate: calendarDateStringSchema,
  reason: z.string().trim().min(3, 'Leave reason must be at least 3 characters').max(1000),
});

export type CreateLeaveRequestInput = z.infer<typeof createLeaveRequestSchema>;

export const updateLeaveRequestSchema = z
  .object({
    leaveTypeId: uuidSchema.optional(),
    startDate: calendarDateStringSchema.optional(),
    endDate: calendarDateStringSchema.optional(),
    reason: z.string().trim().min(3, 'Leave reason must be at least 3 characters').max(1000).optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateLeaveRequestInput = z.infer<typeof updateLeaveRequestSchema>;

export const approveLeaveRequestSchema = z.object({
  comment: z.string().trim().max(500).optional(),
});

export const rejectLeaveRequestSchema = z.object({
  reason: z.string().trim().min(3, 'Rejection reason must be at least 3 characters').max(500),
});

export const cancelLeaveRequestSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

export const leaveRequestStatusSchema = z.nativeEnum(LeaveRequestStatus);

export const listLeaveRequestsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  employeeId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  leaveTypeId: uuidSchema.optional(),
  status: leaveRequestStatusSchema.optional(),
  startDate: calendarDateStringSchema.optional(),
  endDate: calendarDateStringSchema.optional(),
  search: z.string().trim().max(120).optional(),
  format: z.enum(['json', 'csv']).default('json'),
});

export type ListLeaveRequestsQuery = z.infer<typeof listLeaveRequestsQuerySchema>;
