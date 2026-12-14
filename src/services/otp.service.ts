import { PrismaClient } from '@prisma/client';
import { getEnv } from '../config/env';
import { generateNumericOtp, hashOtp, verifyOtpHash } from '../utils/crypto';
import { UnauthorizedError } from '../utils/errors';
import { recordAuditLog, RequestContext } from './audit.service';

const MAX_OTP_ATTEMPTS = 5;

export interface OtpSender {
  sendOtp(mobileNumber: string, otp: string, expiresInMinutes: number): Promise<void>;
}

export class ConsoleOtpSender implements OtpSender {
  async sendOtp(mobileNumber: string, otp: string, expiresInMinutes: number): Promise<void> {
    const masked =
      mobileNumber.length > 4
        ? `${'*'.repeat(mobileNumber.length - 4)}${mobileNumber.slice(-4)}`
        : '****';
    if (process.env.NODE_ENV !== 'production') {
      console.info(`[OTP] To ${masked}: ${otp} (valid for ${expiresInMinutes} min)`);
    } else {
      console.warn(
        `[OTP] No SMS gateway configured. Configure an OtpSender implementation for ${masked}.`,
      );
    }
  }
}

export async function requestOtpForMobile(
  prisma: PrismaClient,
  otpSender: OtpSender,
  mobileNumber: string,
  context?: RequestContext,
): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { mobileNumber },
  });

  if (!user || !user.isActive) {
    // Deliberately return silently to prevent user enumeration
    return;
  }

  const { OTP_EXPIRY_MINUTES } = getEnv();
  const otp = generateNumericOtp(6);
  const codeHash = hashOtp(user.id, otp);
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

  await prisma.$transaction(async (tx) => {
    // Invalidate previous unconsumed OTPs for this user
    await tx.otpCode.updateMany({
      where: {
        userId: user.id,
        consumedAt: null,
      },
      data: {
        consumedAt: new Date(),
      },
    });

    await tx.otpCode.create({
      data: {
        userId: user.id,
        codeHash,
        expiresAt,
      },
    });

    await recordAuditLog(tx, {
      actorId: user.id,
      action: 'OTP_REQUESTED',
      entityType: 'AUTH',
      entityId: user.id,
      metadata: { mobileNumber },
      context,
    });
  });

  await otpSender.sendOtp(user.mobileNumber, otp, OTP_EXPIRY_MINUTES);
}

export async function verifyOtpForMobile(
  prisma: PrismaClient,
  mobileNumber: string,
  otp: string,
  context?: RequestContext,
) {
  const user = await prisma.user.findUnique({
    where: { mobileNumber },
  });

  if (!user || !user.isActive) {
    throw new UnauthorizedError('Invalid mobile number or OTP', 'INVALID_OTP');
  }

  const latestOtp = await prisma.otpCode.findFirst({
    where: {
      userId: user.id,
      consumedAt: null,
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!latestOtp || latestOtp.expiresAt < new Date() || latestOtp.attempts >= MAX_OTP_ATTEMPTS) {
    await recordAuditLog(prisma, {
      actorId: user.id,
      action: 'LOGIN_OTP_FAILED',
      entityType: 'AUTH',
      entityId: user.id,
      metadata: { reason: 'OTP_EXPIRED_OR_MAX_ATTEMPTS' },
      context,
    });
    throw new UnauthorizedError('Invalid or expired OTP', 'INVALID_OTP');
  }

  const isMatch = verifyOtpHash(user.id, otp, latestOtp.codeHash);
  if (!isMatch) {
    const updatedAttempts = latestOtp.attempts + 1;
    await prisma.$transaction(async (tx) => {
      await tx.otpCode.update({
        where: { id: latestOtp.id },
        data: {
          attempts: updatedAttempts,
          consumedAt: updatedAttempts >= MAX_OTP_ATTEMPTS ? new Date() : null,
        },
      });

      await recordAuditLog(tx, {
        actorId: user.id,
        action: 'LOGIN_OTP_FAILED',
        entityType: 'AUTH',
        entityId: user.id,
        metadata: { reason: 'OTP_MISMATCH', attempts: updatedAttempts },
        context,
      });
    });

    throw new UnauthorizedError('Invalid or expired OTP', 'INVALID_OTP');
  }

  const consumed = await prisma.otpCode.updateMany({
    where: { id: latestOtp.id, consumedAt: null },
    data: { consumedAt: new Date() },
  });

  if (consumed.count !== 1) {
    throw new UnauthorizedError('Invalid or expired OTP', 'INVALID_OTP');
  }

  return user;
}
