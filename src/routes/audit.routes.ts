import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import { listAuditLogs } from '../services/access-assignment.service';
import { listAuditLogsQuerySchema, parseWithSchema } from '../utils/validation';

export function createAuditLogRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listAuditLogsQuerySchema, req.query);
      const result = await listAuditLogs(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
