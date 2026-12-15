import { PrismaClient } from '@prisma/client';
import express, { Express, NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { createAdminRouter } from './routes/admin.routes';
import { createAuditLogRouter } from './routes/audit.routes';
import { createAuthRouter } from './routes/auth.routes';
import { createDepartmentRouter } from './routes/department.routes';
import { createEmployeeRouter } from './routes/employee.routes';
import { createModuleRouter } from './routes/module.routes';
import { createPermissionRouter } from './routes/permission.routes';
import { createRoleRouter } from './routes/role.routes';
import { createBranchRouter } from './modules/branch/branch.routes';
import { createConsultationFeeRouter } from './modules/branch/consultation-fee.routes';
import { createDesignationRouter } from './modules/branch/designation.routes';
import { createHrRouter } from './modules/hr/hr.routes';
import { registerBuiltinApprovalHandlers } from './modules/workflow/hr-approval-handlers';
import { registerRecruitmentApprovalHandlers } from './modules/recruitment/recruitment-approval-handlers';
import {
  createApprovalsRouter,
  createNotificationsRouter,
  createTasksRouter,
  createWorkflowConfigRouter,
} from './modules/workflow/workflow.routes';
import { createDefaultEmailSender, EmailSender } from './services/email.service';
import { OtpSender } from './services/otp.service';
import { createDefaultSmsSender, SmsOtpSender, SmsSender } from './services/sms.service';
import { AppError } from './utils/errors';
import { getEmployeeUploadDirectory } from './utils/upload';
import { isProductionStorageMode } from './services/storage.service';

export interface CreateAppOptions {
  prisma: PrismaClient;
  otpSender?: OtpSender;
  emailSender?: EmailSender;
  smsSender?: SmsSender;
}

export function createApp({
  prisma,
  otpSender,
  emailSender = createDefaultEmailSender(),
  smsSender = createDefaultSmsSender(),
}: CreateAppOptions): Express {
  const resolvedOtpSender = otpSender ?? new SmsOtpSender(smsSender);
  registerBuiltinApprovalHandlers();
  registerRecruitmentApprovalHandlers();
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(express.json({ limit: '64kb' }));

  if (!isProductionStorageMode()) {
    app.use('/uploads/employees', express.static(getEmployeeUploadDirectory()));
  }

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  app.use('/api/auth', createAuthRouter(prisma, resolvedOtpSender));
  app.use('/api/admins', createAdminRouter(prisma, emailSender));
  app.use('/api/departments', createDepartmentRouter(prisma));
  app.use('/api/employees', createEmployeeRouter(prisma, emailSender, smsSender));
  app.use('/api/branches', createBranchRouter(prisma));
  app.use('/api/designations', createDesignationRouter(prisma));
  app.use('/api/consultation-fees', createConsultationFeeRouter(prisma));
  app.use('/api/hr', createHrRouter(prisma, emailSender, smsSender));
  app.use('/api/workflows', createWorkflowConfigRouter(prisma, { emailSender, smsSender }));
  app.use('/api/approvals', createApprovalsRouter(prisma, { emailSender, smsSender }));
  app.use('/api/tasks', createTasksRouter(prisma, { emailSender, smsSender }));
  app.use('/api/notifications', createNotificationsRouter(prisma));
  app.use('/api/modules', createModuleRouter(prisma));
  app.use('/api/roles', createRoleRouter(prisma));
  app.use('/api/permissions', createPermissionRouter(prisma));
  app.use('/api/audit-logs', createAuditLogRouter(prisma));

  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
      },
    });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
        },
      });
      return;
    }

    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Malformed JSON request body',
        },
      });
      return;
    }

    console.error('Unhandled application error:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
      },
    });
  });

  return app;
}
