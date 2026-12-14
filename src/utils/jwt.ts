import jwt, { SignOptions } from 'jsonwebtoken';
import { UserRole } from '@prisma/client';
import { getEnv } from '../config/env';

export type TokenPurpose = 'ACCESS' | 'ONBOARDING' | 'MFA_CHALLENGE';

export interface AuthTokenPayload {
  sub: string;
  companyId: string;
  role: UserRole;
  purpose: TokenPurpose;
}

export function signAuthToken(payload: AuthTokenPayload): string {
  const env = getEnv();
  const expiresIn =
    payload.purpose === 'ACCESS'
      ? env.JWT_ACCESS_EXPIRES_IN
      : env.JWT_CHALLENGE_EXPIRES_IN;

  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: expiresIn as SignOptions['expiresIn'],
    issuer: env.APP_NAME,
  });
}

export function verifyAuthToken(token: string): AuthTokenPayload {
  const env = getEnv();
  const decoded = jwt.verify(token, env.JWT_SECRET, {
    issuer: env.APP_NAME,
  }) as jwt.JwtPayload & Partial<AuthTokenPayload>;

  if (!decoded.sub || !decoded.companyId || !decoded.role || !decoded.purpose) {
    throw new Error('Invalid token payload');
  }

  return {
    sub: decoded.sub,
    companyId: decoded.companyId,
    role: decoded.role,
    purpose: decoded.purpose,
  };
}
