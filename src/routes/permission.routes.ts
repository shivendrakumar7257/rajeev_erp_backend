import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import {
  getUserEffectiveAccess,
  UserEffectiveAccess,
  verifyPermissionsCheckService,
} from '../services/permission.service';
import { checkPermissionInputSchema, parseWithSchema } from '../utils/validation';

export function serializeEffectiveAccess(access: UserEffectiveAccess) {
  return {
    userId: access.userId,
    companyId: access.companyId,
    role: access.role,
    adminAccessMode: access.adminAccessMode,
    isUnrestricted: access.isUnrestricted,
    departments: access.departments,
  };
}

export function createPermissionRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  router.get('/me', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const access = await getUserEffectiveAccess(
        prisma,
        req.auth!.companyId,
        req.auth!.userId,
      );
      res.json({ access: serializeEffectiveAccess(access) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/check', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(checkPermissionInputSchema, req.body);
      const result = await verifyPermissionsCheckService(prisma, req.auth!, input);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
