import { DeductionCalculationType, PayrollStatus } from '@prisma/client';
import { z } from 'zod';
import { uuidSchema } from '../../../utils/validation';
import { parseCalendarDate } from '../hr.utils';

const booleanQuerySchema = z
  .enum(['true', 'false'])
  .optional()
  .transform((val) => (val === undefined ? undefined : val === 'true'));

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

const ruleCodeSchema = z
  .string()
  .trim()
  .min(2, 'Rule code must be at least 2 characters')
  .max(40, 'Rule code must not exceed 40 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Code can only contain letters, numbers, hyphens, and underscores')
  .transform((v) => v.toUpperCase());

const nonNegativeMoneySchema = z.coerce
  .number()
  .finite()
  .min(0, 'Amount must be non-negative')
  .max(100_000_000, 'Amount exceeds supported limit')
  .transform((v) => Math.round(v * 100) / 100);

export const deductionCalculationTypeSchema = z.nativeEnum(DeductionCalculationType);
export const payrollStatusSchema = z.nativeEnum(PayrollStatus);

export const listDeductionRulesQuerySchema = z.object({
  isActive: booleanQuerySchema,
});

export const createDeductionRuleSchema = z.object({
  name: z.string().trim().min(2, 'Rule name must be at least 2 characters').max(120),
  code: ruleCodeSchema,
  description: z.string().trim().max(500).optional(),
  calculationType: deductionCalculationTypeSchema,
  value: nonNegativeMoneySchema,
  isMandatory: z.boolean().default(false),
});

export type CreateDeductionRuleInput = z.infer<typeof createDeductionRuleSchema>;

export const updateDeductionRuleSchema = z
  .object({
    name: z.string().trim().min(2, 'Rule name must be at least 2 characters').max(120).optional(),
    code: ruleCodeSchema.optional(),
    description: z.string().trim().max(500).nullable().optional(),
    calculationType: deductionCalculationTypeSchema.optional(),
    value: nonNegativeMoneySchema.optional(),
    isMandatory: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateDeductionRuleInput = z.infer<typeof updateDeductionRuleSchema>;

export const allowanceBreakdownItemSchema = z.object({
  name: z.string().trim().min(1).max(80),
  amount: nonNegativeMoneySchema,
});

export const structureDeductionConfigItemSchema = z.object({
  ruleId: uuidSchema.optional(),
  code: ruleCodeSchema.optional(),
  name: z.string().trim().min(1).max(100),
  calculationType: deductionCalculationTypeSchema,
  value: nonNegativeMoneySchema,
});

export const upsertSalaryStructureSchema = z.object({
  employeeId: uuidSchema.optional(),
  basicSalary: nonNegativeMoneySchema,
  hra: nonNegativeMoneySchema.default(0),
  allowances: nonNegativeMoneySchema.optional(),
  allowanceBreakdown: z.array(allowanceBreakdownItemSchema).max(20).optional(),
  incentives: nonNegativeMoneySchema.default(0),
  deductions: nonNegativeMoneySchema.optional(),
  deductionConfig: z.array(structureDeductionConfigItemSchema).max(20).optional(),
  unpaidLeaveDeductionEnabled: z.boolean().default(true),
  currency: z
    .string()
    .trim()
    .min(3)
    .max(5)
    .transform((v) => v.toUpperCase())
    .default('INR'),
  effectiveFrom: calendarDateStringSchema.optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  isActive: z.boolean().default(true),
});

export type UpsertSalaryStructureInput = z.infer<typeof upsertSalaryStructureSchema>;

export const listSalaryStructuresQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  employeeId: uuidSchema.optional(),
  isActive: booleanQuerySchema,
  search: z.string().trim().max(120).optional(),
});

export type ListSalaryStructuresQuery = z.infer<typeof listSalaryStructuresQuerySchema>;

export const processPayrollSchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  employeeIds: z.array(uuidSchema).min(1).max(500).optional(),
  initialStatus: z.enum(['DRAFT', 'PROCESSED']).default('PROCESSED'),
  includeDeductionRuleIds: z.array(uuidSchema).max(50).optional(),
  excludeMandatoryRules: z.boolean().default(false),
  notes: z.string().trim().max(500).optional(),
});

export type ProcessPayrollInput = z.infer<typeof processPayrollSchema>;

export const updatePayrollRecordSchema = z
  .object({
    incentives: nonNegativeMoneySchema.optional(),
    otherDeductions: nonNegativeMoneySchema.optional(),
    remarks: z.string().trim().max(500).nullable().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdatePayrollRecordInput = z.infer<typeof updatePayrollRecordSchema>;

export const approvePayrollSchema = z.object({
  remarks: z.string().trim().max(500).optional(),
});

export const markPayrollPaidSchema = z.object({
  paymentReference: z.string().trim().max(120).optional(),
  remarks: z.string().trim().max(500).optional(),
});

export const listPayrollRunsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  status: payrollStatusSchema.optional(),
});

export type ListPayrollRunsQuery = z.infer<typeof listPayrollRunsQuerySchema>;

export const listPayrollRecordsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  employeeId: uuidSchema.optional(),
  payrollRunId: uuidSchema.optional(),
  status: payrollStatusSchema.optional(),
  search: z.string().trim().max(120).optional(),
});

export type ListPayrollRecordsQuery = z.infer<typeof listPayrollRecordsQuerySchema>;

export const salarySlipQuerySchema = z.object({
  delivery: z.enum(['stream', 'url']).default('stream'),
  regenerate: booleanQuerySchema,
  expiresInSeconds: z.coerce.number().int().min(30).max(3600).optional(),
});
