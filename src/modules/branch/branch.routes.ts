import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.middleware';
import { getRequestContext } from '../../services/audit.service';
import {
  createBranchLogoUploadMiddleware,
  createDocumentFileUploadMiddleware,
  removeStoredPhotoSafe,
} from '../../utils/upload';
import { parseWithSchema, uuidSchema } from '../../utils/validation';
import {
  deleteBranchDocument,
  downloadBranchDocument,
  getBranchDocumentById,
  listBranchDocuments,
  listExpiringOrExpiredBranchDocuments,
  updateBranchDocument,
  uploadBranchDocument,
} from './branch-document.service';
import {
  assignBranchDepartments,
  assignBranchManager,
  assignEmployeesToBranch,
  createBranch,
  createBranchHoliday,
  getBranchById,
  getBranchDashboard,
  getBranchEmployees,
  getBranchesOverview,
  getBranchLogoAccess,
  getBranchManagerDetails,
  getBranchOperatingHours,
  listBranchDepartments,
  listBranches,
  listBranchHolidays,
  removeBranchDepartment,
  removeBranchManager,
  replaceBranchOperatingHours,
  setBranchDepartmentStatus,
  setBranchStatus,
  updateBranch,
  updateBranchHoliday,
  deleteBranchHoliday,
} from './branch.service';
import {
  assignBranchDepartmentsSchema,
  assignBranchEmployeesSchema,
  assignBranchManagerSchema,
  branchDashboardQuerySchema,
  createBranchSchema,
  createHolidaySchema,
  downloadBranchDocumentQuerySchema,
  listBranchDocumentsQuerySchema,
  listBranchesQuerySchema,
  listHolidaysQuerySchema,
  removeBranchManagerSchema,
  replaceOperatingHoursSchema,
  toggleBranchDepartmentStatusSchema,
  toggleBranchStatusSchema,
  updateBranchDocumentSchema,
  updateBranchSchema,
  updateHolidaySchema,
  uploadBranchDocumentSchema,
} from './branch.validation';

const branchEmployeesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  search: z.string().trim().max(120).optional(),
  isActive: z
    .enum(['true', 'false'])
    .optional()
    .transform((val) => (val === undefined ? undefined : val === 'true')),
});

const expiringDocumentsQuerySchema = z.object({
  branchId: uuidSchema.optional(),
  withinDays: z.coerce.number().int().min(1).max(365).default(30),
});

export function createBranchRouter(prisma: PrismaClient): Router {
  const router = Router();
  const uploadLogo = createBranchLogoUploadMiddleware();
  const uploadDoc = createDocumentFileUploadMiddleware('file');

  router.use(requireAuth(prisma));

  // Overview & company-wide convenience routes (must come before /:branchId)
  router.get('/overview', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const overview = await getBranchesOverview(prisma, req.auth!);
      res.json(overview);
    } catch (error) {
      next(error);
    }
  });

  router.get('/holidays/company', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listHolidaysQuerySchema, req.query);
      const result = await listBranchHolidays(prisma, req.auth!, null, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/holidays/company', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createHolidaySchema, { ...(req.body ?? {}), branchId: null });
      const holiday = await createBranchHoliday(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ holiday });
    } catch (error) {
      next(error);
    }
  });

  router.get('/documents/expiring', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(expiringDocumentsQuerySchema, req.query);
      const result = await listExpiringOrExpiredBranchDocuments(prisma, req.auth!, {
        branchId: query.branchId,
        status: 'EXPIRING_SOON',
        withinDays: query.withinDays,
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/documents/expired', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(expiringDocumentsQuerySchema, req.query);
      const result = await listExpiringOrExpiredBranchDocuments(prisma, req.auth!, {
        branchId: query.branchId,
        status: 'EXPIRED',
        withinDays: query.withinDays,
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Branch CRUD
  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listBranchesQuerySchema, req.query);
      const result = await listBranches(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/', uploadLogo, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createBranchSchema, req.body);
      const branch = await createBranch(
        prisma,
        req.auth!,
        input,
        req.file,
        getRequestContext(req),
      );
      res.status(201).json({ branch });
    } catch (error) {
      if (req.file) {
        // Nothing saved if transaction failed; createBranch cleans up
        await removeStoredPhotoSafe(undefined);
      }
      next(error);
    }
  });

  router.get('/:branchId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const branch = await getBranchById(prisma, req.auth!, branchId);
      res.json({ branch });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:branchId/logo', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const delivery = req.query.delivery === 'url' ? 'url' : 'stream';
      const result = await getBranchLogoAccess(prisma, req.auth!, branchId, delivery);
      if (result.mode === 'stream') {
        res.setHeader('Content-Type', result.contentType);
        res.setHeader('Content-Disposition', `inline; filename="${result.filename}"`);
        res.send(result.buffer);
        return;
      }
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:branchId', uploadLogo, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const input = parseWithSchema(updateBranchSchema, req.body ?? {});
      const branch = await updateBranch(
        prisma,
        req.auth!,
        branchId,
        input,
        req.file,
        getRequestContext(req),
      );
      res.json({ branch });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:branchId/status', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const { isActive } = parseWithSchema(toggleBranchStatusSchema, req.body);
      const branch = await setBranchStatus(
        prisma,
        req.auth!,
        branchId,
        isActive,
        getRequestContext(req),
      );
      res.json({ branch });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:branchId/activate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const branch = await setBranchStatus(
        prisma,
        req.auth!,
        branchId,
        true,
        getRequestContext(req),
      );
      res.json({ branch });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:branchId/deactivate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const branch = await setBranchStatus(
        prisma,
        req.auth!,
        branchId,
        false,
        getRequestContext(req),
      );
      res.json({ branch });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:branchId/dashboard', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const query = parseWithSchema(branchDashboardQuerySchema, req.query);
      const dashboard = await getBranchDashboard(prisma, req.auth!, branchId, query);
      res.json(dashboard);
    } catch (error) {
      next(error);
    }
  });

  // Operating Hours & Holidays
  router.get('/:branchId/operating-hours', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const result = await getBranchOperatingHours(prisma, req.auth!, branchId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.put('/:branchId/operating-hours', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const { entries } = parseWithSchema(replaceOperatingHoursSchema, req.body);
      const result = await replaceBranchOperatingHours(
        prisma,
        req.auth!,
        branchId,
        entries,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:branchId/holidays', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const query = parseWithSchema(listHolidaysQuerySchema, req.query);
      const result = await listBranchHolidays(prisma, req.auth!, branchId, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/:branchId/holidays', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const input = parseWithSchema(createHolidaySchema, { ...(req.body ?? {}), branchId });
      const holiday = await createBranchHoliday(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ holiday });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/holidays/:holidayId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const holidayId = parseWithSchema(uuidSchema, req.params.holidayId);
      const input = parseWithSchema(updateHolidaySchema, req.body);
      const holiday = await updateBranchHoliday(
        prisma,
        req.auth!,
        holidayId,
        input,
        getRequestContext(req),
      );
      res.json({ holiday });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/holidays/:holidayId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const holidayId = parseWithSchema(uuidSchema, req.params.holidayId);
      const result = await deleteBranchHoliday(prisma, req.auth!, holidayId, getRequestContext(req));
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Branch Managers
  router.get('/:branchId/manager', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const manager = await getBranchManagerDetails(prisma, req.auth!, branchId);
      res.json(manager);
    } catch (error) {
      next(error);
    }
  });

  router.put('/:branchId/manager', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const input = parseWithSchema(assignBranchManagerSchema, req.body);
      const branch = await assignBranchManager(
        prisma,
        req.auth!,
        branchId,
        input.employeeId,
        input.reason,
        getRequestContext(req),
      );
      res.json({ branch });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/:branchId/manager', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const input = parseWithSchema(removeBranchManagerSchema, req.body ?? {});
      const branch = await removeBranchManager(
        prisma,
        req.auth!,
        branchId,
        input.reason,
        getRequestContext(req),
      );
      res.json({ branch });
    } catch (error) {
      next(error);
    }
  });

  // Branch Employees
  router.get('/:branchId/employees', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const query = parseWithSchema(branchEmployeesQuerySchema, req.query);
      const result = await getBranchEmployees(prisma, req.auth!, branchId, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/:branchId/employees', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const input = parseWithSchema(assignBranchEmployeesSchema, req.body);
      const result = await assignEmployeesToBranch(
        prisma,
        req.auth!,
        branchId,
        input,
        getRequestContext(req),
      );
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  // Branch Departments
  router.get('/:branchId/departments', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const includeInactive = req.query.includeInactive === 'true';
      const result = await listBranchDepartments(prisma, req.auth!, branchId, includeInactive);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/:branchId/departments', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const { departmentIds } = parseWithSchema(assignBranchDepartmentsSchema, req.body);
      const result = await assignBranchDepartments(
        prisma,
        req.auth!,
        branchId,
        departmentIds,
        getRequestContext(req),
      );
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.patch(
    '/:branchId/departments/:departmentId/status',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const branchId = parseWithSchema(uuidSchema, req.params.branchId);
        const departmentId = parseWithSchema(uuidSchema, req.params.departmentId);
        const { isActive } = parseWithSchema(toggleBranchDepartmentStatusSchema, req.body);
        const result = await setBranchDepartmentStatus(
          prisma,
          req.auth!,
          branchId,
          departmentId,
          isActive,
          getRequestContext(req),
        );
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    '/:branchId/departments/:departmentId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const branchId = parseWithSchema(uuidSchema, req.params.branchId);
        const departmentId = parseWithSchema(uuidSchema, req.params.departmentId);
        const result = await removeBranchDepartment(
          prisma,
          req.auth!,
          branchId,
          departmentId,
          getRequestContext(req),
        );
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  // Branch Documents & Licences
  router.get('/:branchId/documents', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const branchId = parseWithSchema(uuidSchema, req.params.branchId);
      const query = parseWithSchema(listBranchDocumentsQuerySchema, req.query);
      const result = await listBranchDocuments(prisma, req.auth!, branchId, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/:branchId/documents',
    uploadDoc,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const branchId = parseWithSchema(uuidSchema, req.params.branchId);
        const input = parseWithSchema(uploadBranchDocumentSchema, req.body ?? {});
        const document = await uploadBranchDocument(
          prisma,
          req.auth!,
          branchId,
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
    '/:branchId/documents/:documentId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const branchId = parseWithSchema(uuidSchema, req.params.branchId);
        const documentId = parseWithSchema(uuidSchema, req.params.documentId);
        const document = await getBranchDocumentById(prisma, req.auth!, branchId, documentId);
        res.json({ document });
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/:branchId/documents/:documentId/download',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const branchId = parseWithSchema(uuidSchema, req.params.branchId);
        const documentId = parseWithSchema(uuidSchema, req.params.documentId);
        const query = parseWithSchema(downloadBranchDocumentQuerySchema, req.query);
        const result = await downloadBranchDocument(
          prisma,
          req.auth!,
          branchId,
          documentId,
          query,
          getRequestContext(req),
        );
        if (result.mode === 'url') {
          res.json(result);
          return;
        }
        res.setHeader('Content-Type', result.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(result.buffer);
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    '/:branchId/documents/:documentId',
    uploadDoc,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const branchId = parseWithSchema(uuidSchema, req.params.branchId);
        const documentId = parseWithSchema(uuidSchema, req.params.documentId);
        const input = parseWithSchema(updateBranchDocumentSchema, req.body ?? {});
        const document = await updateBranchDocument(
          prisma,
          req.auth!,
          branchId,
          documentId,
          input,
          req.file,
          getRequestContext(req),
        );
        res.json({ document });
      } catch (error) {
        next(error);
      }
    },
  );

  router.put(
    '/:branchId/documents/:documentId/replace',
    uploadDoc,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const branchId = parseWithSchema(uuidSchema, req.params.branchId);
        const documentId = parseWithSchema(uuidSchema, req.params.documentId);
        const input = parseWithSchema(updateBranchDocumentSchema, req.body ?? {});
        const document = await updateBranchDocument(
          prisma,
          req.auth!,
          branchId,
          documentId,
          input,
          req.file,
          getRequestContext(req),
        );
        res.json({ document });
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    '/:branchId/documents/:documentId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const branchId = parseWithSchema(uuidSchema, req.params.branchId);
        const documentId = parseWithSchema(uuidSchema, req.params.documentId);
        const result = await deleteBranchDocument(
          prisma,
          req.auth!,
          branchId,
          documentId,
          getRequestContext(req),
        );
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
