import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../../../middleware/auth.middleware';
import { getRequestContext } from '../../../services/audit.service';
import { ValidationError } from '../../../utils/errors';
import { parseWithSchema, uuidSchema } from '../../../utils/validation';
import {
  createDeductionRule,
  deleteDeductionRule,
  getBranchWisePayrollReport,
  getMyPayrollRecords,
  getMySalaryStructure,
  getOrGenerateSalarySlip,
  getPayrollRecordById,
  getPayrollRunById,
  getSalaryStructureByEmployeeId,
  listDeductionRules,
  listPayrollRecords,
  listPayrollRuns,
  listSalaryStructures,
  processMonthlyPayroll,
  transitionPayrollRecordStatus,
  transitionPayrollRunStatus,
  updateDeductionRule,
  updatePayrollRecord,
  upsertSalaryStructure,
} from './payroll.service';
import {
  approvePayrollSchema,
  createDeductionRuleSchema,
  listDeductionRulesQuerySchema,
  listPayrollRecordsQuerySchema,
  listPayrollRunsQuerySchema,
  listSalaryStructuresQuerySchema,
  markPayrollPaidSchema,
  processPayrollSchema,
  salarySlipQuerySchema,
  updateDeductionRuleSchema,
  updatePayrollRecordSchema,
  upsertSalaryStructureSchema,
} from './payroll.validation';

export function createPayrollRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  // Configurable Deduction Rules
  router.get('/deduction-rules', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listDeductionRulesQuerySchema, req.query);
      const result = await listDeductionRules(prisma, req.auth!, query.isActive);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/deduction-rules', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createDeductionRuleSchema, req.body);
      const rule = await createDeductionRule(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json({ rule });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/deduction-rules/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ruleId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateDeductionRuleSchema, req.body);
      const rule = await updateDeductionRule(
        prisma,
        req.auth!,
        ruleId,
        input,
        getRequestContext(req),
      );
      res.json({ rule });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/deduction-rules/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ruleId = parseWithSchema(uuidSchema, req.params.id);
      const result = await deleteDeductionRule(prisma, req.auth!, ruleId, getRequestContext(req));
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Self-service Salary & Payroll
  router.get('/me/salary-structure', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const salaryStructure = await getMySalaryStructure(prisma, req.auth!);
      res.json({ salaryStructure });
    } catch (error) {
      next(error);
    }
  });

  router.get('/me/records', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listPayrollRecordsQuerySchema, req.query);
      const result = await getMyPayrollRecords(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Salary Structures
  router.get('/salary-structures', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listSalaryStructuresQuerySchema, req.query);
      const result = await listSalaryStructures(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/salary-structures', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(upsertSalaryStructureSchema, req.body);
      if (!input.employeeId) {
        throw new ValidationError('employeeId is required', 'EMPLOYEE_ID_REQUIRED');
      }
      const salaryStructure = await upsertSalaryStructure(
        prisma,
        req.auth!,
        input.employeeId,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ salaryStructure });
    } catch (error) {
      next(error);
    }
  });

  router.get(
    '/salary-structures/employee/:employeeId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const employeeId = parseWithSchema(uuidSchema, req.params.employeeId);
        const salaryStructure = await getSalaryStructureByEmployeeId(prisma, req.auth!, employeeId);
        res.json({ salaryStructure });
      } catch (error) {
        next(error);
      }
    },
  );

  router.put(
    '/salary-structures/employee/:employeeId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const employeeId = parseWithSchema(uuidSchema, req.params.employeeId);
        const input = parseWithSchema(upsertSalaryStructureSchema, req.body);
        const salaryStructure = await upsertSalaryStructure(
          prisma,
          req.auth!,
          employeeId,
          input,
          getRequestContext(req),
        );
        res.json({ salaryStructure });
      } catch (error) {
        next(error);
      }
    },
  );

  // Employee Salary History
  router.get(
    '/employees/:employeeId/history',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const employeeId = parseWithSchema(uuidSchema, req.params.employeeId);
        const query = parseWithSchema(listPayrollRecordsQuerySchema, {
          ...req.query,
          employeeId,
        });
        const result = await listPayrollRecords(prisma, req.auth!, query);
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  // Monthly Payroll Processing & Runs
  router.post('/process', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(processPayrollSchema, req.body);
      const result = await processMonthlyPayroll(prisma, req.auth!, input, getRequestContext(req));
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/runs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listPayrollRunsQuerySchema, req.query);
      const result = await listPayrollRuns(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/reports/branch-wise', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(
        listPayrollRecordsQuerySchema
          .pick({ year: true, month: true, branchId: true })
          .extend({
            year: listPayrollRecordsQuerySchema.shape.year.unwrap(),
            month: listPayrollRecordsQuerySchema.shape.month.unwrap(),
          }),
        req.query,
      );
      const result = await getBranchWisePayrollReport(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/runs/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const runId = parseWithSchema(uuidSchema, req.params.id);
      const result = await getPayrollRunById(prisma, req.auth!, runId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:id/process', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const runId = parseWithSchema(uuidSchema, req.params.id);
      const { remarks } = parseWithSchema(approvePayrollSchema, req.body ?? {});
      const payrollRun = await transitionPayrollRunStatus(
        prisma,
        req.auth!,
        runId,
        'PROCESSED',
        { remarks },
        getRequestContext(req),
      );
      res.json({ payrollRun });
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:id/approve', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const runId = parseWithSchema(uuidSchema, req.params.id);
      const { remarks } = parseWithSchema(approvePayrollSchema, req.body ?? {});
      const payrollRun = await transitionPayrollRunStatus(
        prisma,
        req.auth!,
        runId,
        'APPROVED',
        { remarks },
        getRequestContext(req),
      );
      res.json({ payrollRun });
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:id/pay', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const runId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(markPayrollPaidSchema, req.body ?? {});
      const payrollRun = await transitionPayrollRunStatus(
        prisma,
        req.auth!,
        runId,
        'PAID',
        input,
        getRequestContext(req),
      );
      res.json({ payrollRun });
    } catch (error) {
      next(error);
    }
  });

  // Payroll Records & Salary Slips
  router.get('/records', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listPayrollRecordsQuerySchema, req.query);
      const result = await listPayrollRecords(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/records/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const recordId = parseWithSchema(uuidSchema, req.params.id);
      const record = await getPayrollRecordById(prisma, req.auth!, recordId);
      res.json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/records/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const recordId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updatePayrollRecordSchema, req.body);
      const record = await updatePayrollRecord(
        prisma,
        req.auth!,
        recordId,
        input,
        getRequestContext(req),
      );
      res.json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.post('/records/:id/process', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const recordId = parseWithSchema(uuidSchema, req.params.id);
      const { remarks } = parseWithSchema(approvePayrollSchema, req.body ?? {});
      const record = await transitionPayrollRecordStatus(
        prisma,
        req.auth!,
        recordId,
        'PROCESSED',
        { remarks },
        getRequestContext(req),
      );
      res.json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.post('/records/:id/approve', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const recordId = parseWithSchema(uuidSchema, req.params.id);
      const { remarks } = parseWithSchema(approvePayrollSchema, req.body ?? {});
      const record = await transitionPayrollRecordStatus(
        prisma,
        req.auth!,
        recordId,
        'APPROVED',
        { remarks },
        getRequestContext(req),
      );
      res.json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.post('/records/:id/pay', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const recordId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(markPayrollPaidSchema, req.body ?? {});
      const record = await transitionPayrollRecordStatus(
        prisma,
        req.auth!,
        recordId,
        'PAID',
        input,
        getRequestContext(req),
      );
      res.json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.get(
    '/records/:id/salary-slip/url',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const recordId = parseWithSchema(uuidSchema, req.params.id);
        const query = parseWithSchema(salarySlipQuerySchema, {
          ...req.query,
          delivery: 'url',
        });
        const result = await getOrGenerateSalarySlip(
          prisma,
          req.auth!,
          recordId,
          query,
          getRequestContext(req),
        );
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/records/:id/salary-slip',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const recordId = parseWithSchema(uuidSchema, req.params.id);
        const query = parseWithSchema(salarySlipQuerySchema, req.query);
        const result = await getOrGenerateSalarySlip(
          prisma,
          req.auth!,
          recordId,
          query,
          getRequestContext(req),
        );

        if (result.mode === 'url') {
          res.json(result);
          return;
        }

        res.setHeader('Content-Type', result.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(result.buffer);
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
