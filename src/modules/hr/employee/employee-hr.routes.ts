import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../../middleware/auth.middleware';
import { getRequestContext } from '../../../services/audit.service';
import { EmailSender } from '../../../services/email.service';
import {
  createEmployee,
  getEmployeeById,
  getEmployeePhotoAccess,
  listEmployees,
  setEmployeeActiveStatus,
  updateEmployee,
} from '../../../services/employee.service';
import { SmsSender } from '../../../services/sms.service';
import { ValidationError } from '../../../utils/errors';
import {
  createEmployeePhotoUploadMiddleware,
  createEmployeeDocumentUploadMiddleware,
  removeStoredPhotoSafe,
  uploadEmployeePhotoToStorage,
} from '../../../utils/upload';
import {
  createEmployeeSchema,
  listEmployeesQuerySchema,
  parseWithSchema,
  updateEmployeeSchema,
  uuidSchema,
} from '../../../utils/validation';
import { listEmployeeDocuments, uploadEmployeeDocument } from '../documents/documents.service';
import {
  listEmployeeDocumentsQuerySchema,
  uploadEmployeeDocumentSchema,
} from '../documents/documents.validation';
import { ensureHrBootstrap } from '../hr.bootstrap';
import { employeeScanQuerySchema, idCardDownloadQuerySchema } from '../hr.validation';
import {
  getSalaryStructureByEmployeeId,
  listPayrollRecords,
  upsertSalaryStructure,
} from '../payroll/payroll.service';
import {
  listPayrollRecordsQuerySchema,
  upsertSalaryStructureSchema,
} from '../payroll/payroll.validation';
import { deleteHrEmployee, exportHrEmployees } from './employee-hr.service';
import {
  getEmployeeIdCard,
  renderEmployeeIdCardDownload,
  resolveScannedEmployeeProfile,
} from './id-card.service';

const toggleStatusBodySchema = z.object({
  isActive: z.boolean(),
});

const exportEmployeesQuerySchema = listEmployeesQuerySchema.omit({ page: true, limit: true }).extend({
  format: z.enum(['json', 'csv']).default('json'),
});

export function createHrEmployeeRouter(
  prisma: PrismaClient,
  emailSender: EmailSender,
  smsSender: SmsSender,
): Router {
  const router = Router();
  const uploadPhoto = createEmployeePhotoUploadMiddleware();
  const uploadDoc = createEmployeeDocumentUploadMiddleware();

  router.use(requireAuth(prisma));

  router.get('/scan', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const { code } = parseWithSchema(employeeScanQuerySchema, req.query);
      const employee = await resolveScannedEmployeeProfile(
        prisma,
        req.auth!,
        code,
        getRequestContext(req),
      );
      res.json({ employee });
    } catch (error) {
      next(error);
    }
  });

  router.get('/export', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const query = parseWithSchema(exportEmployeesQuerySchema, req.query);
      const { format, ...filters } = query;
      const result = await exportHrEmployees(
        prisma,
        req.auth!,
        filters,
        format,
        getRequestContext(req),
      );
      if (
        'body' in result &&
        typeof result.body === 'string' &&
        typeof result.contentType === 'string'
      ) {
        res.setHeader('Content-Type', result.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
        res.send(result.body);
        return;
      }
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const query = parseWithSchema(listEmployeesQuerySchema, req.query);
      const result = await listEmployees(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/', uploadPhoto, async (req: Request, res: Response, next: NextFunction) => {
    let uploadedPhotoUrl: string | undefined;
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const uploaded = await uploadEmployeePhotoToStorage(req.file);
      uploadedPhotoUrl = uploaded?.photoUrl;
      const rawBody =
        req.body && typeof req.body === 'object'
          ? {
              ...req.body,
              ...(uploadedPhotoUrl ? { photoUrl: uploadedPhotoUrl } : {}),
            }
          : req.body;

      const input = parseWithSchema(createEmployeeSchema, rawBody);
      const result = await createEmployee(
        prisma,
        emailSender,
        smsSender,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.status(201).json(result);
    } catch (error) {
      await removeStoredPhotoSafe(uploadedPhotoUrl);
      next(error);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const employee = await getEmployeeById(prisma, req.auth!, employeeId);
      res.json({ employee });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/photo', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const delivery = req.query.delivery === 'url' ? 'url' : 'stream';
      const result = await getEmployeePhotoAccess(prisma, req.auth!, employeeId, delivery);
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

  router.patch('/:id', uploadPhoto, async (req: Request, res: Response, next: NextFunction) => {
    let uploadedPhotoUrl: string | undefined;
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const uploaded = await uploadEmployeePhotoToStorage(req.file);
      uploadedPhotoUrl = uploaded?.photoUrl;
      const rawBody =
        req.body && typeof req.body === 'object'
          ? {
              ...req.body,
              ...(uploadedPhotoUrl ? { photoUrl: uploadedPhotoUrl } : {}),
            }
          : req.body;

      const input = parseWithSchema(updateEmployeeSchema, rawBody);
      if (!Object.values(input).some((v) => v !== undefined)) {
        throw new ValidationError('At least one field or photo must be provided for update');
      }

      const employee = await updateEmployee(
        prisma,
        req.auth!,
        employeeId,
        input,
        getRequestContext(req),
      );
      res.json({ employee });
    } catch (error) {
      await removeStoredPhotoSafe(uploadedPhotoUrl);
      next(error);
    }
  });

  router.patch('/:id/status', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const { isActive } = parseWithSchema(toggleStatusBodySchema, req.body);
      const employee = await setEmployeeActiveStatus(
        prisma,
        req.auth!,
        employeeId,
        isActive,
        getRequestContext(req),
      );
      res.json({ employee });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/activate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const employee = await setEmployeeActiveStatus(
        prisma,
        req.auth!,
        employeeId,
        true,
        getRequestContext(req),
      );
      res.json({ employee });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/deactivate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const employee = await setEmployeeActiveStatus(
        prisma,
        req.auth!,
        employeeId,
        false,
        getRequestContext(req),
      );
      res.json({ employee });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const result = await deleteHrEmployee(
        prisma,
        req.auth!,
        employeeId,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/id-card', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const idCard = await getEmployeeIdCard(
        prisma,
        req.auth!,
        employeeId,
        getRequestContext(req),
      );
      res.json({ idCard });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/id-card/regenerate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const idCard = await getEmployeeIdCard(
        prisma,
        req.auth!,
        employeeId,
        getRequestContext(req),
      );
      res.json({ regenerated: true, idCard });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/id-card/download', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const { format } = parseWithSchema(idCardDownloadQuerySchema, req.query);
      const file = await renderEmployeeIdCardDownload(
        prisma,
        req.auth!,
        employeeId,
        format,
        getRequestContext(req),
      );
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
      res.send(file.body);
    } catch (error) {
      next(error);
    }
  });

  // Employee-wise documents convenience routes
  router.get('/:id/documents', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const query = parseWithSchema(listEmployeeDocumentsQuerySchema, {
        ...req.query,
        employeeId,
      });
      const result = await listEmployeeDocuments(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/documents', uploadDoc, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(uploadEmployeeDocumentSchema, {
        ...(req.body ?? {}),
        employeeId,
      });
      const document = await uploadEmployeeDocument(
        prisma,
        req.auth!,
        req.file,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ document });
    } catch (error) {
      next(error);
    }
  });

  // Employee-wise salary & payroll convenience routes
  router.get('/:id/salary-structure', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const salaryStructure = await getSalaryStructureByEmployeeId(prisma, req.auth!, employeeId);
      res.json({ salaryStructure });
    } catch (error) {
      next(error);
    }
  });

  router.put('/:id/salary-structure', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(upsertSalaryStructureSchema, req.body);
      const salaryStructure = await upsertSalaryStructure(
        prisma,
        req.auth!,
        employeeId,
        input,
        getRequestContext(req),
      );
      res.json({ salaryStructure });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/payroll', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const query = parseWithSchema(listPayrollRecordsQuerySchema, {
        ...req.query,
        employeeId,
      });
      const result = await listPayrollRecords(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
