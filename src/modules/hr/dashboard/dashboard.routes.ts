import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../../../middleware/auth.middleware';
import { parseWithSchema } from '../../../utils/validation';
import { ensureHrBootstrap } from '../hr.bootstrap';
import { hrDashboardQuerySchema } from '../hr.validation';
import { getHrDashboard } from './dashboard.service';

export function createHrDashboardRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      await ensureHrBootstrap(prisma, req.auth!.companyId);
      const query = parseWithSchema(hrDashboardQuerySchema, req.query);
      const dashboard = await getHrDashboard(prisma, req.auth!, query);
      res.json({ dashboard });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
