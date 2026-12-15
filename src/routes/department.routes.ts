import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import { getRequestContext } from '../services/audit.service';
import {
  createDepartment,
  getDepartmentById,
  listDepartments,
  setDepartmentActiveStatus,
  updateDepartment,
} from '../services/department.service';
import { listEmployees } from '../services/employee.service';
import { listDepartmentBranches } from '../modules/branch/branch.service';
import {
  createDepartmentSchema,
  listDepartmentsQuerySchema,
  listEmployeesQuerySchema,
  parseWithSchema,
  updateDepartmentSchema,
  uuidSchema,
} from '../utils/validation';

export function createDepartmentRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.use(requireAuth(prisma));

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createDepartmentSchema, req.body);
      const department = await createDepartment(
        prisma,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ department });
    } catch (error) {
      next(error);
    }
  });

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listDepartmentsQuerySchema, req.query);
      const result = await listDepartments(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const departmentId = parseWithSchema(uuidSchema, req.params.id);
      const department = await getDepartmentById(prisma, req.auth!, departmentId);
      res.json({ department });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const departmentId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateDepartmentSchema, req.body);
      const department = await updateDepartment(
        prisma,
        req.auth!,
        departmentId,
        input,
        getRequestContext(req),
      );
      res.json({ department });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/deactivate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const departmentId = parseWithSchema(uuidSchema, req.params.id);
      const department = await setDepartmentActiveStatus(
        prisma,
        req.auth!,
        departmentId,
        false,
        getRequestContext(req),
      );
      res.json({ department });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/activate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const departmentId = parseWithSchema(uuidSchema, req.params.id);
      const department = await setDepartmentActiveStatus(
        prisma,
        req.auth!,
        departmentId,
        true,
        getRequestContext(req),
      );
      res.json({ department });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/employees', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const departmentId = parseWithSchema(uuidSchema, req.params.id);
      const query = parseWithSchema(listEmployeesQuerySchema, req.query);
      const result = await listEmployees(prisma, req.auth!, {
        ...query,
        departmentId,
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/branches', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const departmentId = parseWithSchema(uuidSchema, req.params.id);
      const result = await listDepartmentBranches(prisma, req.auth!, departmentId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
