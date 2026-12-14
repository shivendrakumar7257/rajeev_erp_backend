import { PrismaClient, UserRole } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth, requireRoles } from '../middleware/auth.middleware';
import {
  getAdminAccessSummary,
  updateAdminAccess,
} from '../services/access-assignment.service';
import {
  createAdmin,
  getAdminById,
  listAdmins,
  resetAdminPassword,
  setAdminActiveStatus,
  updateAdmin,
} from '../services/admin.service';
import { getRequestContext } from '../services/audit.service';
import { EmailSender } from '../services/email.service';
import {
  createAdminWithAccessSchema,
  listAdminsQuerySchema,
  parseWithSchema,
  updateAdminAccessSchema,
  updateAdminSchema,
  uuidSchema,
} from '../utils/validation';
import { serializeEffectiveAccess } from './permission.routes';

export function createAdminRouter(prisma: PrismaClient, emailSender: EmailSender): Router {
  const router = Router();

  router.use(requireAuth(prisma), requireRoles(UserRole.SUPER_ADMIN));

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createAdminWithAccessSchema, req.body);
      const result = await createAdmin(
        prisma,
        emailSender,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listAdminsQuerySchema, req.query);
      const result = await listAdmins(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adminId = parseWithSchema(uuidSchema, req.params.id);
      const admin = await getAdminById(prisma, req.auth!, adminId);
      res.json({ admin });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adminId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateAdminSchema, req.body);
      const admin = await updateAdmin(
        prisma,
        req.auth!,
        adminId,
        input,
        getRequestContext(req),
      );
      res.json({ admin });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/deactivate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adminId = parseWithSchema(uuidSchema, req.params.id);
      const admin = await setAdminActiveStatus(
        prisma,
        req.auth!,
        adminId,
        false,
        getRequestContext(req),
      );
      res.json({ admin });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/activate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adminId = parseWithSchema(uuidSchema, req.params.id);
      const admin = await setAdminActiveStatus(
        prisma,
        req.auth!,
        adminId,
        true,
        getRequestContext(req),
      );
      res.json({ admin });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/reset-password', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adminId = parseWithSchema(uuidSchema, req.params.id);
      const result = await resetAdminPassword(
        prisma,
        emailSender,
        req.auth!,
        adminId,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/access', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adminId = parseWithSchema(uuidSchema, req.params.id);
      const access = await getAdminAccessSummary(prisma, req.auth!, adminId);
      res.json({ access: serializeEffectiveAccess(access) });
    } catch (error) {
      next(error);
    }
  });

  router.put('/:id/access', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adminId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateAdminAccessSchema, req.body);
      const access = await updateAdminAccess(
        prisma,
        req.auth!,
        adminId,
        input,
        getRequestContext(req),
      );
      res.json({ access: serializeEffectiveAccess(access) });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
