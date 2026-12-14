import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Prisma, PrismaClient, UserRole } from '@prisma/client';
import { createApp } from '../src/app';
import { resetEnvCacheForTests } from '../src/config/env';
import { EmailMessage, EmailSender } from '../src/services/email.service';
import { OtpSender } from '../src/services/otp.service';
import { performOneTimeSetup } from '../src/services/setup.service';
import { SmsSender } from '../src/services/sms.service';

interface InMemoryStore {
  companies: any[];
  users: any[];
  departments: any[];
  employees: any[];
  employeeDepartments: any[];
  modules: any[];
  roles: any[];
  rolePermissions: any[];
  userDepartmentRoles: any[];
  userDepartmentPermissions: any[];
  employeeSequences: Map<string, number>;
  otpCodes: any[];
  auditLogs: any[];
}

function makePrismaUniqueError(): Error {
  const err = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: '6.19.0',
  });
  return err;
}

function matchesStringFilter(value: string | null | undefined, filter: any): boolean {
  if (filter === undefined) return true;
  if (typeof filter === 'string') return value === filter;
  if (filter && typeof filter === 'object') {
    const val = value ?? '';
    if (filter.equals !== undefined) {
      return filter.mode === 'insensitive'
        ? val.toLowerCase() === String(filter.equals).toLowerCase()
        : val === filter.equals;
    }
    if (filter.contains !== undefined) {
      return filter.mode === 'insensitive'
        ? val.toLowerCase().includes(String(filter.contains).toLowerCase())
        : val.includes(String(filter.contains));
    }
  }
  return true;
}

function createFakePrisma(): { prisma: PrismaClient; store: InMemoryStore } {
  const store: InMemoryStore = {
    companies: [],
    users: [],
    departments: [],
    employees: [],
    employeeDepartments: [],
    modules: [],
    roles: [],
    rolePermissions: [],
    userDepartmentRoles: [],
    userDepartmentPermissions: [],
    employeeSequences: new Map(),
    otpCodes: [],
    auditLogs: [],
  };

  let txQueue = Promise.resolve();

  function cloneStore(): InMemoryStore {
    return {
      companies: store.companies.map((c) => ({ ...c })),
      users: store.users.map((u) => ({ ...u })),
      departments: store.departments.map((d) => ({ ...d })),
      employees: store.employees.map((e) => ({ ...e })),
      employeeDepartments: store.employeeDepartments.map((ed) => ({ ...ed })),
      modules: store.modules.map((m) => ({ ...m })),
      roles: store.roles.map((r) => ({ ...r })),
      rolePermissions: store.rolePermissions.map((rp) => ({ ...rp })),
      userDepartmentRoles: store.userDepartmentRoles.map((udr) => ({ ...udr })),
      userDepartmentPermissions: store.userDepartmentPermissions.map((udp) => ({ ...udp })),
      employeeSequences: new Map(store.employeeSequences),
      otpCodes: store.otpCodes.map((o) => ({ ...o })),
      auditLogs: store.auditLogs.map((a) => ({ ...a })),
    };
  }

  function restoreStore(snapshot: InMemoryStore): void {
    store.companies = snapshot.companies;
    store.users = snapshot.users;
    store.departments = snapshot.departments;
    store.employees = snapshot.employees;
    store.employeeDepartments = snapshot.employeeDepartments;
    store.modules = snapshot.modules;
    store.roles = snapshot.roles;
    store.rolePermissions = snapshot.rolePermissions;
    store.userDepartmentRoles = snapshot.userDepartmentRoles;
    store.userDepartmentPermissions = snapshot.userDepartmentPermissions;
    store.employeeSequences = snapshot.employeeSequences;
    store.otpCodes = snapshot.otpCodes;
    store.auditLogs = snapshot.auditLogs;
  }

  function matchIdFilter(value: string, filter: any): boolean {
    if (filter === undefined) return true;
    if (typeof filter === 'string') return value === filter;
    if (filter && typeof filter === 'object') {
      if (filter.not !== undefined && value === filter.not) return false;
      if (Array.isArray(filter.in) && !filter.in.includes(value)) return false;
    }
    return true;
  }

  function matchUserWhere(u: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(u.id, where.id)) return false;
    if (where.companyId && u.companyId !== where.companyId) return false;
    if (where.role && u.role !== where.role) return false;
    if (where.isActive !== undefined && u.isActive !== where.isActive) return false;
    if (where.email && typeof where.email === 'string' && u.email !== where.email) return false;
    if (where.mobileNumber && typeof where.mobileNumber === 'string' && u.mobileNumber !== where.mobileNumber) return false;
    if (Array.isArray(where.OR)) {
      const anyMatch = where.OR.some((clause: any) => matchUserWhere(u, clause));
      if (!anyMatch) return false;
    }
    if (where.name && !matchesStringFilter(u.name, where.name)) return false;
    if (where.email && typeof where.email === 'object' && !matchesStringFilter(u.email, where.email)) {
      return false;
    }
    if (
      where.mobileNumber &&
      typeof where.mobileNumber === 'object' &&
      !matchesStringFilter(u.mobileNumber, where.mobileNumber)
    ) {
      return false;
    }
    return true;
  }

  function matchDepartmentWhere(d: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(d.id, where.id)) return false;
    if (where.companyId && d.companyId !== where.companyId) return false;
    if (where.isActive !== undefined && d.isActive !== where.isActive) return false;
    if (where.name && !matchesStringFilter(d.name, where.name)) return false;
    if (where.code && !matchesStringFilter(d.code, where.code)) return false;
    if (where.description && !matchesStringFilter(d.description, where.description)) return false;
    if (Array.isArray(where.OR)) {
      const anyMatch = where.OR.some((clause: any) => matchDepartmentWhere(d, clause));
      if (!anyMatch) return false;
    }
    return true;
  }

  function attachDepartmentIncludes(d: any, include: any): any {
    const out = { ...d };
    if (include?._count?.select) {
      out._count = {};
      if (include._count.select.employees) {
        out._count.employees = store.employees.filter((e) => e.departmentId === d.id).length;
      }
      if (include._count.select.employeeDepartments) {
        out._count.employeeDepartments = store.employeeDepartments.filter(
          (ed) => ed.departmentId === d.id,
        ).length;
      }
    }
    return out;
  }

  function matchEmployeeWhere(e: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(e.id, where.id)) return false;
    if (where.userId && e.userId !== where.userId) return false;
    if (where.companyId && e.companyId !== where.companyId) return false;
    if (where.departmentId && !matchIdFilter(e.departmentId, where.departmentId)) return false;
    if (where.employeeCode && !matchesStringFilter(e.employeeCode, where.employeeCode)) return false;
    if (where.designation && !matchesStringFilter(e.designation, where.designation)) return false;
    if (where.employeeDepartments?.some) {
      const someClause = where.employeeDepartments.some;
      const matched = store.employeeDepartments.some(
        (ed) =>
          ed.employeeId === e.id &&
          (!someClause.departmentId || matchIdFilter(ed.departmentId, someClause.departmentId)),
      );
      if (!matched) return false;
    }
    if (where.user) {
      const user = store.users.find((u) => u.id === e.userId);
      if (!user || !matchUserWhere(user, where.user)) return false;
    }
    if (Array.isArray(where.AND)) {
      const allMatch = where.AND.every((clause: any) => matchEmployeeWhere(e, clause));
      if (!allMatch) return false;
    }
    if (Array.isArray(where.OR)) {
      const anyMatch = where.OR.some((clause: any) => matchEmployeeWhere(e, clause));
      if (!anyMatch) return false;
    }
    return true;
  }

  function attachEmployeeIncludes(e: any, include: any): any {
    const out = { ...e };
    if (include?.user) {
      const user = { ...store.users.find((u) => u.id === e.userId) };
      if (typeof include.user === 'object' && include.user.include?.departmentRoles) {
        user.departmentRoles = store.userDepartmentRoles
          .filter((udr) => udr.userId === user.id)
          .map((udr) => ({
            ...udr,
            role: { ...store.roles.find((r) => r.id === udr.roleId) },
          }));
      }
      out.user = user;
    }
    if (include?.department) {
      out.department = { ...store.departments.find((d) => d.id === e.departmentId) };
    }
    if (include?.employeeDepartments) {
      out.employeeDepartments = store.employeeDepartments
        .filter((ed) => ed.employeeId === e.id)
        .map((ed) => ({
          ...ed,
          department: { ...store.departments.find((d) => d.id === ed.departmentId) },
        }));
    }
    return out;
  }

  const client: any = {
    company: {
      create: async ({ data }: any) => {
        if (store.companies.some((c) => c.gstNumber === data.gstNumber)) {
          throw makePrismaUniqueError();
        }
        const record = {
          id: crypto.randomUUID(),
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.companies.push(record);
        return { ...record };
      },
      findUnique: async ({ where }: any) => {
        const company = store.companies.find((c) => c.id === where.id);
        return company ? { ...company } : null;
      },
    },
    user: {
      findFirst: async ({ where }: any) => {
        const found = store.users.find((u) => matchUserWhere(u, where));
        return found ? { ...found } : null;
      },
      findUnique: async ({ where, include }: any) => {
        const user = store.users.find((u) => matchUserWhere(u, where)) ?? null;
        if (!user) return null;
        if (include?.company) {
          const company = store.companies.find((c) => c.id === user.companyId) ?? null;
          return { ...user, company };
        }
        return { ...user };
      },
      count: async ({ where }: any) => {
        return store.users.filter((u) => matchUserWhere(u, where)).length;
      },
      findMany: async ({ where, skip = 0, take }: any) => {
        const filtered = store.users
          .filter((u) => matchUserWhere(u, where))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((u) => ({ ...u }));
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
          throw makePrismaUniqueError();
        }
        const record = {
          id: crypto.randomUUID(),
          address: null,
          createdById: null,
          updatedById: null,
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
        const nextUser = { ...store.users[idx], ...data, updatedAt: new Date() };
        if (
          store.users.some(
            (u, i) =>
              i !== idx &&
              (u.email === nextUser.email || u.mobileNumber === nextUser.mobileNumber),
          )
        ) {
          throw makePrismaUniqueError();
        }
        store.users[idx] = nextUser;
        return { ...nextUser };
      },
    },
    department: {
      findFirst: async ({ where, include }: any) => {
        const found = store.departments.find((d) => matchDepartmentWhere(d, where));
        return found ? attachDepartmentIncludes(found, include) : null;
      },
      count: async ({ where }: any) => {
        return store.departments.filter((d) => matchDepartmentWhere(d, where)).length;
      },
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.departments
          .filter((d) => matchDepartmentWhere(d, where))
          .sort((a, b) => a.name.localeCompare(b.name));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((d) => attachDepartmentIncludes(d, include));
      },
      create: async ({ data, include }: any) => {
        if (
          store.departments.some(
            (d) =>
              d.companyId === data.companyId &&
              (d.name.toLowerCase() === data.name.toLowerCase() ||
                (data.code && d.code && d.code.toLowerCase() === data.code.toLowerCase())),
          )
        ) {
          throw makePrismaUniqueError();
        }
        const record = {
          id: crypto.randomUUID(),
          code: null,
          description: null,
          isActive: true,
          createdById: null,
          updatedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.departments.push(record);
        return attachDepartmentIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.departments.findIndex((d) => d.id === where.id);
        if (idx === -1) throw new Error('Department not found');
        const nextDept = { ...store.departments[idx], ...data, updatedAt: new Date() };
        if (
          store.departments.some(
            (d, i) =>
              i !== idx &&
              d.companyId === nextDept.companyId &&
              (d.name.toLowerCase() === nextDept.name.toLowerCase() ||
                (nextDept.code && d.code && d.code.toLowerCase() === nextDept.code.toLowerCase())),
          )
        ) {
          throw makePrismaUniqueError();
        }
        store.departments[idx] = nextDept;
        return attachDepartmentIncludes(nextDept, include);
      },
    },
    employee: {
      findFirst: async ({ where, include }: any) => {
        const found = store.employees.find((e) => matchEmployeeWhere(e, where));
        return found ? attachEmployeeIncludes(found, include) : null;
      },
      findUnique: async ({ where, include }: any) => {
        const found = store.employees.find((e) => matchEmployeeWhere(e, where));
        return found ? attachEmployeeIncludes(found, include) : null;
      },
      count: async ({ where }: any) => {
        return store.employees.filter((e) => matchEmployeeWhere(e, where)).length;
      },
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.employees
          .filter((e) => matchEmployeeWhere(e, where))
          .sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((e) => attachEmployeeIncludes(e, include));
      },
      create: async ({ data, include }: any) => {
        if (
          store.employees.some(
            (e) =>
              e.userId === data.userId ||
              (e.companyId === data.companyId && e.employeeCode === data.employeeCode),
          )
        ) {
          throw makePrismaUniqueError();
        }
        const record = {
          id: crypto.randomUUID(),
          photoUrl: null,
          createdById: null,
          updatedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.employees.push(record);
        return attachEmployeeIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.employees.findIndex((e) => e.id === where.id);
        if (idx === -1) throw new Error('Employee not found');
        const nextEmp = { ...store.employees[idx], ...data, updatedAt: new Date() };
        store.employees[idx] = nextEmp;
        return attachEmployeeIncludes(nextEmp, include);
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
    employeeDepartment: {
      findFirst: async ({ where }: any) => {
        const found = store.employeeDepartments.find((ed) => {
          if (where.employeeId && ed.employeeId !== where.employeeId) return false;
          if (where.departmentId && ed.departmentId !== where.departmentId) return false;
          return true;
        });
        return found ? { ...found } : null;
      },
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          isPrimary: false,
          assignedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.employeeDepartments.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.employeeDepartments.findIndex((ed) => ed.id === where.id);
        if (idx === -1) throw new Error('EmployeeDepartment not found');
        store.employeeDepartments[idx] = {
          ...store.employeeDepartments[idx],
          ...data,
          updatedAt: new Date(),
        };
        return { ...store.employeeDepartments[idx] };
      },
      deleteMany: async ({ where }: any) => {
        const before = store.employeeDepartments.length;
        store.employeeDepartments = store.employeeDepartments.filter((ed) => {
          if (where.employeeId && ed.employeeId !== where.employeeId) return true;
          if (where.departmentId && !matchIdFilter(ed.departmentId, where.departmentId)) return true;
          return false;
        });
        return { count: before - store.employeeDepartments.length };
      },
    },
    module: {
      findFirst: async () => null,
      findMany: async () => [],
      count: async () => 0,
    },
    role: {
      findFirst: async () => null,
      findMany: async () => [],
      count: async () => 0,
    },
    rolePermission: {
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
    },
    userDepartmentRole: {
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
    },
    userDepartmentPermission: {
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
    },
    $queryRaw: async (_strings: TemplateStringsArray, companyId: string) => {
      const next = (store.employeeSequences.get(companyId) ?? 0) + 1;
      store.employeeSequences.set(companyId, next);
      return [{ last_value: next }];
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      const run = txQueue.then(async () => {
        const snapshot = cloneStore();
        try {
          return await fn(client);
        } catch (err) {
          restoreStore(snapshot);
          throw err;
        }
      });
      txQueue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };

  return { prisma: client as PrismaClient, store };
}

class MemoryEmailSender implements EmailSender {
  public sent: EmailMessage[] = [];

  async sendEmail(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }
}

class MemorySmsSender implements SmsSender {
  public sent: { mobileNumber: string; message: string }[] = [];

  async sendSms(mobileNumber: string, message: string): Promise<void> {
    this.sent.push({ mobileNumber, message });
  }
}

class MemoryOtpSender implements OtpSender {
  public sent: { mobileNumber: string; otp: string }[] = [];

  async sendOtp(mobileNumber: string, otp: string): Promise<void> {
    this.sent.push({ mobileNumber, otp });
  }
}

const VALID_SETUP_INPUT = {
  superAdmin: {
    name: 'Dr. Rajiv Sharma',
    email: 'superadmin@rajivhomoeo.com',
    mobileNumber: '9876543210',
    password: 'Super@Password1',
  },
  company: {
    name: 'Rajiv Homoeopathy Clinics & Pharmacy',
    address: 'MG Road, Pune, Maharashtra',
    gstNumber: '27AAPFU0939F1ZV',
    contactNumber: '9876500000',
    email: 'info@rajivhomoeo.com',
  },
};

function extractTempPasswordFromText(text: string): string {
  const match = text.match(/(?:Temporary Password|New Temporary Password):\s*(\S+)/);
  if (!match) {
    throw new Error(`Could not extract temporary password from email text:\n${text}`);
  }
  return match[1];
}

async function completeOnboardingAndLogin(
  app: ReturnType<typeof createApp>,
  email: string,
  initialPassword: string,
  newPassword: string,
): Promise<{ accessToken: string; totpSecret: string }> {
  const loginRes = await request(app)
    .post('/api/auth/login/email')
    .send({ email, password: initialPassword });
  expect(loginRes.status).toBe(200);
  expect(loginRes.body.status).toBe('ACTION_REQUIRED');
  expect(loginRes.body.nextStep).toBe('CHANGE_PASSWORD');
  expect(loginRes.body.requiresPasswordChange).toBe(true);

  const onboardingToken = loginRes.body.challengeToken as string;

  const changePwRes = await request(app)
    .post('/api/auth/change-password')
    .set('Authorization', `Bearer ${onboardingToken}`)
    .send({ newPassword });
  expect(changePwRes.status).toBe(200);
  expect(changePwRes.body.nextStep).toBe('SETUP_MFA');

  const mfaSetupRes = await request(app)
    .post('/api/auth/mfa/setup')
    .set('Authorization', `Bearer ${onboardingToken}`);
  expect(mfaSetupRes.status).toBe(200);
  const totpSecret = mfaSetupRes.body.manualEntryKey as string;

  const totp = new OTPAuth.TOTP({
    issuer: 'Rajiv ERP',
    label: email,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(totpSecret),
  });

  const confirmRes = await request(app)
    .post('/api/auth/mfa/confirm')
    .set('Authorization', `Bearer ${onboardingToken}`)
    .send({ code: totp.generate() });
  expect(confirmRes.status).toBe(200);
  expect(confirmRes.body.status).toBe('AUTHENTICATED');

  return {
    accessToken: confirmRes.body.accessToken as string,
    totpSecret,
  };
}

describe('Admin, Department, and Employee Management Modules', () => {
  const testUploadRoot = path.resolve(process.cwd(), 'tmp-test-uploads');
  let prisma: PrismaClient;
  let store: InMemoryStore;
  let emailSender: MemoryEmailSender;
  let smsSender: MemorySmsSender;
  let otpSender: MemoryOtpSender;
  let app: ReturnType<typeof createApp>;
  let superAdminToken: string;

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/rajiv_erp';
    process.env.JWT_SECRET = 'test-jwt-secret-minimum-32-characters-long';
    process.env.MFA_ENCRYPTION_KEY = 'test-mfa-secret-minimum-32-characters-long';
    process.env.OTP_HMAC_SECRET = 'test-otp-secret-minimum-32-characters-long';
    process.env.UPLOAD_DIR = 'tmp-test-uploads';
    resetEnvCacheForTests();

    const fake = createFakePrisma();
    prisma = fake.prisma;
    store = fake.store;
    emailSender = new MemoryEmailSender();
    smsSender = new MemorySmsSender();
    otpSender = new MemoryOtpSender();
    app = createApp({ prisma, otpSender, emailSender, smsSender });

    await performOneTimeSetup(prisma, VALID_SETUP_INPUT);
    const auth = await completeOnboardingAndLogin(
      app,
      'superadmin@rajivhomoeo.com',
      'Super@Password1',
      'Super@Password2',
    );
    superAdminToken = auth.accessToken;
  }, 15000);

  afterAll(async () => {
    await fs.promises.rm(testUploadRoot, { recursive: true, force: true });
  });

  it('allows Super Admin to create, onboard, edit, reset password, and deactivate Admins with email credentials and audit logs', async () => {
    // 1. Create Admin
    const createRes = await request(app)
      .post('/api/admins')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Anita Kulkarni',
        email: 'Anita.Admin@RajivHomoeo.com',
        phoneNumber: '9822011223',
        address: '12, FC Road, Pune, Maharashtra',
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.notifications.emailSent).toBe(true);
    expect(createRes.body.admin.role).toBe('ADMIN');
    expect(createRes.body.admin.email).toBe('anita.admin@rajivhomoeo.com');
    expect(createRes.body.admin.phoneNumber).toBe('+919822011223');
    expect(createRes.body.admin.address).toBe('12, FC Road, Pune, Maharashtra');
    expect(createRes.body.admin.mustChangePassword).toBe(true);
    expect(createRes.body.admin.passwordHash).toBeUndefined();

    const adminId = createRes.body.admin.id as string;

    // Email template sent to registered email
    expect(emailSender.sent).toHaveLength(1);
    const welcomeEmail = emailSender.sent[0];
    expect(welcomeEmail.to).toBe('anita.admin@rajivhomoeo.com');
    expect(welcomeEmail.html).toContain('Anita Kulkarni');
    expect(welcomeEmail.html).toContain('Rajiv Homoeopathy Clinics &amp; Pharmacy');
    const tempPassword = extractTempPasswordFromText(welcomeEmail.text);

    // 2. Admin forced to change password & set up MFA on first login
    const adminAuth = await completeOnboardingAndLogin(
      app,
      'anita.admin@rajivhomoeo.com',
      tempPassword,
      'Admin@NewPass1',
    );

    // 3. Admin is forbidden from managing Admins (403)
    const forbiddenRes = await request(app)
      .get('/api/admins')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`);
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.body.error.code).toBe('INSUFFICIENT_ROLE');

    // 4. Super Admin can list and edit Admin
    const listRes = await request(app)
      .get('/api/admins?search=anita')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.items).toHaveLength(1);

    const updateRes = await request(app)
      .patch(`/api/admins/${adminId}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Anita Deshmukh',
        address: '45, Koregaon Park, Pune',
      });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.admin.name).toBe('Anita Deshmukh');

    // 5. Super Admin resets Admin password -> forces change on next login
    const resetRes = await request(app)
      .post(`/api/admins/${adminId}/reset-password`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.admin.mustChangePassword).toBe(true);
    expect(emailSender.sent).toHaveLength(2);
    const resetTempPw = extractTempPasswordFromText(emailSender.sent[1].text);

    const postResetLogin = await request(app).post('/api/auth/login/email').send({
      email: 'anita.admin@rajivhomoeo.com',
      password: resetTempPw,
    });
    expect(postResetLogin.status).toBe(200);
    expect(postResetLogin.body.status).toBe('ACTION_REQUIRED');
    expect(postResetLogin.body.nextStep).toBe('CHANGE_PASSWORD');

    // 6. Super Admin deactivates Admin -> existing token & login immediately blocked
    const deactivateRes = await request(app)
      .post(`/api/admins/${adminId}/deactivate`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(deactivateRes.status).toBe(200);
    expect(deactivateRes.body.admin.isActive).toBe(false);

    const blockedMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`);
    expect(blockedMe.status).toBe(401);

    const actions = store.auditLogs.map((l) => l.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'ADMIN_CREATED',
        'ADMIN_UPDATED',
        'ADMIN_PASSWORD_RESET',
        'ADMIN_DEACTIVATED',
      ]),
    );
  }, 20000);

  it('supports dynamic Department creation, renaming, editing, deactivation, and duplicate protection for Admin and Super Admin', async () => {
    // Create an Admin to verify Admin can manage departments
    await request(app)
      .post('/api/admins')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Vikram Joshi',
        email: 'vikram.admin@rajivhomoeo.com',
        phoneNumber: '9811122233',
        address: 'Connaught Place, New Delhi',
      });
    const adminTempPw = extractTempPasswordFromText(emailSender.sent[0].text);
    const adminAuth = await completeOnboardingAndLogin(
      app,
      'vikram.admin@rajivhomoeo.com',
      adminTempPw,
      'Vikram@Pass123',
    );

    // 1. Admin creates departments dynamically
    const dept1Res = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({
        name: 'Clinical Consultation',
        code: 'clinic',
        description: 'Homoeopathic physician consultations across branches',
      });
    expect(dept1Res.status).toBe(201);
    expect(dept1Res.body.department.name).toBe('Clinical Consultation');
    expect(dept1Res.body.department.code).toBe('CLINIC');
    expect(dept1Res.body.department.isActive).toBe(true);
    const deptId = dept1Res.body.department.id as string;

    // Duplicate case-insensitive department name rejected
    const dupRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ name: 'clinical consultation' });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('DUPLICATE_DEPARTMENT');

    // 2. Rename & edit department
    const renameRes = await request(app)
      .patch(`/api/departments/${deptId}`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({
        name: 'Homoeopathy Clinic',
        description: 'Updated consultation department',
      });
    expect(renameRes.status).toBe(200);
    expect(renameRes.body.department.name).toBe('Homoeopathy Clinic');

    // 3. Deactivate and reactivate department
    const deactRes = await request(app)
      .post(`/api/departments/${deptId}/deactivate`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`);
    expect(deactRes.status).toBe(200);
    expect(deactRes.body.department.isActive).toBe(false);

    const actRes = await request(app)
      .post(`/api/departments/${deptId}/activate`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(actRes.status).toBe(200);
    expect(actRes.body.department.isActive).toBe(true);

    const listRes = await request(app)
      .get('/api/departments')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.items).toHaveLength(1);
    expect(listRes.body.items[0].name).toBe('Homoeopathy Clinic');

    const actions = store.auditLogs.map((l) => l.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'DEPARTMENT_CREATED',
        'DEPARTMENT_UPDATED',
        'DEPARTMENT_DEACTIVATED',
        'DEPARTMENT_ACTIVATED',
      ]),
    );
  }, 20000);

  it('creates Employees with sequential concurrency-safe IDs, Email & SMS credentials, photo upload, onboarding, editing, password reset, and deactivation', async () => {
    // Create Admin + two Departments
    await request(app)
      .post('/api/admins')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Meera Nair',
        email: 'meera.admin@rajivhomoeo.com',
        phoneNumber: '9833011224',
        address: 'Indiranagar, Bengaluru',
      });
    const adminTempPw = extractTempPasswordFromText(emailSender.sent[0].text);
    const adminAuth = await completeOnboardingAndLogin(
      app,
      'meera.admin@rajivhomoeo.com',
      adminTempPw,
      'Meera@Pass123',
    );
    emailSender.sent = [];

    const clinicDeptRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ name: 'Homoeopathy Dispensary', code: 'DISP' });
    const pharmacyDeptRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ name: 'Pharmacy & Inventory', code: 'PHARM' });
    const inactiveDeptRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ name: 'Archived Dept', code: 'ARCH' });
    const clinicDeptId = clinicDeptRes.body.department.id as string;
    const pharmacyDeptId = pharmacyDeptRes.body.department.id as string;
    const inactiveDeptId = inactiveDeptRes.body.department.id as string;

    await request(app)
      .post(`/api/departments/${inactiveDeptId}/deactivate`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`);

    // Reject creating employee in inactive department
    const inactiveAssignRes = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({
        name: 'Test Blocked',
        email: 'blocked@rajivhomoeo.com',
        phoneNumber: '9899900001',
        address: '10, MG Road, Bengaluru',
        position: 'Pharmacist',
        departmentId: inactiveDeptId,
        bloodGroup: 'O+',
      });
    expect(inactiveAssignRes.status).toBe(400);
    expect(inactiveAssignRes.body.error.code).toBe('INACTIVE_DEPARTMENT');

    // 1. Create Employee #1 with multipart/form-data photo upload
    const pngStub = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const emp1Res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .field('name', 'Dr. Sneha Verma')
      .field('email', 'sneha.verma@rajivhomoeo.com')
      .field('phoneNumber', '9845012345')
      .field('address', '22, Jayanagar, Bengaluru')
      .field('designation', 'Senior Homoeopathic Physician')
      .field('departmentId', clinicDeptId)
      .field('bloodGroup', 'b+')
      .attach('photo', pngStub, { filename: 'sneha.png', contentType: 'image/png' });

    expect(emp1Res.status).toBe(201);
    expect(emp1Res.body.employee.employeeId).toBe('EMP-0001');
    expect(emp1Res.body.employee.bloodGroup).toBe('B+');
    expect(emp1Res.body.employee.photoUrl).toMatch(/^\/uploads\/employees\/.+\.png$/);
    expect(emp1Res.body.employee.department.id).toBe(clinicDeptId);
    expect(emp1Res.body.employee.mustChangePassword).toBe(true);
    expect(emp1Res.body.notifications).toEqual({ emailSent: true, smsSent: true });

    // Check Email & SMS sent for EMP-0001
    expect(emailSender.sent).toHaveLength(1);
    expect(emailSender.sent[0].to).toBe('sneha.verma@rajivhomoeo.com');
    expect(emailSender.sent[0].html).toContain('EMP-0001');
    expect(emailSender.sent[0].html).toContain('Senior Homoeopathic Physician');
    expect(smsSender.sent).toHaveLength(1);
    expect(smsSender.sent[0].mobileNumber).toBe('+919845012345');
    expect(smsSender.sent[0].message).toContain('EMP-0001');

    const emp1TempPw = extractTempPasswordFromText(emailSender.sent[0].text);

    // 2. Employee #1 forced to change password on first login -> MFA setup -> /api/auth/me includes employee profile
    const emp1Auth = await completeOnboardingAndLogin(
      app,
      'sneha.verma@rajivhomoeo.com',
      emp1TempPw,
      'Sneha@Strong1',
    );

    const emp1Me = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${emp1Auth.accessToken}`);
    expect(emp1Me.status).toBe(200);
    expect(emp1Me.body.employee.employeeId).toBe('EMP-0001');
    expect(emp1Me.body.employee.department.name).toBe('Homoeopathy Dispensary');

    // Employee cannot access Admin, Department, or Employee management routes
    const empBlocked = await request(app)
      .get('/api/employees')
      .set('Authorization', `Bearer ${emp1Auth.accessToken}`);
    expect(empBlocked.status).toBe(403);

    // 3. Concurrent creation of 5 employees produces EMP-0002 .. EMP-0006 without duplicates
    const concurrentRequests = Array.from({ length: 5 }, (_, idx) =>
      request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${adminAuth.accessToken}`)
        .send({
          name: `Staff Member ${idx + 2}`,
          email: `staff${idx + 2}@rajivhomoeo.com`,
          phoneNumber: `984500000${idx + 2}`,
          address: `Branch ${idx + 2}, Mumbai`,
          position: 'Dispensary Pharmacist',
          departmentId: pharmacyDeptId,
          bloodGroup: 'O+',
          photoUrl: `https://cdn.rajivhomoeo.com/photos/staff-${idx + 2}.jpg`,
        }),
    );

    const concurrentResponses = await Promise.all(concurrentRequests);
    for (const res of concurrentResponses) {
      expect(res.status).toBe(201);
    }
    const generatedIds = concurrentResponses
      .map((r) => r.body.employee.employeeId as string)
      .sort();
    expect(generatedIds).toEqual(['EMP-0002', 'EMP-0003', 'EMP-0004', 'EMP-0005', 'EMP-0006']);

    // 4. Department employee listing shows employees in that department
    const deptEmployeesRes = await request(app)
      .get(`/api/departments/${pharmacyDeptId}/employees`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`);
    expect(deptEmployeesRes.status).toBe(200);
    expect(deptEmployeesRes.body.items).toHaveLength(5);

    // 5. Edit employee details & transfer department
    const emp1Id = emp1Res.body.employee.id as string;
    const editEmpRes = await request(app)
      .patch(`/api/employees/${emp1Id}`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({
        designation: 'Chief Homoeopathic Consultant',
        departmentId: pharmacyDeptId,
      });
    expect(editEmpRes.status).toBe(200);
    expect(editEmpRes.body.employee.designation).toBe('Chief Homoeopathic Consultant');
    expect(editEmpRes.body.employee.department.id).toBe(pharmacyDeptId);

    // 6. Reset employee password -> sends Email + SMS and sets mustChangePassword: true
    emailSender.sent = [];
    smsSender.sent = [];
    const resetEmpPwRes = await request(app)
      .post(`/api/employees/${emp1Id}/reset-password`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(resetEmpPwRes.status).toBe(200);
    expect(resetEmpPwRes.body.employee.mustChangePassword).toBe(true);
    expect(resetEmpPwRes.body.notifications).toEqual({ emailSent: true, smsSent: true });
    expect(emailSender.sent).toHaveLength(1);
    expect(smsSender.sent).toHaveLength(1);

    // 7. Deactivate employee -> existing token immediately rejected
    const deactEmpRes = await request(app)
      .post(`/api/employees/${emp1Id}/deactivate`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`);
    expect(deactEmpRes.status).toBe(200);
    expect(deactEmpRes.body.employee.isActive).toBe(false);

    const emp1BlockedMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${emp1Auth.accessToken}`);
    expect(emp1BlockedMe.status).toBe(401);

    const actions = store.auditLogs.map((l) => l.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'EMPLOYEE_CREATED',
        'EMPLOYEE_UPDATED',
        'EMPLOYEE_PASSWORD_RESET',
        'EMPLOYEE_DEACTIVATED',
      ]),
    );
  }, 20000);
});
