import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import { getRequestContext } from '../services/audit.service';
import {
  createRole,
  getRoleById,
  listRoles,
  setRoleActiveStatus,
  setRoleDepartmentPermissions,
  setRolePermissions,
  updateRole,
} from '../services/role.service';
import {
  createRoleSchema,
  listRolesQuerySchema,
  parseWithSchema,
  setRolePermissionsSchema,
  updateRoleSchema,
  uuidSchema,
} from '../utils/validation';

export function createRoleRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createRoleSchema, req.body);
      const role = await createRole(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ role });
    } catch (error) {
      next(error);
    }
  });

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listRolesQuerySchema, req.query);
      const result = await listRoles(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const roleId = parseWithSchema(uuidSchema, req.params.id);
      const role = await getRoleById(prisma, req.auth!, roleId);
      res.json({ role });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const roleId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateRoleSchema, req.body);
      const role = await updateRole(prisma, req.auth!, roleId, input, getRequestContext(req));
      res.json({ role });
    } catch (error) {
      next(error);
    }
  });

  router.put('/:id/permissions', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const roleId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(setRolePermissionsSchema, req.body);
      const role = await setRolePermissions(
        prisma,
        req.auth!,
        roleId,
        input.permissions,
        getRequestContext(req),
      );
      res.json({ role });
    } catch (error) {
      next(error);
    }
  });

  router.put(
    '/:id/departments/:departmentId/permissions',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const roleId = parseWithSchema(uuidSchema, req.params.id);
        const departmentId = parseWithSchema(uuidSchema, req.params.departmentId);
        const input = parseWithSchema(setRolePermissionsSchema, req.body);
        const role = await setRoleDepartmentPermissions(
          prisma,
          req.auth!,
          roleId,
          departmentId,
          input.permissions,
          getRequestContext(req),
        );
        res.json({ role });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/:id/deactivate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const roleId = parseWithSchema(uuidSchema, req.params.id);
      const role = await setRoleActiveStatus(
        prisma,
        req.auth!,
        roleId,
        false,
        getRequestContext(req),
      );
      res.json({ role });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/activate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const roleId = parseWithSchema(uuidSchema, req.params.id);
      const role = await setRoleActiveStatus(
        prisma,
        req.auth!,
        roleId,
        true,
        getRequestContext(req),
      );
      res.json({ role });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
