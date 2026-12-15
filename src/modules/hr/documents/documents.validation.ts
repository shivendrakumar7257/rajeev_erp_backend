import { z } from 'zod';
import { uuidSchema } from '../../../utils/validation';

const booleanQuerySchema = z
  .enum(['true', 'false'])
  .optional()
  .transform((val) => (val === undefined ? undefined : val === 'true'));

const categoryCodeSchema = z
  .string()
  .trim()
  .min(2, 'Category code must be at least 2 characters')
  .max(40, 'Category code must not exceed 40 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Code can only contain letters, numbers, hyphens, and underscores')
  .transform((v) => v.toUpperCase());

export const listDocumentCategoriesQuerySchema = z.object({
  isActive: booleanQuerySchema,
});

export const createDocumentCategorySchema = z.object({
  name: z.string().trim().min(2, 'Category name must be at least 2 characters').max(100),
  code: categoryCodeSchema,
  description: z.string().trim().max(500).optional(),
});

export type CreateDocumentCategoryInput = z.infer<typeof createDocumentCategorySchema>;

export const updateDocumentCategorySchema = z
  .object({
    name: z.string().trim().min(2, 'Category name must be at least 2 characters').max(100).optional(),
    code: categoryCodeSchema.optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one field must be provided for update',
  });

export type UpdateDocumentCategoryInput = z.infer<typeof updateDocumentCategorySchema>;

export const uploadEmployeeDocumentSchema = z
  .object({
    employeeId: uuidSchema.optional(),
    categoryId: uuidSchema.optional(),
    categoryCode: categoryCodeSchema.optional(),
    documentName: z
      .string()
      .trim()
      .min(2, 'Document name must be at least 2 characters')
      .max(150),
    description: z.string().trim().max(500).optional(),
  })
  .refine((data) => Boolean(data.categoryId || data.categoryCode), {
    message: 'categoryId or categoryCode is required',
  });

export type UploadEmployeeDocumentInput = z.infer<typeof uploadEmployeeDocumentSchema>;

export const updateEmployeeDocumentSchema = z.object({
  categoryId: uuidSchema.optional(),
  categoryCode: categoryCodeSchema.optional(),
  documentName: z
    .string()
    .trim()
    .min(2, 'Document name must be at least 2 characters')
    .max(150)
    .optional(),
  description: z.string().trim().max(500).nullable().optional(),
});

export type UpdateEmployeeDocumentInput = z.infer<typeof updateEmployeeDocumentSchema>;

export const listEmployeeDocumentsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  employeeId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  branchId: uuidSchema.optional(),
  categoryId: uuidSchema.optional(),
  categoryCode: categoryCodeSchema.optional(),
  search: z.string().trim().max(120).optional(),
});

export type ListEmployeeDocumentsQuery = z.infer<typeof listEmployeeDocumentsQuerySchema>;

export const downloadDocumentQuerySchema = z.object({
  delivery: z.enum(['stream', 'url']).default('stream'),
  expiresInSeconds: z.coerce.number().int().min(30).max(3600).optional(),
});
