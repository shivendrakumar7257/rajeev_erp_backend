import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../../middleware/auth.middleware';
import { getRequestContext } from '../../services/audit.service';
import { parseWithSchema, uuidSchema } from '../../utils/validation';
import {
  createConsultationFeeSchema,
  listConsultationFeesQuerySchema,
  updateConsultationFeeSchema,
} from './branch.validation';
import {
  createConsultationFee,
  deleteConsultationFee,
  getConsultationFeeById,
  getConsultationFeeHistory,
  listConsultationFees,
  updateConsultationFee,
} from './consultation-fee.service';

export function createConsultationFeeRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listConsultationFeesQuerySchema, req.query);
      const result = await listConsultationFees(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createConsultationFeeSchema, req.body);
      const fee = await createConsultationFee(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ fee });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseWithSchema(uuidSchema, req.params.id);
      const fee = await getConsultationFeeById(prisma, req.auth!, id);
      res.json({ fee });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/history', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseWithSchema(uuidSchema, req.params.id);
      const result = await getConsultationFeeHistory(prisma, req.auth!, id);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateConsultationFeeSchema, req.body);
      const fee = await updateConsultationFee(
        prisma,
        req.auth!,
        id,
        input,
        getRequestContext(req),
      );
      res.json({ fee });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseWithSchema(uuidSchema, req.params.id);
      const fee = await deleteConsultationFee(prisma, req.auth!, id, getRequestContext(req));
      res.json({ fee });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
