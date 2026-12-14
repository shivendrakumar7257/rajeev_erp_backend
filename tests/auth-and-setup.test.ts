import crypto from 'node:crypto';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient, UserRole } from '@prisma/client';
import { createApp } from '../src/app';
import { resetEnvCacheForTests } from '../src/config/env';
import { OtpSender } from '../src/services/otp.service';
import { hasSuperAdmin, performOneTimeSetup } from '../src/services/setup.service';
import { SetupAlreadyCompletedError } from '../src/utils/errors';

interface InMemoryStore {
  companies: any[];
  users: any[];
  otpCodes: any[];
  auditLogs: any[];
}

function createFakePrisma(): { prisma: PrismaClient; store: InMemoryStore } {
  const store: InMemoryStore = {
    companies: [],
    users: [],
    otpCodes: [],
    auditLogs: [],
  };

  const client: any = {
    company: {
      create: async ({ data }: any) => {
        if (store.companies.some((c) => c.gstNumber === data.gstNumber)) {
          const err: any = new Error('Unique constraint failed');
          err.code = 'P2002';
          throw err;
        }
        const record = {
          id: crypto.randomUUID(),
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.companies.push(record);
        return record;
      },
    },
    user: {
      findFirst: async ({ where }: any) => {
        return (
          store.users.find((u) => {
            if (where?.role && u.role !== where.role) return false;
            return true;
          }) ?? null
        );
      },
      findUnique: async ({ where, include }: any) => {
        const user =
          store.users.find((u) => {
            if (where.id && u.id !== where.id) return false;
            if (where.email && u.email !== where.email) return false;
            if (where.mobileNumber && u.mobileNumber !== where.mobileNumber) return false;
            return true;
          }) ?? null;

        if (!user) return null;
        if (include?.company) {
          const company = store.companies.find((c) => c.id === user.companyId) ?? null;
          return { ...user, company };
        }
        return { ...user };
      },
      create: async ({ data }: any) => {
        if (
          store.users.some(
            (u) =>
              u.email === data.email ||
              u.mobileNumber === data.mobileNumber ||
              (data.role === UserRole.SUPER_ADMIN && u.role === UserRole.SUPER_ADMIN),
          )
        ) {
          const err: any = new Error('Unique constraint failed');
          err.code = 'P2002';
          throw err;
        }
        const record = {
          id: crypto.randomUUID(),
          mustChangePassword: true,
          mfaEnabled: false,
          mfaSecretEncrypted: null,
          mfaPendingSecretEncrypted: null,
          isActive: true,
          lastLoginAt: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.users.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.users.findIndex((u) => u.id === where.id);
        if (idx === -1) throw new Error('User not found');
        store.users[idx] = { ...store.users[idx], ...data, updatedAt: new Date() };
        return { ...store.users[idx] };
      },
    },
    otpCode: {
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          consumedAt: null,
          attempts: 0,
          ...data,
          createdAt: new Date(),
        };
        store.otpCodes.push(record);
        return { ...record };
      },
      findFirst: async ({ where }: any) => {
        const matches = store.otpCodes
          .filter((o) => {
            if (where.userId && o.userId !== where.userId) return false;
            if (where.consumedAt === null && o.consumedAt !== null) return false;
            return true;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return matches[0] ? { ...matches[0] } : null;
      },
      update: async ({ where, data }: any) => {
        const idx = store.otpCodes.findIndex((o) => o.id === where.id);
        if (idx === -1) throw new Error('OTP not found');
        store.otpCodes[idx] = { ...store.otpCodes[idx], ...data };
        return { ...store.otpCodes[idx] };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (let i = 0; i < store.otpCodes.length; i++) {
          const o = store.otpCodes[i];
          if (where.id && o.id !== where.id) continue;
          if (where.userId && o.userId !== where.userId) continue;
          if (where.consumedAt === null && o.consumedAt !== null) continue;
          store.otpCodes[i] = { ...o, ...data };
          count++;
        }
        return { count };
      },
    },
    auditLog: {
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          ...data,
          createdAt: new Date(),
        };
        store.auditLogs.push(record);
        return record;
      },
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      return fn(client);
    },
  };

  return { prisma: client as PrismaClient, store };
}

class MemoryOtpSender implements OtpSender {
  public sent: { mobileNumber: string; otp: string }[] = [];

  async sendOtp(mobileNumber: string, otp: string): Promise<void> {
    this.sent.push({ mobileNumber, otp });
  }
}

const VALID_SETUP_INPUT = {
  superAdmin: {
    name: 'Rajiv Sharma',
    email: 'Rajiv.Admin@Example.com',
    mobileNumber: '9876543210',
    password: 'Initial@Password1',
  },
  company: {
    name: 'Rajiv Industries Pvt Ltd',
    address: 'Plot 42, Industrial Area, Phase II, Pune',
    gstNumber: '27aapfu0939f1zv',
    contactNumber: '9876500000',
    email: 'contact@rajivindustries.com',
  },
};

describe('One-Time Super Admin Setup & Authentication Flow', () => {
  let prisma: PrismaClient;
  let store: InMemoryStore;
  let otpSender: MemoryOtpSender;

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/rajiv_erp';
    process.env.JWT_SECRET = 'test-jwt-secret-minimum-32-characters-long';
    process.env.MFA_ENCRYPTION_KEY = 'test-mfa-secret-minimum-32-characters-long';
    process.env.OTP_HMAC_SECRET = 'test-otp-secret-minimum-32-characters-long';
    resetEnvCacheForTests();

    const fake = createFakePrisma();
    prisma = fake.prisma;
    store = fake.store;
    otpSender = new MemoryOtpSender();
  });

  it('creates company + super admin once, logs to audit_logs, and refuses second setup', async () => {
    expect(await hasSuperAdmin(prisma)).toBe(false);

    const result = await performOneTimeSetup(prisma, VALID_SETUP_INPUT);
    expect(result.company.gstNumber).toBe('27AAPFU0939F1ZV');
    expect(result.superAdmin.email).toBe('rajiv.admin@example.com');
    expect(result.superAdmin.mobileNumber).toBe('+919876543210');
    expect(result.superAdmin.mustChangePassword).toBe(true);
    expect(result.superAdmin.mfaEnabled).toBe(false);

    expect(await hasSuperAdmin(prisma)).toBe(true);

    const actions = store.auditLogs.map((l) => l.action);
    expect(actions).toContain('COMPANY_CREATED');
    expect(actions).toContain('SUPER_ADMIN_CREATED');

    await expect(performOneTimeSetup(prisma, VALID_SETUP_INPUT)).rejects.toThrow(
      SetupAlreadyCompletedError,
    );
  });

  it('has no public signup or registration endpoints', async () => {
    const app = createApp({ prisma, otpSender });
    const res1 = await request(app).post('/api/auth/register').send({});
    const res2 = await request(app).post('/api/auth/signup').send({});
    expect(res1.status).toBe(404);
    expect(res2.status).toBe(404);
  });

  it('enforces password change and MFA setup on first login, then supports Email+Password and Mobile+OTP logins', async () => {
    await performOneTimeSetup(prisma, VALID_SETUP_INPUT);
    const app = createApp({ prisma, otpSender });

    // 1. First login with Email + Password
    const firstLogin = await request(app).post('/api/auth/login/email').send({
      email: 'rajiv.admin@example.com',
      password: 'Initial@Password1',
    });

    expect(firstLogin.status).toBe(200);
    expect(firstLogin.body.status).toBe('ACTION_REQUIRED');
    expect(firstLogin.body.nextStep).toBe('CHANGE_PASSWORD');
    expect(firstLogin.body.requiresPasswordChange).toBe(true);
    expect(firstLogin.body.requiresMfaSetup).toBe(true);
    const onboardingToken = firstLogin.body.challengeToken as string;

    // 2. Protected route blocked before onboarding finishes
    const blockedMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${onboardingToken}`);
    expect(blockedMe.status).toBe(403);

    // 3. MFA setup blocked until initial password is changed
    const blockedMfaSetup = await request(app)
      .post('/api/auth/mfa/setup')
      .set('Authorization', `Bearer ${onboardingToken}`);
    expect(blockedMfaSetup.status).toBe(403);
    expect(blockedMfaSetup.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    // 4. Reusing initial password is rejected
    const samePwRes = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${onboardingToken}`)
      .send({ newPassword: 'Initial@Password1' });
    expect(samePwRes.status).toBe(400);

    // 5. Change password succeeds and moves to SETUP_MFA
    const changePwRes = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${onboardingToken}`)
      .send({ newPassword: 'NewStrong@Password2' });
    expect(changePwRes.status).toBe(200);
    expect(changePwRes.body.status).toBe('ACTION_REQUIRED');
    expect(changePwRes.body.nextStep).toBe('SETUP_MFA');

    // 6. Initiate MFA setup
    const mfaSetupRes = await request(app)
      .post('/api/auth/mfa/setup')
      .set('Authorization', `Bearer ${onboardingToken}`);
    expect(mfaSetupRes.status).toBe(200);
    expect(mfaSetupRes.body.otpauthUrl).toContain('otpauth://totp/');
    expect(mfaSetupRes.body.qrCodeDataUrl).toContain('data:image/png;base64,');
    const secretBase32 = mfaSetupRes.body.manualEntryKey as string;

    // Generate valid 6-digit TOTP code
    const totp = new OTPAuth.TOTP({
      issuer: 'Rajiv ERP',
      label: 'rajiv.admin@example.com',
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secretBase32),
    });
    const validTotpCode = totp.generate();

    // 7. Confirm MFA setup with wrong code fails, valid code succeeds and returns accessToken
    const badConfirm = await request(app)
      .post('/api/auth/mfa/confirm')
      .set('Authorization', `Bearer ${onboardingToken}`)
      .send({ code: '000000' });
    expect(badConfirm.status).toBe(401);

    const confirmRes = await request(app)
      .post('/api/auth/mfa/confirm')
      .set('Authorization', `Bearer ${onboardingToken}`)
      .send({ code: validTotpCode });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.status).toBe('AUTHENTICATED');
    expect(confirmRes.body.accessToken).toBeTruthy();

    // 8. Access protected /api/auth/me with accessToken
    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${confirmRes.body.accessToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.email).toBe('rajiv.admin@example.com');
    expect(meRes.body.company.gstNumber).toBe('27AAPFU0939F1ZV');

    // 9. Subsequent login via Mobile + OTP -> MFA_REQUIRED -> /mfa/verify
    const otpReqRes = await request(app)
      .post('/api/auth/login/otp/request')
      .send({ mobileNumber: '9876543210' });
    expect(otpReqRes.status).toBe(200);
    expect(otpSender.sent).toHaveLength(1);
    const otpCode = otpSender.sent[0].otp;

    const otpLoginRes = await request(app)
      .post('/api/auth/login/otp/verify')
      .send({ mobileNumber: '9876543210', otp: otpCode });
    expect(otpLoginRes.status).toBe(200);
    expect(otpLoginRes.body.status).toBe('MFA_REQUIRED');
    expect(otpLoginRes.body.nextStep).toBe('VERIFY_MFA');

    // Replaying consumed OTP fails
    const replayOtpRes = await request(app)
      .post('/api/auth/login/otp/verify')
      .send({ mobileNumber: '9876543210', otp: otpCode });
    expect(replayOtpRes.status).toBe(401);

    // Complete MFA login
    const mfaVerifyRes = await request(app)
      .post('/api/auth/mfa/verify')
      .set('Authorization', `Bearer ${otpLoginRes.body.challengeToken}`)
      .send({ code: totp.generate() });
    expect(mfaVerifyRes.status).toBe(200);
    expect(mfaVerifyRes.body.status).toBe('AUTHENTICATED');
    expect(mfaVerifyRes.body.accessToken).toBeTruthy();

    // 10. Subsequent login via Email + Password also requires MFA verification
    const secondEmailLogin = await request(app).post('/api/auth/login/email').send({
      email: 'rajiv.admin@example.com',
      password: 'NewStrong@Password2',
    });
    expect(secondEmailLogin.status).toBe(200);
    expect(secondEmailLogin.body.status).toBe('MFA_REQUIRED');
    expect(secondEmailLogin.body.nextStep).toBe('VERIFY_MFA');
  });

  it('enforces password change and MFA setup when first login uses Mobile + OTP', async () => {
    await performOneTimeSetup(prisma, VALID_SETUP_INPUT);
    const app = createApp({ prisma, otpSender });

    await request(app)
      .post('/api/auth/login/otp/request')
      .send({ mobileNumber: '+919876543210' });
    expect(otpSender.sent).toHaveLength(1);

    const firstOtpLogin = await request(app)
      .post('/api/auth/login/otp/verify')
      .send({ mobileNumber: '+919876543210', otp: otpSender.sent[0].otp });

    expect(firstOtpLogin.status).toBe(200);
    expect(firstOtpLogin.body.status).toBe('ACTION_REQUIRED');
    expect(firstOtpLogin.body.nextStep).toBe('CHANGE_PASSWORD');
    expect(firstOtpLogin.body.requiresPasswordChange).toBe(true);
    expect(firstOtpLogin.body.requiresMfaSetup).toBe(true);
  });
});
