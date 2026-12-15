import { z } from 'zod';
import { ValidationError } from './errors';

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const MOBILE_REGEX = /^\+?[1-9]\d{9,14}$/;

export const VALID_BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'] as const;
export type BloodGroup = (typeof VALID_BLOOD_GROUPS)[number];

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function normalizeMobile(value: string): string {
  const cleaned = value.trim().replace(/[\s()-]/g, '');
  if (/^\d{10}$/.test(cleaned)) {
    return `+91${cleaned}`;
  }
  return cleaned;
}

export function normalizeGstNumber(value: string): string {
  return value.trim().toUpperCase();
}

export function parseWithSchema<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
      .join('; ');
    throw new ValidationError(details);
  }
  return parsed.data;
}

export const uuidSchema = z.string().trim().uuid('Must be a valid UUID');

export const emailSchema = z
  .string()
  .trim()
  .email('Invalid email address')
  .transform(normalizeEmail);

export const mobileSchema = z
  .string()
  .trim()
  .transform(normalizeMobile)
  .refine((val) => MOBILE_REGEX.test(val), {
    message: 'Invalid mobile number (expected 10 digits or E.164 format like +919876543210)',
  });

export const gstNumberSchema = z
  .string()
  .trim()
  .transform(normalizeGstNumber)
  .refine((val) => GSTIN_REGEX.test(val), {
    message: 'Invalid GST number (expected 15-character GSTIN, e.g. 27AAPFU0939F1ZV)',
  });

export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters long')
  .max(128, 'Password must not exceed 128 characters')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/[0-9]/, 'Password must contain at least one digit')
  .regex(/[^A-Za-z0-9]/, 'Password must contain at least one special character');

export const bloodGroupSchema = z
  .string()
  .trim()
  .transform((val) => val.toUpperCase().replace(/\s+/g, ''))
  .refine((val): val is BloodGroup => (VALID_BLOOD_GROUPS as readonly string[]).includes(val), {
    message: `Invalid blood group (allowed: ${VALID_BLOOD_GROUPS.join(', ')})`,
  });

export const photoUrlSchema = z
  .string()
  .trim()
  .max(500, 'Photo URL must not exceed 500 characters')
  .refine(
    (val) => {
      if (val.startsWith('/uploads/') || val.startsWith('employees/')) {
        return !val.includes('..') && !val.includes('\0');
      }
      try {
        const parsed = new URL(val);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'Photo must be a valid http/https URL or uploaded file path' },
  );

export const setupInputSchema = z.object({
  superAdmin: z.object({
    name: z.string().trim().min(2, 'Super Admin name must be at least 2 characters').max(120),
    email: emailSchema,
    mobileNumber: mobileSchema,
    password: passwordSchema,
  }),
  company: z.object({
    name: z.string().trim().min(2, 'Company name must be at least 2 characters').max(200),
    address: z.string().trim().min(5, 'Company address must be at least 5 characters').max(500),
    gstNumber: gstNumberSchema,
    contactNumber: mobileSchema,
    email: emailSchema,
  }),
});

export type SetupInput = z.infer<typeof setupInputSchema>;

export const emailLoginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required'),
});

export const otpRequestSchema = z.object({
  mobileNumber: mobileSchema,
});

export const otpVerifySchema = z.object({
  mobileNumber: mobileSchema,
  otp: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'OTP must be a 6-digit code'),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).optional(),
  newPassword: passwordSchema,
});

export const totpCodeSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Authenticator code must be a 6-digit code'),
});

function withPhoneAlias(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.mobileNumber === undefined && obj.phoneNumber !== undefined) {
      return { ...obj, mobileNumber: obj.phoneNumber };
    }
  }
  return raw;
}

function withEmployeeAliases(raw: unknown): unknown {
  const withPhone = withPhoneAlias(raw);
  if (withPhone && typeof withPhone === 'object' && !Array.isArray(withPhone)) {
    const obj = withPhone as Record<string, unknown>;
    if (obj.designation === undefined && obj.position !== undefined) {
      return { ...obj, designation: obj.position };
    }
  }
  return withPhone;
}

const booleanQuerySchema = z
  .enum(['true', 'false'])
  .optional()
  .transform((val) => (val === undefined ? undefined : val === 'true'));

export const createAdminSchema = z.preprocess(
  withPhoneAlias,
  z.object({
    name: z.string().trim().min(2, 'Admin name must be at least 2 characters').max(120),
    email: emailSchema,
    mobileNumber: mobileSchema,
    address: z.string().trim().min(5, 'Address must be at least 5 characters').max(500),
  }),
);

export type CreateAdminInput = z.infer<typeof createAdminSchema>;

export const updateAdminSchema = z.preprocess(
  withPhoneAlias,
  z
    .object({
      name: z.string().trim().min(2, 'Admin name must be at least 2 characters').max(120).optional(),
      email: emailSchema.optional(),
      mobileNumber: mobileSchema.optional(),
      address: z.string().trim().min(5, 'Address must be at least 5 characters').max(500).optional(),
      isActive: z.boolean().optional(),
    })
    .refine((data) => Object.values(data).some((v) => v !== undefined), {
      message: 'At least one field must be provided for update',
    }),
);

export type UpdateAdminInput = z.infer<typeof updateAdminSchema>;

export const listAdminsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  isActive: booleanQuerySchema,
});

const moduleOrRoleCodeSchema = z
  .string()
  .trim()
  .min(2, 'Code must be at least 2 characters')
  .max(40, 'Code must not exceed 40 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Code can only contain letters, numbers, hyphens, and underscores')
  .transform((v) => v.toUpperCase());

function normalizePermissionFlagsInput(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const obj = raw as Record<string, unknown>;
  const canRead = obj.canRead ?? obj.read ?? obj.view ?? false;
  const canWrite = obj.canWrite ?? obj.write ?? obj.create ?? false;
  const canEdit = obj.canEdit ?? obj.edit ?? obj.update ?? false;
  const canDelete = obj.canDelete ?? obj.delete ?? false;
  const canApprove = obj.canApprove ?? obj.approve ?? false;
  const canExport = obj.canExport ?? obj.export ?? false;
  return {
    ...obj,
    canRead,
    canWrite,
    canEdit,
    canDelete,
    canApprove,
    canExport,
  };
}

export const permissionActionSchema = z
  .string()
  .trim()
  .transform((val) => {
    const upper = val.toUpperCase();
    if (upper === 'VIEW') return 'READ';
    if (upper === 'CREATE') return 'WRITE';
    if (upper === 'UPDATE') return 'EDIT';
    return upper;
  })
  .pipe(z.enum(['READ', 'WRITE', 'EDIT', 'DELETE', 'APPROVE', 'EXPORT']));

export const permissionFlagsSchema = z.preprocess(
  normalizePermissionFlagsInput,
  z.object({
    canRead: z.boolean().default(false),
    canWrite: z.boolean().default(false),
    canEdit: z.boolean().default(false),
    canDelete: z.boolean().default(false),
    canApprove: z.boolean().default(false),
    canExport: z.boolean().default(false),
  }),
);

export const rolePermissionInputSchema = z.preprocess(
  normalizePermissionFlagsInput,
  z
    .object({
      moduleId: uuidSchema.optional(),
      moduleCode: moduleOrRoleCodeSchema.optional(),
      departmentId: uuidSchema.nullable().optional(),
      canRead: z.boolean().default(false),
      canWrite: z.boolean().default(false),
      canEdit: z.boolean().default(false),
      canDelete: z.boolean().default(false),
      canApprove: z.boolean().default(false),
      canExport: z.boolean().default(false),
    })
    .refine((data) => Boolean(data.moduleId || data.moduleCode), {
      message: 'Either moduleId or moduleCode must be provided',
    }),
);

export type RolePermissionInput = z.infer<typeof rolePermissionInputSchema>;

export const scopedPermissionGrantSchema = z.preprocess(
  normalizePermissionFlagsInput,
  z
    .object({
      departmentId: uuidSchema,
      moduleId: uuidSchema.optional(),
      moduleCode: moduleOrRoleCodeSchema.optional(),
      canRead: z.boolean().default(false),
      canWrite: z.boolean().default(false),
      canEdit: z.boolean().default(false),
      canDelete: z.boolean().default(false),
      canApprove: z.boolean().default(false),
      canExport: z.boolean().default(false),
    })
    .refine((data) => Boolean(data.moduleId || data.moduleCode), {
      message: 'Either moduleId or moduleCode must be provided',
    }),
);

export type ScopedPermissionGrantInput = z.infer<typeof scopedPermissionGrantSchema>;

export const departmentRoleAssignmentInputSchema = z.object({
  departmentId: uuidSchema,
  roleIds: z.array(uuidSchema),
});

export type DepartmentRoleAssignmentInput = z.infer<typeof departmentRoleAssignmentInputSchema>;

export const adminAccessModeSchema = z.enum(['FULL', 'SCOPED']);

export const createAdminWithAccessSchema = z.preprocess(
  withPhoneAlias,
  z.object({
    name: z.string().trim().min(2, 'Admin name must be at least 2 characters').max(120),
    email: emailSchema,
    mobileNumber: mobileSchema,
    address: z.string().trim().min(5, 'Address must be at least 5 characters').max(500),
    accessMode: adminAccessModeSchema.optional(),
    departmentRoles: z.array(departmentRoleAssignmentInputSchema).optional(),
    permissions: z.array(scopedPermissionGrantSchema).optional(),
  }),
);

export type CreateAdminWithAccessInput = z.infer<typeof createAdminWithAccessSchema>;

export const updateAdminAccessSchema = z.object({
  accessMode: adminAccessModeSchema,
  departmentRoles: z.array(departmentRoleAssignmentInputSchema).optional(),
  permissions: z.array(scopedPermissionGrantSchema).optional(),
});

export type UpdateAdminAccessInput = z.infer<typeof updateAdminAccessSchema>;

export const createModuleSchema = z.object({
  code: moduleOrRoleCodeSchema,
  name: z.string().trim().min(2, 'Module name must be at least 2 characters').max(120),
  description: z.string().trim().max(500).optional(),
});

export type CreateModuleInput = z.infer<typeof createModuleSchema>;

export const updateModuleSchema = z
  .object({
    code: moduleOrRoleCodeSchema.optional(),
    name: z.string().trim().min(2, 'Module name must be at least 2 characters').max(120).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateModuleInput = z.infer<typeof updateModuleSchema>;

export const listModulesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(50),
  search: z.string().trim().max(120).optional(),
  isActive: booleanQuerySchema,
});

export const createRoleSchema = z.object({
  name: z.string().trim().min(2, 'Role name must be at least 2 characters').max(120),
  code: moduleOrRoleCodeSchema.optional(),
  description: z.string().trim().max(500).optional(),
  departmentId: uuidSchema.nullable().optional(),
  permissions: z.array(rolePermissionInputSchema).optional(),
});

export type CreateRoleInput = z.infer<typeof createRoleSchema>;

export const updateRoleSchema = z
  .object({
    name: z.string().trim().min(2, 'Role name must be at least 2 characters').max(120).optional(),
    code: moduleOrRoleCodeSchema.nullable().optional(),
    description: z.string().trim().max(500).nullable().optional(),
    departmentId: uuidSchema.nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateRoleInput = z.infer<typeof updateRoleSchema>;

export const setRolePermissionsSchema = z.object({
  permissions: z.array(rolePermissionInputSchema),
});

export type SetRolePermissionsInput = z.infer<typeof setRolePermissionsSchema>;

export const listRolesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  departmentId: uuidSchema.optional(),
  isActive: booleanQuerySchema,
});

export const syncEmployeeDepartmentsSchema = z.object({
  departmentIds: z.array(uuidSchema).min(1, 'At least one departmentId is required'),
  primaryDepartmentId: uuidSchema.optional(),
});

export type SyncEmployeeDepartmentsInput = z.infer<typeof syncEmployeeDepartmentsSchema>;

export const assignEmployeeRolesSchema = z.object({
  departmentId: uuidSchema,
  roleIds: z.array(uuidSchema).min(1, 'At least one roleId is required'),
});

export type AssignEmployeeRolesInput = z.infer<typeof assignEmployeeRolesSchema>;

export const replaceDepartmentRolesSchema = z.object({
  roleIds: z.array(uuidSchema),
});

export type ReplaceDepartmentRolesInput = z.infer<typeof replaceDepartmentRolesSchema>;

export const setUserDepartmentPermissionsSchema = z.object({
  permissions: z.array(rolePermissionInputSchema),
});

export type SetUserDepartmentPermissionsInput = z.infer<typeof setUserDepartmentPermissionsSchema>;

export const checkPermissionInputSchema = z
  .object({
    userId: uuidSchema.optional(),
    departmentId: uuidSchema,
    moduleId: uuidSchema.optional(),
    moduleCode: moduleOrRoleCodeSchema.optional(),
    action: permissionActionSchema,
  })
  .refine((data) => Boolean(data.moduleId || data.moduleCode), {
    message: 'Either moduleId or moduleCode must be provided',
  });

export type CheckPermissionInput = z.infer<typeof checkPermissionInputSchema>;

export const listAuditLogsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  action: z.string().trim().max(100).optional(),
  entityType: z.string().trim().max(100).optional(),
  entityId: z.string().trim().max(100).optional(),
  actorId: uuidSchema.optional(),
});

const departmentCodeSchema = z
  .string()
  .trim()
  .min(2, 'Department code must be at least 2 characters')
  .max(20, 'Department code must not exceed 20 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Department code can only contain letters, numbers, hyphens, and underscores')
  .transform((v) => v.toUpperCase());

export const createDepartmentSchema = z.object({
  name: z.string().trim().min(2, 'Department name must be at least 2 characters').max(120),
  code: departmentCodeSchema.optional(),
  description: z.string().trim().max(500).optional(),
  headEmployeeId: uuidSchema.nullable().optional(),
});

export type CreateDepartmentInput = z.infer<typeof createDepartmentSchema>;

export const updateDepartmentSchema = z
  .object({
    name: z.string().trim().min(2, 'Department name must be at least 2 characters').max(120).optional(),
    code: departmentCodeSchema.nullable().optional(),
    description: z.string().trim().max(500).nullable().optional(),
    headEmployeeId: uuidSchema.nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateDepartmentInput = z.infer<typeof updateDepartmentSchema>;

export const listDepartmentsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  isActive: booleanQuerySchema,
});

const optionalIsoDateSchema = z
  .union([z.string().trim().min(1), z.date()])
  .transform((val, ctx) => {
    if (val instanceof Date) {
      if (Number.isNaN(val.getTime())) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid date' });
        return z.NEVER;
      }
      return val;
    }
    const parsed = new Date(val);
    if (Number.isNaN(parsed.getTime())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid date format (expected ISO date or YYYY-MM-DD)' });
      return z.NEVER;
    }
    return parsed;
  })
  .optional();

export const createEmployeeSchema = z.preprocess(
  withEmployeeAliases,
  z
    .object({
      name: z.string().trim().min(2, 'Employee name must be at least 2 characters').max(120),
      email: emailSchema,
      mobileNumber: mobileSchema,
      address: z.string().trim().min(5, 'Address must be at least 5 characters').max(500),
      designation: z.string().trim().min(2, 'Position / Designation must be at least 2 characters').max(120).optional(),
      designationId: uuidSchema.optional(),
      departmentId: uuidSchema.optional(),
      departmentIds: z.array(uuidSchema).min(1).optional(),
      branchId: uuidSchema.optional(),
      branchIds: z.array(uuidSchema).min(1).optional(),
      primaryBranchId: uuidSchema.optional(),
      bloodGroup: bloodGroupSchema,
      photoUrl: photoUrlSchema.optional(),
      joiningDate: optionalIsoDateSchema,
      reportingManagerId: uuidSchema.nullable().optional(),
    })
    .refine((data) => Boolean(data.departmentId || (data.departmentIds && data.departmentIds.length > 0)), {
      message: 'departmentId or departmentIds is required',
    })
    .refine((data) => Boolean(data.designation || data.designationId), {
      message: 'designation or designationId is required',
    }),
);

export type CreateEmployeeInput = z.infer<typeof createEmployeeSchema>;

const booleanFormOrJsonSchema = z
  .union([
    z.boolean(),
    z.enum(['true', 'false']).transform((val) => val === 'true'),
  ])
  .optional();

export const updateEmployeeSchema = z.preprocess(
  withEmployeeAliases,
  z.object({
    name: z.string().trim().min(2, 'Employee name must be at least 2 characters').max(120).optional(),
    email: emailSchema.optional(),
    mobileNumber: mobileSchema.optional(),
    address: z.string().trim().min(5, 'Address must be at least 5 characters').max(500).optional(),
    designation: z
      .string()
      .trim()
      .min(2, 'Position / Designation must be at least 2 characters')
      .max(120)
      .optional(),
    designationId: uuidSchema.nullable().optional(),
    departmentId: uuidSchema.optional(),
    departmentIds: z.array(uuidSchema).min(1).optional(),
    branchId: uuidSchema.optional(),
    branchIds: z.array(uuidSchema).min(1).optional(),
    primaryBranchId: uuidSchema.optional(),
    bloodGroup: bloodGroupSchema.optional(),
    photoUrl: photoUrlSchema.nullable().optional(),
    joiningDate: optionalIsoDateSchema,
    reportingManagerId: uuidSchema.nullable().optional(),
    isActive: booleanFormOrJsonSchema,
  }),
);

export type UpdateEmployeeInput = z.infer<typeof updateEmployeeSchema>;

export const listEmployeesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  isActive: booleanQuerySchema,
  designation: z.string().trim().max(120).optional(),
  bloodGroup: bloodGroupSchema.optional(),
  joiningFrom: optionalIsoDateSchema,
  joiningTo: optionalIsoDateSchema,
});
