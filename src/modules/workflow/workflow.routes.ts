import { PrismaClient, ScheduledJobStatus } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../../middleware/auth.middleware';
import { getRequestContext } from '../../services/audit.service';
import { EmailSender } from '../../services/email.service';
import { hasFullCompanyAuthority } from '../../services/permission.service';
import { SmsSender } from '../../services/sms.service';
import { ForbiddenError } from '../../utils/errors';
import { createDocumentFileUploadMiddleware } from '../../utils/upload';
import { parseWithSchema, uuidSchema } from '../../utils/validation';
import {
  approveApprovalRequest,
  cancelApprovalRequest,
  getApprovalById,
  getApprovalHistory,
  listApprovals,
  listPendingApprovalsForActor,
  rejectApprovalRequest,
  resubmitApprovalRequest,
  returnApprovalRequestForCorrection,
  submitApprovalRequest,
} from './approval.service';
import { listMyNotifications, markNotificationRead } from './notification-dispatcher.service';
import {
  createEscalationRule,
  createReminderRule,
  listEscalationRules,
  listReminderRules,
  listScheduledJobs,
  processDueScheduledJobs,
  updateEscalationRule,
  updateReminderRule,
} from './scheduler.service';
import {
  addTaskComment,
  createTask,
  getTaskAttachmentDownload,
  getTaskById,
  getTaskHistory,
  getWorkflowAndTaskDashboard,
  listTaskComments,
  listTasks,
  reassignTask,
  transitionTaskStatus,
  uploadTaskAttachment,
  updateTask,
} from './task.service';
import {
  createWorkflow,
  getWorkflowById,
  getWorkflowSteps,
  listWorkflows,
  replaceWorkflowSteps,
  toggleWorkflowStatus,
  updateWorkflow,
} from './workflow.service';
import {
  approveStepSchema,
  cancelApprovalSchema,
  createEscalationRuleSchema,
  createReminderRuleSchema,
  createTaskCommentSchema,
  createTaskSchema,
  createWorkflowSchema,
  listApprovalsQuerySchema,
  listNotificationsQuerySchema,
  listTasksQuerySchema,
  listWorkflowsQuerySchema,
  reassignTaskSchema,
  rejectOrReturnStepSchema,
  replaceWorkflowStepsSchema,
  resubmitApprovalSchema,
  submitApprovalRequestSchema,
  taskDashboardQuerySchema,
  updateEscalationRuleSchema,
  updateReminderRuleSchema,
  updateTaskSchema,
  updateTaskStatusSchema,
  updateWorkflowSchema,
  workflowStatusSchema,
} from './workflow.validation';

export function createWorkflowConfigRouter(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
): Router {
  const router = Router();
  router.use(requireAuth(prisma));

  // Reminder rules under /api/workflows/reminders
  router.get('/reminders', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const items = await listReminderRules(prisma, req.auth!);
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.post('/reminders', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createReminderRuleSchema, req.body);
      const rule = await createReminderRule(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ rule });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/reminders/:ruleId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ruleId = parseWithSchema(uuidSchema, req.params.ruleId);
      const input = parseWithSchema(updateReminderRuleSchema, req.body);
      const rule = await updateReminderRule(prisma, req.auth!, ruleId, input, getRequestContext(req));
      res.json({ rule });
    } catch (error) {
      next(error);
    }
  });

  // Escalation rules under /api/workflows/escalations
  router.get('/escalations', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const items = await listEscalationRules(prisma, req.auth!);
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.post('/escalations', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createEscalationRuleSchema, req.body);
      const rule = await createEscalationRule(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ rule });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/escalations/:ruleId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ruleId = parseWithSchema(uuidSchema, req.params.ruleId);
      const input = parseWithSchema(updateEscalationRuleSchema, req.body);
      const rule = await updateEscalationRule(prisma, req.auth!, ruleId, input, getRequestContext(req));
      res.json({ rule });
    } catch (error) {
      next(error);
    }
  });

  // Scheduled jobs inspection & manual trigger for authorized admins
  router.get('/jobs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const status = typeof req.query.status === 'string'
        ? (req.query.status as ScheduledJobStatus)
        : undefined;
      const items = await listScheduledJobs(prisma, req.auth!, { status });
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.post('/jobs/process', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!hasFullCompanyAuthority(req.auth!)) {
        throw new ForbiddenError('Only Super Admin or Admin can trigger scheduled jobs', 'ADMIN_REQUIRED');
      }
      const asOf =
        typeof req.body?.asOf === 'string' && !Number.isNaN(new Date(req.body.asOf).getTime())
          ? new Date(req.body.asOf)
          : new Date();
      const result = await processDueScheduledJobs(prisma, deps, { asOf });
      res.json({ result });
    } catch (error) {
      next(error);
    }
  });

  // Core Workflow CRUD & Versioned Steps
  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listWorkflowsQuerySchema, req.query);
      const result = await listWorkflows(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createWorkflowSchema, req.body);
      const workflow = await createWorkflow(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ workflow });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:workflowId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workflowId = parseWithSchema(uuidSchema, req.params.workflowId);
      const workflow = await getWorkflowById(prisma, req.auth!, workflowId);
      res.json({ workflow });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:workflowId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workflowId = parseWithSchema(uuidSchema, req.params.workflowId);
      const input = parseWithSchema(updateWorkflowSchema, req.body);
      const workflow = await updateWorkflow(prisma, req.auth!, workflowId, input, getRequestContext(req));
      res.json({ workflow });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:workflowId/status', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workflowId = parseWithSchema(uuidSchema, req.params.workflowId);
      const { isActive } = parseWithSchema(workflowStatusSchema, req.body);
      const workflow = await toggleWorkflowStatus(prisma, req.auth!, workflowId, isActive, getRequestContext(req));
      res.json({ workflow });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:workflowId/steps', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workflowId = parseWithSchema(uuidSchema, req.params.workflowId);
      const result = await getWorkflowSteps(prisma, req.auth!, workflowId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.put('/:workflowId/steps', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workflowId = parseWithSchema(uuidSchema, req.params.workflowId);
      const input = parseWithSchema(replaceWorkflowStepsSchema, req.body);
      const result = await replaceWorkflowSteps(prisma, req.auth!, workflowId, input, getRequestContext(req));
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export function createApprovalsRouter(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
): Router {
  const router = Router();
  router.use(requireAuth(prisma));

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listApprovalsQuerySchema, req.query);
      const result = await listApprovals(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(submitApprovalRequestSchema, req.body);
      const approval = await submitApprovalRequest(prisma, deps, req.auth!, input, getRequestContext(req));
      res.status(201).json({ approval });
    } catch (error) {
      next(error);
    }
  });

  router.post('/submit', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(submitApprovalRequestSchema, req.body);
      const approval = await submitApprovalRequest(prisma, deps, req.auth!, input, getRequestContext(req));
      res.status(201).json({ approval });
    } catch (error) {
      next(error);
    }
  });

  router.get('/my-requests', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listApprovalsQuerySchema, req.query);
      const result = await listApprovals(prisma, req.auth!, { ...query, onlyMine: true });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/pending', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listApprovalsQuerySchema, req.query);
      const result = await listPendingApprovalsForActor(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:approvalId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const approvalId = parseWithSchema(uuidSchema, req.params.approvalId);
      const approval = await getApprovalById(prisma, req.auth!, approvalId);
      res.json({ approval });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:approvalId/approve', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const approvalId = parseWithSchema(uuidSchema, req.params.approvalId);
      const input = parseWithSchema(approveStepSchema, req.body ?? {});
      const approval = await approveApprovalRequest(
        prisma,
        deps,
        req.auth!,
        approvalId,
        input,
        getRequestContext(req),
      );
      res.json({ approval });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:approvalId/reject', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const approvalId = parseWithSchema(uuidSchema, req.params.approvalId);
      const input = parseWithSchema(rejectOrReturnStepSchema, req.body);
      const approval = await rejectApprovalRequest(
        prisma,
        deps,
        req.auth!,
        approvalId,
        input,
        getRequestContext(req),
      );
      res.json({ approval });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:approvalId/return', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const approvalId = parseWithSchema(uuidSchema, req.params.approvalId);
      const input = parseWithSchema(rejectOrReturnStepSchema, req.body);
      const approval = await returnApprovalRequestForCorrection(
        prisma,
        deps,
        req.auth!,
        approvalId,
        input,
        getRequestContext(req),
      );
      res.json({ approval });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:approvalId/resubmit', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const approvalId = parseWithSchema(uuidSchema, req.params.approvalId);
      const input = parseWithSchema(resubmitApprovalSchema, req.body ?? {});
      const approval = await resubmitApprovalRequest(
        prisma,
        deps,
        req.auth!,
        approvalId,
        input,
        getRequestContext(req),
      );
      res.json({ approval });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:approvalId/cancel', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const approvalId = parseWithSchema(uuidSchema, req.params.approvalId);
      const input = parseWithSchema(cancelApprovalSchema, req.body ?? {});
      const approval = await cancelApprovalRequest(
        prisma,
        req.auth!,
        approvalId,
        input.remarks,
        getRequestContext(req),
      );
      res.json({ approval });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:approvalId/history', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const approvalId = parseWithSchema(uuidSchema, req.params.approvalId);
      const history = await getApprovalHistory(prisma, req.auth!, approvalId);
      res.json(history);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export function createTasksRouter(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
): Router {
  const router = Router();
  const uploadAttachment = createDocumentFileUploadMiddleware();
  router.use(requireAuth(prisma));

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listTasksQuerySchema, req.query);
      const result = await listTasks(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createTaskSchema, req.body);
      const task = await createTask(prisma, deps, req.auth!, input, getRequestContext(req));
      res.status(201).json({ task });
    } catch (error) {
      next(error);
    }
  });

  router.get('/my-tasks', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listTasksQuerySchema, req.query);
      const result = await listTasks(prisma, req.auth!, { ...query, onlyMyTasks: true });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/dashboard', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(taskDashboardQuerySchema, req.query);
      const dashboard = await getWorkflowAndTaskDashboard(prisma, req.auth!, query);
      res.json({ dashboard });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:taskId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const taskId = parseWithSchema(uuidSchema, req.params.taskId);
      const task = await getTaskById(prisma, req.auth!, taskId);
      res.json({ task });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:taskId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const taskId = parseWithSchema(uuidSchema, req.params.taskId);
      const input = parseWithSchema(updateTaskSchema, req.body);
      const task = await updateTask(prisma, deps, req.auth!, taskId, input, getRequestContext(req));
      res.json({ task });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:taskId/status', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const taskId = parseWithSchema(uuidSchema, req.params.taskId);
      const input = parseWithSchema(updateTaskStatusSchema, req.body);
      const task = await transitionTaskStatus(
        prisma,
        deps,
        req.auth!,
        taskId,
        input,
        getRequestContext(req),
      );
      res.json({ task });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:taskId/reassign', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const taskId = parseWithSchema(uuidSchema, req.params.taskId);
      const input = parseWithSchema(reassignTaskSchema, req.body);
      const task = await reassignTask(
        prisma,
        deps,
        req.auth!,
        taskId,
        input,
        getRequestContext(req),
      );
      res.json({ task });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:taskId/comments', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const taskId = parseWithSchema(uuidSchema, req.params.taskId);
      const input = parseWithSchema(createTaskCommentSchema, req.body);
      const comment = await addTaskComment(prisma, req.auth!, taskId, input, getRequestContext(req));
      res.status(201).json({ comment });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:taskId/comments', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const taskId = parseWithSchema(uuidSchema, req.params.taskId);
      const items = await listTaskComments(prisma, req.auth!, taskId);
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/:taskId/attachments',
    uploadAttachment,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const taskId = parseWithSchema(uuidSchema, req.params.taskId);
        if (!req.file) {
          throw new Error('File upload is required');
        }
        const commentId =
          typeof req.body?.commentId === 'string'
            ? parseWithSchema(uuidSchema, req.body.commentId)
            : undefined;
        const attachment = await uploadTaskAttachment(
          prisma,
          req.auth!,
          taskId,
          req.file,
          commentId,
          getRequestContext(req),
        );
        res.status(201).json({ attachment });
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/:taskId/attachments/:attachmentId/download',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const taskId = parseWithSchema(uuidSchema, req.params.taskId);
        const attachmentId = parseWithSchema(uuidSchema, req.params.attachmentId);
        const result = await getTaskAttachmentDownload(prisma, req.auth!, taskId, attachmentId);
        if (result.mode === 'SIGNED_URL') {
          res.json({
            downloadUrl: result.signedUrl.url,
            expiresInSeconds: result.signedUrl.expiresInSeconds,
            attachment: {
              id: result.attachment.id,
              originalName: result.attachment.originalName,
              mimeType: result.attachment.mimeType,
              fileSize: result.attachment.fileSize,
            },
          });
          return;
        }
        res.setHeader('Content-Type', result.attachment.mimeType);
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${result.attachment.originalName.replace(/["\\\r\n]/g, '_')}"`,
        );
        res.send(result.buffer);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/:taskId/history', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const taskId = parseWithSchema(uuidSchema, req.params.taskId);
      const history = await getTaskHistory(prisma, req.auth!, taskId);
      res.json({ history });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export function createNotificationsRouter(prisma: PrismaClient): Router {
  const router = Router();
  router.use(requireAuth(prisma));

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listNotificationsQuerySchema, req.query);
      const result = await listMyNotifications(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:notificationId/read', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const notificationId = parseWithSchema(uuidSchema, req.params.notificationId);
      const notification = await markNotificationRead(prisma, req.auth!, notificationId);
      res.json({ notification });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
