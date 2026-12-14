import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../../middleware/auth.middleware';
import { getRequestContext } from '../../../services/audit.service';
import { parseWithSchema, uuidSchema } from '../../../utils/validation';
import {
  allocateLeaveBalanceSchema,
  approveLeaveRequestSchema,
  cancelLeaveRequestSchema,
  createLeaveRequestSchema,
  createLeaveTypeSchema,
  listLeaveBalancesQuerySchema,
  listLeaveRequestsQuerySchema,
  listLeaveTypesQuerySchema,
  rejectLeaveRequestSchema,
  updateLeaveRequestSchema,
  updateLeaveTypeSchema,
} from '../hr.validation';
import {
  allocateLeaveBalance,
  approveLeaveRequest,
  cancelLeaveRequest,
  createLeaveRequest,
  createLeaveType,
  deleteLeaveRequest,
  deleteLeaveType,
  getLeaveRequestById,
  getMyLeaveBalances,
  getMyLeaveRequests,
  listLeaveBalances,
  listLeaveRequests,
  listLeaveTypes,
  rejectLeaveRequest,
  updateLeaveRequest,
  updateLeaveType,
} from './leave.service';

const yearQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

export function createLeaveRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  // Leave Types
  router.get('/types', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listLeaveTypesQuerySchema, req.query);
      const result = await listLeaveTypes(prisma, req.auth!, query.isActive);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/types', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createLeaveTypeSchema, req.body);
      const leaveType = await createLeaveType(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ leaveType });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/types/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const leaveTypeId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateLeaveTypeSchema, req.body);
      const leaveType = await updateLeaveType(
        prisma,
        req.auth!,
        leaveTypeId,
        input,
        getRequestContext(req),
      );
      res.json({ leaveType });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/types/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const leaveTypeId = parseWithSchema(uuidSchema, req.params.id);
      const result = await deleteLeaveType(
        prisma,
        req.auth!,
        leaveTypeId,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Self-service leave balances & requests
  router.get('/me/balances', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { year } = parseWithSchema(yearQuerySchema, req.query);
      const result = await getMyLeaveBalances(prisma, req.auth!, year);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/me/requests', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listLeaveRequestsQuerySchema, req.query);
      const result = await getMyLeaveRequests(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // HR leave balances
  router.get('/balances', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listLeaveBalancesQuerySchema, req.query);
      const result = await listLeaveBalances(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.put('/balances', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(allocateLeaveBalanceSchema, req.body);
      const balance = await allocateLeaveBalance(
        prisma,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.json({ balance });
    } catch (error) {
      next(error);
    }
  });

  // Leave requests (apply, list, export, review, cancel, edit, delete)
  router.get('/requests/export', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listLeaveRequestsQuerySchema, {
        ...req.query,
        format: 'csv',
      });
      const result = await listLeaveRequests(prisma, req.auth!, query, getRequestContext(req));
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

  router.post('/requests', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createLeaveRequestSchema, req.body);
      const leaveRequest = await createLeaveRequest(
        prisma,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ leaveRequest });
    } catch (error) {
      next(error);
    }
  });

  router.get('/requests', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listLeaveRequestsQuerySchema, req.query);
      const result = await listLeaveRequests(prisma, req.auth!, query, getRequestContext(req));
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

  router.get('/requests/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestId = parseWithSchema(uuidSchema, req.params.id);
      const leaveRequest = await getLeaveRequestById(prisma, req.auth!, requestId);
      res.json({ leaveRequest });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/requests/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateLeaveRequestSchema, req.body);
      const leaveRequest = await updateLeaveRequest(
        prisma,
        req.auth!,
        requestId,
        input,
        getRequestContext(req),
      );
      res.json({ leaveRequest });
    } catch (error) {
      next(error);
    }
  });

  router.post('/requests/:id/approve', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestId = parseWithSchema(uuidSchema, req.params.id);
      const { comment } = parseWithSchema(approveLeaveRequestSchema, req.body ?? {});
      const leaveRequest = await approveLeaveRequest(
        prisma,
        req.auth!,
        requestId,
        comment,
        getRequestContext(req),
      );
      res.json({ leaveRequest });
    } catch (error) {
      next(error);
    }
  });

  router.post('/requests/:id/reject', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestId = parseWithSchema(uuidSchema, req.params.id);
      const { reason } = parseWithSchema(rejectLeaveRequestSchema, req.body);
      const leaveRequest = await rejectLeaveRequest(
        prisma,
        req.auth!,
        requestId,
        reason,
        getRequestContext(req),
      );
      res.json({ leaveRequest });
    } catch (error) {
      next(error);
    }
  });

  router.post('/requests/:id/cancel', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestId = parseWithSchema(uuidSchema, req.params.id);
      const { reason } = parseWithSchema(cancelLeaveRequestSchema, req.body ?? {});
      const leaveRequest = await cancelLeaveRequest(
        prisma,
        req.auth!,
        requestId,
        reason,
        getRequestContext(req),
      );
      res.json({ leaveRequest });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/requests/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestId = parseWithSchema(uuidSchema, req.params.id);
      const result = await deleteLeaveRequest(
        prisma,
        req.auth!,
        requestId,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
