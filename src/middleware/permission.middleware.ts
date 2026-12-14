import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import {
  assertActorHasModulePermissionInAnyDepartment,
  assertDepartmentModulePermission,
  PermissionAction,
} from '../services/permission.service';
import { UnauthorizedError, ValidationError } from '../utils/errors';

export interface RequirePermissionOptions {
  moduleCode?: string | ((req: Request) => string | undefined);
  moduleId?: string | ((req: Request) => string | undefined);
  action: PermissionAction;
  resolveDepartmentId?: (req: Request) => string | undefined;
}

function defaultResolveDepartmentId(req: Request): string | undefined {
  const fromParams =
    typeof req.params?.departmentId === 'string' ? req.params.departmentId : undefined;
  const fromBody =
    req.body && typeof req.body === 'object' && typeof req.body.departmentId === 'string'
      ? req.body.departmentId
      : undefined;
  const fromQuery =
    typeof req.query?.departmentId === 'string' ? req.query.departmentId : undefined;

  return fromParams ?? fromBody ?? fromQuery;
}

/**
 * Enforces department- and module-scoped CRUD permission (`READ`, `WRITE`, `EDIT`, `DELETE`)
 * at the backend API layer.
 */
export function requirePermission(
  prisma: PrismaClient,
  options: RequirePermissionOptions,
) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.auth) {
        throw new UnauthorizedError('Authentication required');
      }

      const departmentId = (options.resolveDepartmentId ?? defaultResolveDepartmentId)(req);
      if (!departmentId) {
        throw new ValidationError(
          'departmentId is required to authorize this request',
          'DEPARTMENT_ID_REQUIRED',
        );
      }

      const moduleCode =
        typeof options.moduleCode === 'function'
          ? options.moduleCode(req)
          : options.moduleCode;
      const moduleId =
        typeof options.moduleId === 'function'
          ? options.moduleId(req)
          : options.moduleId;

      if (!moduleCode && !moduleId) {
        throw new ValidationError(
          'moduleCode or moduleId is required to authorize this request',
          'MODULE_REQUIRED',
        );
      }

      await assertDepartmentModulePermission(prisma, req.auth, {
        departmentId,
        moduleCode,
        moduleId,
        action: options.action,
      });

      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Enforces that the authenticated actor holds the requested permission for a module
 * in at least one active department (useful for cross-department filtered list endpoints).
 */
export function requireAnyDepartmentPermission(
  prisma: PrismaClient,
  moduleCode: string,
  action: PermissionAction,
) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.auth) {
        throw new UnauthorizedError('Authentication required');
      }

      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        req.auth,
        moduleCode,
        action,
      );

      next();
    } catch (error) {
      next(error);
    }
  };
}
