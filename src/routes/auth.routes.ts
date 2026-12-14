import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireTokenPurpose } from '../middleware/auth.middleware';
import { getRequestContext } from '../services/audit.service';
import {
  changePassword,
  issueAccessTokenAfterMfaSetup,
  loginWithEmailPassword,
  loginWithMobileOtp,
  requestMobileOtp,
  toSafeUserSummary,
  verifyMfaAndIssueAccessToken,
} from '../services/auth.service';
import { confirmMfaSetup, initiateMfaSetup } from '../services/mfa.service';
import { OtpSender } from '../services/otp.service';
import { getUserEffectiveAccess } from '../services/permission.service';
import {
  changePasswordSchema,
  emailLoginSchema,
  otpRequestSchema,
  otpVerifySchema,
  parseWithSchema,
  totpCodeSchema,
} from '../utils/validation';
import { serializeEffectiveAccess } from './permission.routes';

export function createAuthRouter(prisma: PrismaClient, otpSender: OtpSender): Router {
  const router = Router();

  const authRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    message: { error: { code: 'RATE_LIMITED', message: 'Too many authentication attempts. Try again later.' } },
  });

  router.post('/login/email', authRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(emailLoginSchema, req.body);
      const result = await loginWithEmailPassword(
        prisma,
        input.email,
        input.password,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/login/otp/request', authRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(otpRequestSchema, req.body);
      await requestMobileOtp(prisma, otpSender, input.mobileNumber, getRequestContext(req));
      res.json({
        message: 'If the mobile number is registered, an OTP has been sent.',
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/login/otp/verify', authRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(otpVerifySchema, req.body);
      const result = await loginWithMobileOtp(
        prisma,
        input.mobileNumber,
        input.otp,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/change-password',
    requireTokenPurpose(['ONBOARDING', 'ACCESS']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = parseWithSchema(changePasswordSchema, req.body);
        const result = await changePassword(
          prisma,
          req.auth!.userId,
          req.auth!.purpose,
          input,
          getRequestContext(req),
        );
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/mfa/setup',
    requireTokenPurpose(['ONBOARDING']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const setupData = await initiateMfaSetup(prisma, req.auth!.userId, getRequestContext(req));
        res.json(setupData);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/mfa/confirm',
    requireTokenPurpose(['ONBOARDING']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = parseWithSchema(totpCodeSchema, req.body);
        const user = await confirmMfaSetup(
          prisma,
          req.auth!.userId,
          input.code,
          getRequestContext(req),
        );
        res.json(issueAccessTokenAfterMfaSetup(user));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/mfa/verify',
    authRateLimiter,
    requireTokenPurpose(['MFA_CHALLENGE']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = parseWithSchema(totpCodeSchema, req.body);
        const result = await verifyMfaAndIssueAccessToken(
          prisma,
          req.auth!.userId,
          input.code,
          getRequestContext(req),
        );
        res.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/me', requireAuth(prisma), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: req.auth!.userId },
        include: {
          company: {
            select: {
              id: true,
              name: true,
              address: true,
              gstNumber: true,
              contactNumber: true,
              email: true,
            },
          },
        },
      });

      if (!user) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'User not found' } });
        return;
      }

      let employeeProfile: {
        id: string;
        employeeId: string;
        designation: string;
        bloodGroup: string;
        photoUrl: string | null;
        department: { id: string; name: string; code: string | null; isActive: boolean };
        departments?: Array<{
          id: string;
          name: string;
          code: string | null;
          isActive: boolean;
          isPrimary: boolean;
        }>;
      } | null = null;

      if (user.role === 'EMPLOYEE') {
        const emp = await prisma.employee.findUnique({
          where: { userId: user.id },
          include: {
            department: {
              select: { id: true, name: true, code: true, isActive: true },
            },
            ...(prisma.employeeDepartment
              ? {
                  employeeDepartments: {
                    include: {
                      department: {
                        select: { id: true, name: true, code: true, isActive: true },
                      },
                    },
                  },
                }
              : {}),
          },
        });
        if (emp) {
          const empWithDepts = emp as unknown as {
            id: string;
            employeeCode: string;
            designation: string;
            bloodGroup: string;
            photoUrl: string | null;
            department: { id: string; name: string; code: string | null; isActive: boolean };
            employeeDepartments?: Array<{
              isPrimary: boolean;
              department: { id: string; name: string; code: string | null; isActive: boolean };
            }>;
          };
          employeeProfile = {
            id: empWithDepts.id,
            employeeId: empWithDepts.employeeCode,
            designation: empWithDepts.designation,
            bloodGroup: empWithDepts.bloodGroup,
            photoUrl: empWithDepts.photoUrl,
            department: empWithDepts.department,
            ...(empWithDepts.employeeDepartments
              ? {
                  departments: empWithDepts.employeeDepartments.map((ed) => ({
                    id: ed.department.id,
                    name: ed.department.name,
                    code: ed.department.code,
                    isActive: ed.department.isActive,
                    isPrimary: ed.isPrimary,
                  })),
                }
              : {}),
          };
        }
      }

      const hasRbacModels = Boolean(
        prisma.module &&
          prisma.department &&
          prisma.userDepartmentRole &&
          prisma.userDepartmentPermission,
      );
      const access = hasRbacModels
        ? serializeEffectiveAccess(
            await getUserEffectiveAccess(prisma, user.companyId, user.id),
          )
        : undefined;

      res.json({
        user: toSafeUserSummary(user),
        company: user.company,
        ...(employeeProfile ? { employee: employeeProfile } : {}),
        ...(access ? { access } : {}),
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
