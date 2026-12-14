import { PrismaClient, User } from '@prisma/client';
import * as OTPAuth from 'otpauth';
import QRCode from 'qrcode';
import { getEnv } from '../config/env';
import { decryptSecret, encryptSecret } from '../utils/crypto';
import { ConflictError, ForbiddenError, UnauthorizedError, ValidationError } from '../utils/errors';
import { recordAuditLog, RequestContext } from './audit.service';

export interface MfaSetupResult {
  otpauthUrl: string;
  qrCodeDataUrl: string;
  manualEntryKey: string;
}

function buildTotp(email: string, base32Secret: string): OTPAuth.TOTP {
  const { APP_NAME } = getEnv();
  return new OTPAuth.TOTP({
    issuer: APP_NAME,
    label: email,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(base32Secret),
  });
}

export function verifyTotpToken(encryptedSecret: string, email: string, code: string): boolean {
  const base32Secret = decryptSecret(encryptedSecret);
  const totp = buildTotp(email, base32Secret);
  const delta = totp.validate({ token: code, window: 1 });
  return delta !== null;
}

export async function initiateMfaSetup(
  prisma: PrismaClient,
  userId: string,
  context?: RequestContext,
): Promise<MfaSetupResult> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !user.isActive) {
    throw new UnauthorizedError('User account is inactive or missing');
  }
  if (user.mustChangePassword) {
    throw new ForbiddenError(
      'You must change your initial password before setting up MFA',
      'PASSWORD_CHANGE_REQUIRED',
    );
  }
  if (user.mfaEnabled) {
    throw new ConflictError('MFA is already enabled for this account', 'MFA_ALREADY_ENABLED');
  }

  const secret = new OTPAuth.Secret({ size: 20 });
  const totp = buildTotp(user.email, secret.base32);
  const otpauthUrl = totp.toString();
  const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl);
  const encryptedPending = encryptSecret(secret.base32);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { mfaPendingSecretEncrypted: encryptedPending },
    });

    await recordAuditLog(tx, {
      actorId: user.id,
      action: 'MFA_SETUP_INITIATED',
      entityType: 'USER',
      entityId: user.id,
      context,
    });
  });

  return {
    otpauthUrl,
    qrCodeDataUrl,
    manualEntryKey: secret.base32,
  };
}

export async function confirmMfaSetup(
  prisma: PrismaClient,
  userId: string,
  code: string,
  context?: RequestContext,
): Promise<User> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !user.isActive) {
    throw new UnauthorizedError('User account is inactive or missing');
  }
  if (user.mustChangePassword) {
    throw new ForbiddenError(
      'You must change your initial password before confirming MFA',
      'PASSWORD_CHANGE_REQUIRED',
    );
  }
  if (user.mfaEnabled) {
    throw new ConflictError('MFA is already enabled for this account', 'MFA_ALREADY_ENABLED');
  }
  if (!user.mfaPendingSecretEncrypted) {
    throw new ValidationError('MFA setup has not been initiated. Call MFA setup first.');
  }

  const valid = verifyTotpToken(user.mfaPendingSecretEncrypted, user.email, code);
  if (!valid) {
    await recordAuditLog(prisma, {
      actorId: user.id,
      action: 'MFA_SETUP_FAILED',
      entityType: 'USER',
      entityId: user.id,
      metadata: { reason: 'INVALID_TOTP' },
      context,
    });
    throw new UnauthorizedError('Invalid authenticator code', 'INVALID_MFA_CODE');
  }

  return prisma.$transaction(async (tx) => {
    const updatedUser = await tx.user.update({
      where: { id: user.id },
      data: {
        mfaEnabled: true,
        mfaSecretEncrypted: user.mfaPendingSecretEncrypted,
        mfaPendingSecretEncrypted: null,
        lastLoginAt: new Date(),
      },
    });

    await recordAuditLog(tx, {
      actorId: user.id,
      action: 'MFA_ENABLED',
      entityType: 'USER',
      entityId: user.id,
      context,
    });

    return updatedUser;
  });
}
