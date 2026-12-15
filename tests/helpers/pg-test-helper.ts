import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { Express } from 'express';
import { EmailMessage, EmailSender } from '../../src/services/email.service';
import { OtpSender } from '../../src/services/otp.service';
import { SmsSender } from '../../src/services/sms.service';
import { performOneTimeSetup } from '../../src/services/setup.service';

dotenv.config();

const TEST_SCHEMA = 'erp_test_runner';

export function buildTestDatabaseUrl(): string {
  const base = process.env.DATABASE_URL;
  if (!base) {
    throw new Error('DATABASE_URL must be configured to run PostgreSQL integration tests');
  }
  const url = new URL(base);
  url.searchParams.set('schema', TEST_SCHEMA);
  return url.toString();
}

export async function createMigratedTestPrisma(): Promise<PrismaClient> {
  const testUrl = buildTestDatabaseUrl();
  const prisma = new PrismaClient({
    datasources: {
      db: { url: testUrl },
    },
  });

  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  await prisma.$executeRawUnsafe(`SET search_path TO "${TEST_SCHEMA}"`);

  const migrationsDir = path.resolve(process.cwd(), 'prisma', 'migrations');
  const entries = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  for (const dir of entries) {
    const sqlPath = path.join(migrationsDir, dir, 'migration.sql');
    if (fs.existsSync(sqlPath)) {
      const sql = fs.readFileSync(sqlPath, 'utf8');
      // Execute statements safely in PostgreSQL
      const statements = splitSqlStatements(sql);
      for (const stmt of statements) {
        if (stmt.trim()) {
          await prisma.$executeRawUnsafe(stmt);
        }
      }
    }
  }

  return prisma;
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let inDollarQuote = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      current += ch;
      if (ch === '\n') {
        inLineComment = false;
      }
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote && !inDollarQuote && ch === '-' && next === '-') {
      inLineComment = true;
      current += ch;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote && ch === '$' && next === '$') {
      inDollarQuote = !inDollarQuote;
      current += '$$';
      i++;
      continue;
    }

    if (!inDoubleQuote && !inDollarQuote && ch === "'") {
      if (inSingleQuote && next === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      current += ch;
      continue;
    }

    if (!inSingleQuote && !inDollarQuote && ch === '"') {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote && !inDollarQuote && ch === ';') {
      if (current.trim()) {
        statements.push(current.trim());
      }
      current = '';
      continue;
    }

    current += ch;
  }

  if (current.trim()) {
    statements.push(current.trim());
  }

  return statements;
}

export class RecordingEmailSender implements EmailSender {
  public sent: EmailMessage[] = [];
  public shouldFail = false;

  async sendEmail(message: EmailMessage): Promise<void> {
    if (this.shouldFail) {
      throw new Error('Simulated SMTP delivery failure');
    }
    this.sent.push(message);
  }
}

export class RecordingSmsSender implements SmsSender {
  public sent: Array<{ mobileNumber: string; message: string }> = [];
  public shouldFail = false;

  async sendSms(mobileNumber: string, message: string): Promise<void> {
    if (this.shouldFail) {
      throw new Error('Simulated SMS gateway failure');
    }
    this.sent.push({ mobileNumber, message });
  }
}

export class RecordingOtpSender implements OtpSender {
  public sent: Array<{ mobileNumber: string; otp: string; expiresInMinutes: number }> = [];

  async sendOtp(mobileNumber: string, otp: string, expiresInMinutes: number): Promise<void> {
    this.sent.push({ mobileNumber, otp, expiresInMinutes });
  }
}

export function extractTempPasswordFromEmail(text: string): string {
  const match = text.match(/(?:Temporary Password|New Temporary Password):\s*(.+)/);
  if (!match) {
    throw new Error(`Temporary password not found in email text:\n${text}`);
  }
  return match[1].trim();
}

export async function onboardAndGetAccessToken(
  app: Express,
  email: string,
  initialPassword: string,
  newPassword = 'StrongPass!2026',
): Promise<string> {
  const loginRes = await request(app)
    .post('/api/auth/login/email')
    .send({ email, password: initialPassword });

  if (loginRes.status !== 200) {
    throw new Error(`Login failed for ${email}: ${loginRes.status} ${JSON.stringify(loginRes.body)}`);
  }

  let token = loginRes.body.challengeToken as string;
  if (loginRes.body.requiresPasswordChange || loginRes.body.nextStep === 'CHANGE_PASSWORD') {
    const chgRes = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: initialPassword, newPassword });
    if (chgRes.status !== 200) {
      throw new Error(`Change password failed: ${JSON.stringify(chgRes.body)}`);
    }
    if (chgRes.body.challengeToken) {
      token = chgRes.body.challengeToken;
    }
  }

  const mfaSetupRes = await request(app)
    .post('/api/auth/mfa/setup')
    .set('Authorization', `Bearer ${token}`);
  if (mfaSetupRes.status !== 200) {
    throw new Error(`MFA setup failed: ${JSON.stringify(mfaSetupRes.body)}`);
  }

  const totp = OTPAuth.URI.parse(mfaSetupRes.body.otpauthUrl);
  const code = totp.generate();

  const confirmRes = await request(app)
    .post('/api/auth/mfa/confirm')
    .set('Authorization', `Bearer ${token}`)
    .send({ code });
  if (confirmRes.status !== 200) {
    throw new Error(`MFA confirm failed: ${JSON.stringify(confirmRes.body)}`);
  }

  return confirmRes.body.accessToken as string;
}

export async function seedCompanyAndSuperAdmin(app: Express, prisma: PrismaClient) {
  const setup = await performOneTimeSetup(prisma, {
    superAdmin: {
      name: 'Dr. Rajeev SuperAdmin',
      email: 'superadmin@rajeevclinic.in',
      mobileNumber: '+919999000001',
      password: 'SuperAdmin!2026',
    },
    company: {
      name: "Dr. Rajeev's The Family Clinic & ABHI Homoeo Healthcare",
      address: 'Sector 18, Noida, Uttar Pradesh',
      gstNumber: '09AABCU9603R1ZM',
      contactNumber: '+919999000000',
      email: 'info@rajeevclinic.in',
    },
  });

  const superAdminToken = await onboardAndGetAccessToken(
    app,
    'superadmin@rajeevclinic.in',
    'SuperAdmin!2026',
    'SuperAdminNew!2026',
  );

  return {
    companyId: setup.company.id,
    superAdminId: setup.superAdmin.id,
    superAdminToken,
  };
}
