import {
  ApprovalRequestStatus,
  EscalationRecipientType,
  EscalationTargetType,
  NotificationChannel,
  ReminderTargetType,
  TaskPriority,
  TaskStatus,
  WorkflowApproverType,
  WorkflowBranchScope,
  WorkflowExecutionMode,
} from '@prisma/client';
import { z } from 'zod';
import { uuidSchema } from '../../utils/validation';

const booleanQuerySchema = z.preprocess((val) => {
  if (val === 'true' || val === true) return true;
  if (val === 'false' || val === false) return false;
  return undefined;
}, z.boolean().optional());

const codeSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'Code can only contain letters, numbers, hyphens, and underscores')
  .transform((v) => v.toUpperCase());

const optionalDateTimeSchema = z
  .union([z.string().trim().min(1), z.date()])
  .transform((val, ctx) => {
    const parsed = val instanceof Date ? val : new Date(val);
    if (Number.isNaN(parsed.getTime())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid date/time value' });
      return z.NEVER;
    }
    return parsed;
  });

export const workflowStepInputSchema = z.object({
  stepNumber: z.coerce.number().int().min(1).max(50),
  executionMode: z.nativeEnum(WorkflowExecutionMode).default(WorkflowExecutionMode.SEQUENTIAL),
  stepName: z.string().trim().min(2).max(120),
  approverType: z.nativeEnum(WorkflowApproverType),
  assignedRoleId: uuidSchema.nullable().optional(),
  assignedEmployeeId: uuidSchema.nullable().optional(),
  assignedDepartmentId: uuidSchema.nullable().optional(),
  branchScope: z.nativeEnum(WorkflowBranchScope).default(WorkflowBranchScope.REQUEST_BRANCH),
  specificBranchId: uuidSchema.nullable().optional(),
  approvalDeadlineHours: z.coerce.number().int().min(1).max(720).nullable().optional(),
  escalationDelayHours: z.coerce.number().int().min(1).max(720).nullable().optional(),
  escalationTargetType: z.nativeEnum(EscalationRecipientType).nullable().optional(),
  maxEscalationAttempts: z.coerce.number().int().min(1).max(10).default(1),
  isMandatory: z.boolean().default(true),
});

export type WorkflowStepInput = z.infer<typeof workflowStepInputSchema>;

export const createWorkflowSchema = z.object({
  workflowCode: codeSchema.optional(),
  name: z.string().trim().min(2).max(150),
  description: z.string().trim().max(1000).optional(),
  applicableModule: z.string().trim().min(2).max(80).transform((v) => v.toUpperCase()),
  applicableFeature: z.string().trim().min(2).max(80).transform((v) => v.toUpperCase()).nullable().optional(),
  applicableAction: z.string().trim().min(2).max(60).transform((v) => v.toUpperCase()).nullable().optional(),
  requestType: z.string().trim().min(2).max(80).transform((v) => v.toUpperCase()),
  branchId: uuidSchema.nullable().optional(),
  departmentId: uuidSchema.nullable().optional(),
  isActive: z.boolean().default(true),
  steps: z.array(workflowStepInputSchema).min(1, 'At least one workflow step is required'),
});

export type CreateWorkflowInput = z.infer<typeof createWorkflowSchema>;

export const updateWorkflowSchema = z
  .object({
    name: z.string().trim().min(2).max(150).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    applicableFeature: z.string().trim().min(2).max(80).transform((v) => v.toUpperCase()).nullable().optional(),
    applicableAction: z.string().trim().min(2).max(60).transform((v) => v.toUpperCase()).nullable().optional(),
    branchId: uuidSchema.nullable().optional(),
    departmentId: uuidSchema.nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateWorkflowInput = z.infer<typeof updateWorkflowSchema>;

export const workflowStatusSchema = z.object({
  isActive: z.boolean(),
});

export const replaceWorkflowStepsSchema = z.object({
  snapshotDescription: z.string().trim().max(500).optional(),
  steps: z.array(workflowStepInputSchema).min(1, 'At least one workflow step is required'),
});

export type ReplaceWorkflowStepsInput = z.infer<typeof replaceWorkflowStepsSchema>;

export const listWorkflowsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  applicableModule: z.string().trim().max(80).optional(),
  requestType: z.string().trim().max(80).optional(),
  branchId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  isActive: booleanQuerySchema,
});

export const submitApprovalRequestSchema = z.object({
  workflowId: uuidSchema.optional(),
  sourceModule: z.string().trim().min(2).max(80).transform((v) => v.toUpperCase()),
  sourceFeature: z.string().trim().min(2).max(80).transform((v) => v.toUpperCase()).optional(),
  requestType: z.string().trim().min(2).max(80).transform((v) => v.toUpperCase()),
  sourceRecordId: uuidSchema,
  branchId: uuidSchema.nullable().optional(),
  departmentId: uuidSchema.nullable().optional(),
  description: z.string().trim().max(1000).optional(),
  requestPayload: z.record(z.any()).optional(),
  asDraft: z.boolean().default(false),
});

export type SubmitApprovalRequestInput = z.infer<typeof submitApprovalRequestSchema>;

export const listApprovalsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  status: z.nativeEnum(ApprovalRequestStatus).optional(),
  sourceModule: z.string().trim().max(80).optional(),
  requestType: z.string().trim().max(80).optional(),
  branchId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  sourceRecordId: uuidSchema.optional(),
});

export const approveStepSchema = z.object({
  stepInstanceId: uuidSchema.optional(),
  remarks: z.string().trim().max(1000).optional(),
});

export const rejectOrReturnStepSchema = z.object({
  stepInstanceId: uuidSchema.optional(),
  remarks: z.string().trim().min(2, 'Remarks are required for rejection or return').max(1000),
});

export const resubmitApprovalSchema = z.object({
  description: z.string().trim().max(1000).optional(),
  requestPayload: z.record(z.any()).optional(),
  remarks: z.string().trim().max(1000).optional(),
});

export const cancelApprovalSchema = z.object({
  remarks: z.string().trim().max(1000).optional(),
});

export const createTaskSchema = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().trim().max(3000).optional(),
  assigneeEmployeeIds: z.array(uuidSchema).min(1, 'At least one assignee employee is required'),
  branchId: uuidSchema.nullable().optional(),
  departmentId: uuidSchema.nullable().optional(),
  relatedModule: z.string().trim().max(80).transform((v) => v.toUpperCase()).optional(),
  relatedRecordId: uuidSchema.nullable().optional(),
  priority: z.nativeEnum(TaskPriority).default(TaskPriority.MEDIUM),
  startDate: optionalDateTimeSchema.optional(),
  dueDate: optionalDateTimeSchema,
  estimatedHours: z.coerce.number().nonnegative().max(10000).nullable().optional(),
});

export type CreateTaskInput = z.infer<typeof createTaskSchema>;

export const updateTaskSchema = z
  .object({
    title: z.string().trim().min(2).max(200).optional(),
    description: z.string().trim().max(3000).nullable().optional(),
    branchId: uuidSchema.nullable().optional(),
    departmentId: uuidSchema.nullable().optional(),
    priority: z.nativeEnum(TaskPriority).optional(),
    startDate: optionalDateTimeSchema.nullable().optional(),
    dueDate: optionalDateTimeSchema.optional(),
    estimatedHours: z.coerce.number().nonnegative().max(10000).nullable().optional(),
    progressPercentage: z.coerce.number().int().min(0).max(100).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateTaskInput = z.infer<typeof updateTaskSchema>;

export const updateTaskStatusSchema = z.object({
  status: z.nativeEnum(TaskStatus),
  progressPercentage: z.coerce.number().int().min(0).max(100).optional(),
  remarks: z.string().trim().max(1000).optional(),
});

export type UpdateTaskStatusInput = z.infer<typeof updateTaskStatusSchema>;

export const reassignTaskSchema = z.object({
  assigneeEmployeeIds: z.array(uuidSchema).min(1, 'At least one assignee employee is required'),
  remarks: z.string().trim().max(1000).optional(),
});

export const createTaskCommentSchema = z.object({
  comment: z.string().trim().min(1).max(3000),
  progressPercentage: z.coerce.number().int().min(0).max(100).optional(),
});

export const listTasksQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  status: z.nativeEnum(TaskStatus).optional(),
  priority: z.nativeEnum(TaskPriority).optional(),
  branchId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  assigneeEmployeeId: uuidSchema.optional(),
  overdueOnly: booleanQuerySchema,
});

export const taskDashboardQuerySchema = z.object({
  branchId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
});

export const createReminderRuleSchema = z.object({
  name: z.string().trim().min(2).max(150),
  targetType: z.nativeEnum(ReminderTargetType),
  branchId: uuidSchema.nullable().optional(),
  departmentId: uuidSchema.nullable().optional(),
  triggerOffsetMinutes: z.coerce.number().int().min(-43200).max(43200).default(-1440),
  reminderIntervalMinutes: z.coerce.number().int().min(1).max(43200).default(1440),
  maxReminders: z.coerce.number().int().min(1).max(20).default(3),
  channel: z.nativeEnum(NotificationChannel).default(NotificationChannel.EMAIL_AND_SMS),
  isActive: z.boolean().default(true),
});

export const updateReminderRuleSchema = createReminderRuleSchema
  .partial()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided for update',
  });

export const createEscalationRuleSchema = z.object({
  name: z.string().trim().min(2).max(150),
  targetType: z.nativeEnum(EscalationTargetType),
  branchId: uuidSchema.nullable().optional(),
  departmentId: uuidSchema.nullable().optional(),
  delayMinutes: z.coerce.number().int().min(1).max(43200).default(1440),
  escalationRecipientType: z.nativeEnum(EscalationRecipientType),
  recipientEmployeeId: uuidSchema.nullable().optional(),
  channel: z.nativeEnum(NotificationChannel).default(NotificationChannel.EMAIL_AND_SMS),
  maxEscalationAttempts: z.coerce.number().int().min(1).max(10).default(2),
  repeatIntervalMinutes: z.coerce.number().int().min(1).max(43200).default(1440),
  isActive: z.boolean().default(true),
});

export const updateEscalationRuleSchema = createEscalationRuleSchema
  .partial()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided for update',
  });

export const listNotificationsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  channel: z.nativeEnum(NotificationChannel).optional(),
  referenceModule: z.string().trim().max(80).optional(),
  unreadOnly: booleanQuerySchema,
});
