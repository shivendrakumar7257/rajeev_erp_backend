import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import {
  addEmployeeDepartments,
  assignEmployeeRolesInDepartment,
  getEmployeeAccessSummary,
  removeEmployeeDepartment,
  removeEmployeeRoleInDepartment,
  replaceEmployeeRolesInDepartment,
  setEmployeeDepartmentPermissions,
  syncEmployeeDepartments,
} from '../services/access-assignment.service';
import { getRequestContext } from '../services/audit.service';
import { EmailSender } from '../services/email.service';
import {
  createEmployee,
  getEmployeeById,
  getEmployeePhotoAccess,
  listEmployees,
  resetEmployeePassword,
  setEmployeeActiveStatus,
  updateEmployee,
} from '../services/employee.service';
import { SmsSender } from '../services/sms.service';
import { ValidationError } from '../utils/errors';
import {
  createEmployeePhotoUploadMiddleware,
  removeStoredPhotoSafe,
  uploadEmployeePhotoToStorage,
} from '../utils/upload';
import {
  assignEmployeeRolesSchema,
  createEmployeeSchema,
  listEmployeesQuerySchema,
  parseWithSchema,
  replaceDepartmentRolesSchema,
  setUserDepartmentPermissionsSchema,
  syncEmployeeDepartmentsSchema,
  updateEmployeeSchema,
  uuidSchema,
} from '../utils/validation';
import { serializeEffectiveAccess } from './permission.routes';

export function createEmployeeRouter(
  prisma: PrismaClient,
  emailSender: EmailSender,
  smsSender: SmsSender,
): Router {
  const router = Router();
  const uploadPhoto = createEmployeePhotoUploadMiddleware();

  router.use(requireAuth(prisma));

  router.post('/', uploadPhoto, async (req: Request, res: Response, next: NextFunction) => {
    let uploadedPhotoUrl: string | undefined;
    try {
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

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listEmployeesQuerySchema, req.query);
      const result = await listEmployees(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const employee = await getEmployeeById(prisma, req.auth!, employeeId);
      res.json({ employee });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/photo', async (req: Request, res: Response, next: NextFunction) => {
    try {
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

  router.post('/:id/deactivate', async (req: Request, res: Response, next: NextFunction) => {
    try {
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

  router.post('/:id/activate', async (req: Request, res: Response, next: NextFunction) => {
    try {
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

  router.post('/:id/reset-password', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const result = await resetEmployeePassword(
        prisma,
        emailSender,
        smsSender,
        req.auth!,
        employeeId,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/access', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const access = await getEmployeeAccessSummary(prisma, req.auth!, employeeId);
      res.json({ access: serializeEffectiveAccess(access) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/permissions', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const access = await getEmployeeAccessSummary(prisma, req.auth!, employeeId);
      res.json({ access: serializeEffectiveAccess(access) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/roles', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const access = await getEmployeeAccessSummary(prisma, req.auth!, employeeId);
      res.json({
        departments: access.departments.map((d) => ({
          departmentId: d.departmentId,
          departmentName: d.departmentName,
          departmentCode: d.departmentCode,
          isPrimary: d.isPrimary,
          roles: d.roles,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.put('/:id/departments', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(syncEmployeeDepartmentsSchema, req.body);
      const access = await syncEmployeeDepartments(
        prisma,
        req.auth!,
        employeeId,
        input,
        getRequestContext(req),
      );
      res.json({ access: serializeEffectiveAccess(access) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/departments', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(syncEmployeeDepartmentsSchema, req.body);
      const access = await addEmployeeDepartments(
        prisma,
        req.auth!,
        employeeId,
        input,
        getRequestContext(req),
      );
      res.json({ access: serializeEffectiveAccess(access) });
    } catch (error) {
      next(error);
    }
  });

  router.delete(
    '/:id/departments/:departmentId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const employeeId = parseWithSchema(uuidSchema, req.params.id);
        const departmentId = parseWithSchema(uuidSchema, req.params.departmentId);
        const access = await removeEmployeeDepartment(
          prisma,
          req.auth!,
          employeeId,
          departmentId,
          getRequestContext(req),
        );
        res.json({ access: serializeEffectiveAccess(access) });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/:id/roles', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(assignEmployeeRolesSchema, req.body);
      const access = await assignEmployeeRolesInDepartment(
        prisma,
        req.auth!,
        employeeId,
        input.departmentId,
        input.roleIds,
        getRequestContext(req),
      );
      res.json({ access: serializeEffectiveAccess(access) });
    } catch (error) {
      next(error);
    }
  });

  router.put(
    '/:id/departments/:departmentId/roles',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const employeeId = parseWithSchema(uuidSchema, req.params.id);
        const departmentId = parseWithSchema(uuidSchema, req.params.departmentId);
        const input = parseWithSchema(replaceDepartmentRolesSchema, req.body);
        const access = await replaceEmployeeRolesInDepartment(
          prisma,
          req.auth!,
          employeeId,
          departmentId,
          input.roleIds,
          getRequestContext(req),
        );
        res.json({ access: serializeEffectiveAccess(access) });
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    '/:id/departments/:departmentId/roles/:roleId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const employeeId = parseWithSchema(uuidSchema, req.params.id);
        const departmentId = parseWithSchema(uuidSchema, req.params.departmentId);
        const roleId = parseWithSchema(uuidSchema, req.params.roleId);
        const access = await removeEmployeeRoleInDepartment(
          prisma,
          req.auth!,
          employeeId,
          departmentId,
          roleId,
          getRequestContext(req),
        );
        res.json({ access: serializeEffectiveAccess(access) });
      } catch (error) {
        next(error);
      }
    },
  );

  router.put(
    '/:id/departments/:departmentId/permissions',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const employeeId = parseWithSchema(uuidSchema, req.params.id);
        const departmentId = parseWithSchema(uuidSchema, req.params.departmentId);
        const input = parseWithSchema(setUserDepartmentPermissionsSchema, req.body);
        const access = await setEmployeeDepartmentPermissions(
          prisma,
          req.auth!,
          employeeId,
          departmentId,
          input.permissions,
          getRequestContext(req),
        );
        res.json({ access: serializeEffectiveAccess(access) });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
