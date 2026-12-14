import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../../../middleware/auth.middleware';
import { getRequestContext } from '../../../services/audit.service';
import { parseWithSchema, uuidSchema } from '../../../utils/validation';
import {
  attendanceCheckInSchema,
  attendanceCheckOutSchema,
  attendanceReportQuerySchema,
  correctAttendanceSchema,
  dailyAttendanceQuerySchema,
  listAttendanceQuerySchema,
  markAttendanceSchema,
  monthlyAttendanceQuerySchema,
  updateHrSettingsSchema,
} from '../hr.validation';
import {
  checkInAttendance,
  checkOutAttendance,
  correctAttendanceRecord,
  deleteAttendanceRecord,
  generateAttendanceReport,
  getDailyAttendanceSheet,
  getHrSettings,
  getMonthlyAttendanceSummary,
  getMyAttendanceHistory,
  listAttendanceRecords,
  markAttendanceRecord,
  updateHrSettings,
} from './attendance.service';

export function createAttendanceRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  router.get('/settings', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const settings = await getHrSettings(prisma, req.auth!);
      res.json({ settings });
    } catch (error) {
      next(error);
    }
  });

  router.put('/settings', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(updateHrSettingsSchema, req.body);
      const settings = await updateHrSettings(
        prisma,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.json({ settings });
    } catch (error) {
      next(error);
    }
  });

  // Self check-in / check-out / personal history
  router.post('/check-in', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(attendanceCheckInSchema, req.body ?? {});
      const record = await checkInAttendance(
        prisma,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.post('/check-out', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(attendanceCheckOutSchema, req.body ?? {});
      const record = await checkOutAttendance(
        prisma,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.get('/me', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listAttendanceQuerySchema, req.query);
      const result = await getMyAttendanceHistory(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // HR views & reports
  router.get('/daily', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(dailyAttendanceQuerySchema, req.query);
      const result = await getDailyAttendanceSheet(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/monthly', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(monthlyAttendanceQuerySchema, req.query);
      const result = await getMonthlyAttendanceSummary(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/reports', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(attendanceReportQuerySchema, req.query);
      const result = await generateAttendanceReport(
        prisma,
        req.auth!,
        query,
        getRequestContext(req),
      );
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

  router.get('/export', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(attendanceReportQuerySchema, {
        ...req.query,
        format: 'csv',
      });
      const result = await generateAttendanceReport(
        prisma,
        req.auth!,
        query,
        getRequestContext(req),
      );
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

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listAttendanceQuerySchema, req.query);
      const result = await listAttendanceRecords(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/mark', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(markAttendanceSchema, req.body);
      const record = await markAttendanceRecord(
        prisma,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const attendanceId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(correctAttendanceSchema, req.body);
      const record = await correctAttendanceRecord(
        prisma,
        req.auth!,
        attendanceId,
        input,
        getRequestContext(req),
      );
      res.json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const attendanceId = parseWithSchema(uuidSchema, req.params.id);
      const result = await deleteAttendanceRecord(
        prisma,
        req.auth!,
        attendanceId,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
