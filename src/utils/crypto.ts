import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { getEnv } from '../config/env';

const BCRYPT_ROUNDS = 12;
const AES_ALGORITHM = 'aes-256-gcm';

function deriveAesKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function generateNumericOtp(digits = 6): string {
  const min = 10 ** (digits - 1);
  const max = 10 ** digits;
  return String(crypto.randomInt(min, max));
}

const UPPERCASE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWERCASE_CHARS = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT_CHARS = '23456789';
const SPECIAL_CHARS = '!@#$%^&*';
const ALL_PASSWORD_CHARS = UPPERCASE_CHARS + LOWERCASE_CHARS + DIGIT_CHARS + SPECIAL_CHARS;

function pickRandomChar(charset: string): string {
  return charset[crypto.randomInt(0, charset.length)];
}

/**
 * Generates a cryptographically random temporary password that always satisfies
 * the application's password complexity rules.
 */
export function generateTemporaryPassword(length = 12): string {
  const targetLength = Math.max(length, 10);
  const chars = [
    pickRandomChar(UPPERCASE_CHARS),
    pickRandomChar(LOWERCASE_CHARS),
    pickRandomChar(DIGIT_CHARS),
    pickRandomChar(SPECIAL_CHARS),
  ];

  while (chars.length < targetLength) {
    chars.push(pickRandomChar(ALL_PASSWORD_CHARS));
  }

  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join('');
}

export function hashOtp(userId: string, otp: string): string {
  const { OTP_HMAC_SECRET } = getEnv();
  return crypto
    .createHmac('sha256', OTP_HMAC_SECRET)
    .update(`${userId}:${otp}`)
    .digest('hex');
}

export function verifyOtpHash(userId: string, otp: string, storedHash: string): boolean {
  const candidate = Buffer.from(hashOtp(userId, otp), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  if (candidate.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(candidate, expected);
}

export function encryptSecret(plaintext: string): string {
  const { MFA_ENCRYPTION_KEY } = getEnv();
  const key = deriveAesKey(MFA_ENCRYPTION_KEY);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted MFA secret');
  }
  const [ivHex, authTagHex, ciphertextHex] = parts;
  const { MFA_ENCRYPTION_KEY } = getEnv();
  const key = deriveAesKey(MFA_ENCRYPTION_KEY);
  const decipher = crypto.createDecipheriv(AES_ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(ciphertextHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
