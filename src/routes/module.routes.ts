import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import { requirePermission } from '../middleware/permission.middleware';
import { getRequestContext } from '../services/audit.service';
import {
  createModule,
  getModuleById,
  listModules,
  setModuleActiveStatus,
  updateModule,
} from '../services/module.service';
import { PermissionAction } from '../services/permission.service';
import {
  createModuleSchema,
  listModulesQuerySchema,
  parseWithSchema,
  updateModuleSchema,
  uuidSchema,
} from '../utils/validation';

export function createModuleRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createModuleSchema, req.body);
      const mod = await createModule(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ module: mod });
    } catch (error) {
      next(error);
    }
  });

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listModulesQuerySchema, req.query);
      const result = await listModules(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const moduleId = parseWithSchema(uuidSchema, req.params.id);
      const mod = await getModuleById(prisma, req.auth!, moduleId);
      res.json({ module: mod });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const moduleId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateModuleSchema, req.body);
      const mod = await updateModule(prisma, req.auth!, moduleId, input, getRequestContext(req));
      res.json({ module: mod });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/deactivate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const moduleId = parseWithSchema(uuidSchema, req.params.id);
      const mod = await setModuleActiveStatus(
        prisma,
        req.auth!,
        moduleId,
        false,
        getRequestContext(req),
      );
      res.json({ module: mod });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/activate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const moduleId = parseWithSchema(uuidSchema, req.params.id);
      const mod = await setModuleActiveStatus(
        prisma,
        req.auth!,
        moduleId,
        true,
        getRequestContext(req),
      );
      res.json({ module: mod });
    } catch (error) {
      next(error);
    }
  });

  const dynamicActionGuard = (action: PermissionAction) =>
    requirePermission(prisma, {
      moduleCode: (req) => String(req.params.moduleCode ?? '').toUpperCase(),
      action,
      resolveDepartmentId: (req) =>
        typeof req.params.departmentId === 'string' ? req.params.departmentId : undefined,
    });

  // Dynamic module-department backend enforcement endpoints using requirePermission middleware
  router.get(
    '/:moduleCode/departments/:departmentId/access',
    dynamicActionGuard('READ'),
    (req: Request, res: Response) => {
      res.json({
        authorized: true,
        action: 'READ',
        moduleCode: String(req.params.moduleCode).toUpperCase(),
        departmentId: req.params.departmentId,
      });
    },
  );

  router.post(
    '/:moduleCode/departments/:departmentId/access',
    dynamicActionGuard('WRITE'),
    (req: Request, res: Response) => {
      res.json({
        authorized: true,
        action: 'WRITE',
        moduleCode: String(req.params.moduleCode).toUpperCase(),
        departmentId: req.params.departmentId,
      });
    },
  );

  router.patch(
    '/:moduleCode/departments/:departmentId/access',
    dynamicActionGuard('EDIT'),
    (req: Request, res: Response) => {
      res.json({
        authorized: true,
        action: 'EDIT',
        moduleCode: String(req.params.moduleCode).toUpperCase(),
        departmentId: req.params.departmentId,
      });
    },
  );

  router.delete(
    '/:moduleCode/departments/:departmentId/access',
    dynamicActionGuard('DELETE'),
    (req: Request, res: Response) => {
      res.json({
        authorized: true,
        action: 'DELETE',
        moduleCode: String(req.params.moduleCode).toUpperCase(),
        departmentId: req.params.departmentId,
      });
    },
  );

  router.post(
    '/:moduleCode/departments/:departmentId/approve',
    dynamicActionGuard('APPROVE'),
    (req: Request, res: Response) => {
      res.json({
        authorized: true,
        action: 'APPROVE',
        moduleCode: String(req.params.moduleCode).toUpperCase(),
        departmentId: req.params.departmentId,
      });
    },
  );

  router.get(
    '/:moduleCode/departments/:departmentId/export',
    dynamicActionGuard('EXPORT'),
    (req: Request, res: Response) => {
      res.json({
        authorized: true,
        action: 'EXPORT',
        moduleCode: String(req.params.moduleCode).toUpperCase(),
        departmentId: req.params.departmentId,
      });
    },
  );

  return router;
}
