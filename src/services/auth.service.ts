import { AdminAccessMode, PrismaClient, User, UserRole } from '@prisma/client';
import { hashPassword, verifyPassword } from '../utils/crypto';
import { UnauthorizedError, ValidationError } from '../utils/errors';
import { signAuthToken, TokenPurpose } from '../utils/jwt';
import { recordAuditLog, RequestContext } from './audit.service';
import { verifyTotpToken } from './mfa.service';
import { OtpSender, requestOtpForMobile, verifyOtpForMobile } from './otp.service';

export interface SafeUserSummary {
  id: string;
  companyId: string;
  role: UserRole;
  adminAccessMode: AdminAccessMode;
  name: string;
  email: string;
  mobileNumber: string;
  mustChangePassword: boolean;
  mfaEnabled: boolean;
}

export type LoginResult =
  | {
      status: 'ACTION_REQUIRED';
      nextStep: 'CHANGE_PASSWORD' | 'SETUP_MFA';
      requiresPasswordChange: boolean;
      requiresMfaSetup: boolean;
      challengeToken: string;
    }
  | {
      status: 'MFA_REQUIRED';
      nextStep: 'VERIFY_MFA';
      requiresPasswordChange: false;
      requiresMfaSetup: false;
      challengeToken: string;
    };

export interface AuthenticatedResult {
  status: 'AUTHENTICATED';
  accessToken: string;
  user: SafeUserSummary;
}

export function toSafeUserSummary(user: User): SafeUserSummary {
  return {
    id: user.id,
    companyId: user.companyId,
    role: user.role,
    adminAccessMode: user.adminAccessMode ?? AdminAccessMode.FULL,
    name: user.name,
    email: user.email,
    mobileNumber: user.mobileNumber,
    mustChangePassword: user.mustChangePassword,
    mfaEnabled: user.mfaEnabled,
  };
}

async function buildPrimaryAuthResult(
  prisma: PrismaClient,
  user: User,
  method: 'EMAIL_PASSWORD' | 'MOBILE_OTP',
  context?: RequestContext,
): Promise<LoginResult> {
  if (user.mustChangePassword || !user.mfaEnabled) {
    const nextStep = user.mustChangePassword ? 'CHANGE_PASSWORD' : 'SETUP_MFA';
    const challengeToken = signAuthToken({
      sub: user.id,
      companyId: user.companyId,
      role: user.role,
      purpose: 'ONBOARDING',
    });

    await recordAuditLog(prisma, {
      actorId: user.id,
      action: 'LOGIN_ONBOARDING_CHALLENGE',
      entityType: 'AUTH',
      entityId: user.id,
      metadata: {
        method,
        nextStep,
        requiresPasswordChange: user.mustChangePassword,
        requiresMfaSetup: !user.mfaEnabled,
      },
      context,
    });

    return {
      status: 'ACTION_REQUIRED',
      nextStep,
      requiresPasswordChange: user.mustChangePassword,
      requiresMfaSetup: !user.mfaEnabled,
      challengeToken,
    };
  }

  const challengeToken = signAuthToken({
    sub: user.id,
    companyId: user.companyId,
    role: user.role,
    purpose: 'MFA_CHALLENGE',
  });

  await recordAuditLog(prisma, {
    actorId: user.id,
    action: 'LOGIN_MFA_CHALLENGE',
    entityType: 'AUTH',
    entityId: user.id,
    metadata: { method },
    context,
  });

  return {
    status: 'MFA_REQUIRED',
    nextStep: 'VERIFY_MFA',
    requiresPasswordChange: false,
    requiresMfaSetup: false,
    challengeToken,
  };
}

export async function loginWithEmailPassword(
  prisma: PrismaClient,
  email: string,
  password: string,
  context?: RequestContext,
): Promise<LoginResult> {
  const user = await prisma.user.findUnique({ where: { email } });

  if (!user || !user.isActive) {
    await recordAuditLog(prisma, {
      actorId: null,
      action: 'LOGIN_EMAIL_FAILED',
      entityType: 'AUTH',
      metadata: { email, reason: 'USER_NOT_FOUND_OR_INACTIVE' },
      context,
    });
    throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const passwordValid = await verifyPassword(password, user.passwordHash);
  if (!passwordValid) {
    await recordAuditLog(prisma, {
      actorId: user.id,
      action: 'LOGIN_EMAIL_FAILED',
      entityType: 'AUTH',
      entityId: user.id,
      metadata: { reason: 'INVALID_PASSWORD' },
      context,
    });
    throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  return buildPrimaryAuthResult(prisma, user, 'EMAIL_PASSWORD', context);
}

export async function requestMobileOtp(
  prisma: PrismaClient,
  otpSender: OtpSender,
  mobileNumber: string,
  context?: RequestContext,
): Promise<void> {
  await requestOtpForMobile(prisma, otpSender, mobileNumber, context);
}

export async function loginWithMobileOtp(
  prisma: PrismaClient,
  mobileNumber: string,
  otp: string,
  context?: RequestContext,
): Promise<LoginResult> {
  const user = await verifyOtpForMobile(prisma, mobileNumber, otp, context);
  return buildPrimaryAuthResult(prisma, user, 'MOBILE_OTP', context);
}

export async function changePassword(
  prisma: PrismaClient,
  userId: string,
  tokenPurpose: TokenPurpose,
  input: { currentPassword?: string; newPassword: string },
  context?: RequestContext,
): Promise<
  | {
      status: 'ACTION_REQUIRED';
      nextStep: 'SETUP_MFA';
      requiresPasswordChange: false;
      requiresMfaSetup: true;
    }
  | {
      status: 'COMPLETED';
      message: string;
    }
> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !user.isActive) {
    throw new UnauthorizedError('User account is inactive or missing');
  }

  if (tokenPurpose === 'ACCESS') {
    if (!input.currentPassword) {
      throw new ValidationError('currentPassword is required');
    }
    const matchesCurrent = await verifyPassword(input.currentPassword, user.passwordHash);
    if (!matchesCurrent) {
      throw new UnauthorizedError('Current password is incorrect', 'INVALID_CREDENTIALS');
    }
  } else if (input.currentPassword) {
    const matchesCurrent = await verifyPassword(input.currentPassword, user.passwordHash);
    if (!matchesCurrent) {
      throw new UnauthorizedError('Current password is incorrect', 'INVALID_CREDENTIALS');
    }
  }

  const reusesCurrent = await verifyPassword(input.newPassword, user.passwordHash);
  if (reusesCurrent) {
    throw new ValidationError('New password must be different from your current password');
  }

  const newHash = await hashPassword(input.newPassword);

  const updated = await prisma.$transaction(async (tx) => {
    const updatedUser = await tx.user.update({
      where: { id: user.id },
      data: {
        passwordHash: newHash,
        mustChangePassword: false,
      },
    });

    await recordAuditLog(tx, {
      actorId: user.id,
      action: 'PASSWORD_CHANGED',
      entityType: 'USER',
      entityId: user.id,
      metadata: { wasForcedFirstLogin: user.mustChangePassword },
      context,
    });

    return updatedUser;
  });

  if (!updated.mfaEnabled) {
    return {
      status: 'ACTION_REQUIRED',
      nextStep: 'SETUP_MFA',
      requiresPasswordChange: false,
      requiresMfaSetup: true,
    };
  }

  return {
    status: 'COMPLETED',
    message: 'Password updated successfully.',
  };
}

export async function verifyMfaAndIssueAccessToken(
  prisma: PrismaClient,
  userId: string,
  code: string,
  context?: RequestContext,
): Promise<AuthenticatedResult> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !user.isActive) {
    throw new UnauthorizedError('User account is inactive or missing');
  }
  if (user.mustChangePassword) {
    throw new UnauthorizedError('Password change required before completing login', 'PASSWORD_CHANGE_REQUIRED');
  }
  if (!user.mfaEnabled || !user.mfaSecretEncrypted) {
    throw new UnauthorizedError('MFA setup required before completing login', 'MFA_SETUP_REQUIRED');
  }

  const valid = verifyTotpToken(user.mfaSecretEncrypted, user.email, code);
  if (!valid) {
    await recordAuditLog(prisma, {
      actorId: user.id,
      action: 'MFA_VERIFY_FAILED',
      entityType: 'AUTH',
      entityId: user.id,
      context,
    });
    throw new UnauthorizedError('Invalid authenticator code', 'INVALID_MFA_CODE');
  }

  const updatedUser = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    await recordAuditLog(tx, {
      actorId: user.id,
      action: 'LOGIN_SUCCESS',
      entityType: 'AUTH',
      entityId: user.id,
      context,
    });

    return u;
  });

  const accessToken = signAuthToken({
    sub: updatedUser.id,
    companyId: updatedUser.companyId,
    role: updatedUser.role,
    purpose: 'ACCESS',
  });

  return {
    status: 'AUTHENTICATED',
    accessToken,
    user: toSafeUserSummary(updatedUser),
  };
}

export function issueAccessTokenAfterMfaSetup(user: User): AuthenticatedResult {
  const accessToken = signAuthToken({
    sub: user.id,
    companyId: user.companyId,
    role: user.role,
    purpose: 'ACCESS',
  });

  return {
    status: 'AUTHENTICATED',
    accessToken,
    user: toSafeUserSummary(user),
  };
}
