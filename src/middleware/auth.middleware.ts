import { AdminAccessMode, PrismaClient, UserRole } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from '../utils/errors';
import { TokenPurpose, verifyAuthToken } from '../utils/jwt';

export interface AuthContext {
  userId: string;
  companyId: string;
  role: UserRole;
  adminAccessMode: AdminAccessMode;
  purpose: TokenPurpose;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

function extractBearerToken(req: Request): string {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw new UnauthorizedError('Missing or invalid Authorization header');
  }
  return header.slice('Bearer '.length).trim();
}

export function requireTokenPurpose(allowedPurposes: TokenPurpose[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      const token = extractBearerToken(req);
      const payload = verifyAuthToken(token);
      if (!allowedPurposes.includes(payload.purpose)) {
        throw new ForbiddenError('Token is not permitted for this action', 'INVALID_TOKEN_SCOPE');
      }
      req.auth = {
        userId: payload.sub,
        companyId: payload.companyId,
        role: payload.role,
        adminAccessMode: AdminAccessMode.FULL,
        purpose: payload.purpose,
      };
      next();
    } catch (error) {
      if (error instanceof ForbiddenError || error instanceof UnauthorizedError) {
        next(error);
        return;
      }
      next(new UnauthorizedError('Invalid or expired token'));
    }
  };
}

export function requireAuth(prisma: PrismaClient) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const token = extractBearerToken(req);
      const payload = verifyAuthToken(token);

      if (payload.purpose !== 'ACCESS') {
        throw new ForbiddenError(
          'Complete required authentication steps before accessing this resource',
          'INCOMPLETE_AUTHENTICATION',
        );
      }

      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          id: true,
          companyId: true,
          role: true,
          adminAccessMode: true,
          isActive: true,
          mustChangePassword: true,
          mfaEnabled: true,
        },
      });

      if (!user || !user.isActive) {
        throw new UnauthorizedError('User account is inactive or missing');
      }

      if (user.mustChangePassword) {
        throw new ForbiddenError(
          'Password change required on first login',
          'PASSWORD_CHANGE_REQUIRED',
        );
      }

      if (!user.mfaEnabled) {
        throw new ForbiddenError('MFA setup required on first login', 'MFA_SETUP_REQUIRED');
      }

      req.auth = {
        userId: user.id,
        companyId: user.companyId,
        role: user.role,
        adminAccessMode: user.adminAccessMode ?? AdminAccessMode.FULL,
        purpose: payload.purpose,
      };
      next();
    } catch (error) {
      if (error instanceof ForbiddenError || error instanceof UnauthorizedError) {
        next(error);
        return;
      }
      next(new UnauthorizedError('Invalid or expired token'));
    }
  };
}

export function requireRoles(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }

    if (!allowedRoles.includes(req.auth.role)) {
      next(new ForbiddenError('You do not have permission to perform this action', 'INSUFFICIENT_ROLE'));
      return;
    }

    next();
  };
}
