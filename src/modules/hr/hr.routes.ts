import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../../middleware/auth.middleware';
import { EmailSender } from '../../services/email.service';
import { SmsSender } from '../../services/sms.service';
import { createAttendanceRouter } from './attendance/attendance.routes';
import { createHrDashboardRouter } from './dashboard/dashboard.routes';
import { createDocumentsRouter } from './documents/documents.routes';
import { createHrEmployeeRouter } from './employee/employee-hr.routes';
import { ensureHrBootstrap } from './hr.bootstrap';
import { HR_MODULE_CODES } from './hr.constants';
import { createLeaveRouter } from './leave/leave.routes';
import { createPayrollRouter } from './payroll/payroll.routes';
import { createRecruitmentRouter } from '../recruitment/recruitment.routes';

export function createHrRouter(
  prisma: PrismaClient,
  emailSender: EmailSender,
  smsSender: SmsSender,
): Router {
  const router = Router();

  router.post('/bootstrap', requireAuth(prisma), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const settings = await ensureHrBootstrap(prisma, req.auth!.companyId);
      res.json({
        initialized: true,
        modules: Object.values(HR_MODULE_CODES),
        settings,
      });
    } catch (error) {
      next(error);
    }
  });

  router.use('/dashboard', createHrDashboardRouter(prisma));
  router.use('/employees', createHrEmployeeRouter(prisma, emailSender, smsSender));
  router.use('/attendance', createAttendanceRouter(prisma));
  router.use('/leaves', createLeaveRouter(prisma));
  router.use('/documents', createDocumentsRouter(prisma));
  router.use('/payroll', createPayrollRouter(prisma));
  router.use('/recruitment', createRecruitmentRouter(prisma, emailSender, smsSender));

  return router;
}
