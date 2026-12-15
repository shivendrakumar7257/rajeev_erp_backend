import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../../middleware/auth.middleware';
import { getRequestContext } from '../../services/audit.service';
import { parseWithSchema, uuidSchema } from '../../utils/validation';
import {
  createDesignationSchema,
  listDesignationsQuerySchema,
  toggleBranchStatusSchema,
  updateDesignationSchema,
} from './branch.validation';
import {
  createDesignation,
  getDesignationById,
  listDesignations,
  setDesignationStatus,
  updateDesignation,
} from './designation.service';

export function createDesignationRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listDesignationsQuerySchema, req.query);
      const result = await listDesignations(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createDesignationSchema, req.body);
      const designation = await createDesignation(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ designation });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseWithSchema(uuidSchema, req.params.id);
      const designation = await getDesignationById(prisma, req.auth!, id);
      res.json({ designation });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateDesignationSchema, req.body);
      const designation = await updateDesignation(
        prisma,
        req.auth!,
        id,
        input,
        getRequestContext(req),
      );
      res.json({ designation });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id/status', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseWithSchema(uuidSchema, req.params.id);
      const { isActive } = parseWithSchema(toggleBranchStatusSchema, req.body);
      const designation = await setDesignationStatus(
        prisma,
        req.auth!,
        id,
        isActive,
        getRequestContext(req),
      );
      res.json({ designation });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/activate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseWithSchema(uuidSchema, req.params.id);
      const designation = await setDesignationStatus(
        prisma,
        req.auth!,
        id,
        true,
        getRequestContext(req),
      );
      res.json({ designation });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/deactivate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseWithSchema(uuidSchema, req.params.id);
      const designation = await setDesignationStatus(
        prisma,
        req.auth!,
        id,
        false,
        getRequestContext(req),
      );
      res.json({ designation });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
