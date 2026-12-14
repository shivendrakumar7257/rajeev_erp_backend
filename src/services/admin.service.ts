import { AdminAccessMode, Prisma, PrismaClient, User, UserRole } from '@prisma/client';
import { getEnv } from '../config/env';
import { AuthContext } from '../middleware/auth.middleware';
import { generateTemporaryPassword, hashPassword } from '../utils/crypto';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../utils/errors';
import { CreateAdminWithAccessInput, UpdateAdminInput } from '../utils/validation';
import { applyAdminAccessPolicyTx } from './access-assignment.service';
import { recordAuditLog, RequestContext } from './audit.service';
import { EmailSender } from './email.service';
import { buildAdminWelcomeEmail, buildPasswordResetEmail } from './email-templates';

export interface AdminSummary {
  id: string;
  companyId: string;
  role: UserRole;
  adminAccessMode: AdminAccessMode;
  name: string;
  email: string;
  phoneNumber: string;
  address: string | null;
  isActive: boolean;
  mustChangePassword: boolean;
  mfaEnabled: boolean;
  lastLoginAt: Date | null;
  createdById: string | null;
  updatedById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListAdminsParams {
  page: number;
  limit: number;
  search?: string;
  isActive?: boolean;
}

export function toAdminSummary(user: User): AdminSummary {
  return {
    id: user.id,
    companyId: user.companyId,
    role: user.role,
    adminAccessMode: user.adminAccessMode ?? AdminAccessMode.FULL,
    name: user.name,
    email: user.email,
    phoneNumber: user.mobileNumber,
    address: user.address,
    isActive: user.isActive,
    mustChangePassword: user.mustChangePassword,
    mfaEnabled: user.mfaEnabled,
    lastLoginAt: user.lastLoginAt,
    createdById: user.createdById,
    updatedById: user.updatedById,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function assertSuperAdmin(actor: AuthContext): void {
  if (actor.role !== UserRole.SUPER_ADMIN) {
    throw new ForbiddenError('Only Super Admin can manage Admin accounts', 'INSUFFICIENT_ROLE');
  }
}

export async function createAdmin(
  prisma: PrismaClient,
  emailSender: EmailSender,
  actor: AuthContext,
  input: CreateAdminWithAccessInput,
  context?: RequestContext,
): Promise<{
  admin: AdminSummary;
  notifications: { emailSent: boolean };
}> {
  assertSuperAdmin(actor);

  const company = await prisma.company.findUnique({
    where: { id: actor.companyId },
    select: { id: true, name: true },
  });
  if (!company) {
    throw new NotFoundError('Company not found', 'COMPANY_NOT_FOUND');
  }

  const hasScopedGrants =
    (input.departmentRoles && input.departmentRoles.length > 0) ||
    (input.permissions && input.permissions.length > 0);
  const resolvedAccessMode: AdminAccessMode =
    input.accessMode === 'SCOPED' || (!input.accessMode && hasScopedGrants)
      ? AdminAccessMode.SCOPED
      : AdminAccessMode.FULL;

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);

  let createdAdmin: User;
  try {
    createdAdmin = await prisma.$transaction(async (tx) => {
      const admin = await tx.user.create({
        data: {
          companyId: actor.companyId,
          role: UserRole.ADMIN,
          adminAccessMode: resolvedAccessMode,
          name: input.name,
          email: input.email,
          mobileNumber: input.mobileNumber,
          address: input.address,
          passwordHash,
          mustChangePassword: true,
          mfaEnabled: false,
          isActive: true,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'ADMIN_CREATED',
        entityType: 'USER',
        entityId: admin.id,
        metadata: {
          name: admin.name,
          email: admin.email,
          mobileNumber: admin.mobileNumber,
          address: admin.address,
          role: admin.role,
          adminAccessMode: resolvedAccessMode,
          companyId: admin.companyId,
        },
        context,
      });

      if (resolvedAccessMode === AdminAccessMode.SCOPED) {
        await applyAdminAccessPolicyTx(
          tx,
          actor,
          admin.id,
          {
            accessMode: 'SCOPED',
            departmentRoles: input.departmentRoles,
            permissions: input.permissions,
          },
          context,
        );
      }

      return admin;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError(
        'An account with this email or phone number already exists',
        'DUPLICATE_USER',
      );
    }
    throw error;
  }

  const env = getEnv();
  let emailSent = false;
  try {
    await emailSender.sendEmail(
      buildAdminWelcomeEmail({
        appName: env.APP_NAME,
        companyName: company.name,
        adminName: createdAdmin.name,
        email: createdAdmin.email,
        temporaryPassword,
        loginUrl: env.APP_LOGIN_URL,
      }),
    );
    emailSent = true;
  } catch (err) {
    await recordAuditLog(prisma, {
      actorId: actor.userId,
      action: 'ADMIN_CREDENTIAL_EMAIL_FAILED',
      entityType: 'USER',
      entityId: createdAdmin.id,
      metadata: {
        email: createdAdmin.email,
        error: err instanceof Error ? err.message : 'Unknown email error',
      },
      context,
    });
  }

  return {
    admin: toAdminSummary(createdAdmin),
    notifications: { emailSent },
  };
}

export async function listAdmins(
  prisma: PrismaClient,
  actor: AuthContext,
  params: ListAdminsParams,
): Promise<{
  items: AdminSummary[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  assertSuperAdmin(actor);

  const where: Prisma.UserWhereInput = {
    companyId: actor.companyId,
    role: UserRole.ADMIN,
    ...(params.isActive !== undefined ? { isActive: params.isActive } : {}),
    ...(params.search
      ? {
          OR: [
            { name: { contains: params.search, mode: 'insensitive' } },
            { email: { contains: params.search, mode: 'insensitive' } },
            { mobileNumber: { contains: params.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const skip = (params.page - 1) * params.limit;
  const [total, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: params.limit,
    }),
  ]);

  return {
    items: users.map(toAdminSummary),
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.limit)),
    },
  };
}

export async function getAdminById(
  prisma: PrismaClient,
  actor: AuthContext,
  adminId: string,
): Promise<AdminSummary> {
  assertSuperAdmin(actor);

  const admin = await prisma.user.findFirst({
    where: {
      id: adminId,
      companyId: actor.companyId,
      role: UserRole.ADMIN,
    },
  });

  if (!admin) {
    throw new NotFoundError('Admin account not found', 'ADMIN_NOT_FOUND');
  }

  return toAdminSummary(admin);
}

export async function updateAdmin(
  prisma: PrismaClient,
  actor: AuthContext,
  adminId: string,
  input: UpdateAdminInput,
  context?: RequestContext,
): Promise<AdminSummary> {
  assertSuperAdmin(actor);

  const existing = await prisma.user.findFirst({
    where: {
      id: adminId,
      companyId: actor.companyId,
      role: UserRole.ADMIN,
    },
  });

  if (!existing) {
    throw new NotFoundError('Admin account not found', 'ADMIN_NOT_FOUND');
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const admin = await tx.user.update({
        where: { id: existing.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.email !== undefined ? { email: input.email } : {}),
          ...(input.mobileNumber !== undefined ? { mobileNumber: input.mobileNumber } : {}),
          ...(input.address !== undefined ? { address: input.address } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          updatedById: actor.userId,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'ADMIN_UPDATED',
        entityType: 'USER',
        entityId: admin.id,
        metadata: {
          changes: Object.keys(input),
          previous: {
            name: existing.name,
            email: existing.email,
            mobileNumber: existing.mobileNumber,
            address: existing.address,
            isActive: existing.isActive,
          },
          current: {
            name: admin.name,
            email: admin.email,
            mobileNumber: admin.mobileNumber,
            address: admin.address,
            isActive: admin.isActive,
          },
        },
        context,
      });

      return admin;
    });

    return toAdminSummary(updated);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError(
        'An account with this email or phone number already exists',
        'DUPLICATE_USER',
      );
    }
    throw error;
  }
}

export async function setAdminActiveStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  adminId: string,
  isActive: boolean,
  context?: RequestContext,
): Promise<AdminSummary> {
  assertSuperAdmin(actor);

  const existing = await prisma.user.findFirst({
    where: {
      id: adminId,
      companyId: actor.companyId,
      role: UserRole.ADMIN,
    },
  });

  if (!existing) {
    throw new NotFoundError('Admin account not found', 'ADMIN_NOT_FOUND');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const admin = await tx.user.update({
      where: { id: existing.id },
      data: {
        isActive,
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: isActive ? 'ADMIN_ACTIVATED' : 'ADMIN_DEACTIVATED',
      entityType: 'USER',
      entityId: admin.id,
      metadata: {
        email: admin.email,
        previousIsActive: existing.isActive,
        isActive: admin.isActive,
      },
      context,
    });

    return admin;
  });

  return toAdminSummary(updated);
}

export async function resetAdminPassword(
  prisma: PrismaClient,
  emailSender: EmailSender,
  actor: AuthContext,
  adminId: string,
  context?: RequestContext,
): Promise<{
  admin: AdminSummary;
  notifications: { emailSent: boolean };
}> {
  assertSuperAdmin(actor);

  const existing = await prisma.user.findFirst({
    where: {
      id: adminId,
      companyId: actor.companyId,
      role: UserRole.ADMIN,
    },
  });

  if (!existing) {
    throw new NotFoundError('Admin account not found', 'ADMIN_NOT_FOUND');
  }

  if (!existing.isActive) {
    throw new ValidationError(
      'Cannot reset password for a deactivated Admin account',
      'ACCOUNT_INACTIVE',
    );
  }

  const company = await prisma.company.findUnique({
    where: { id: actor.companyId },
    select: { name: true },
  });
  if (!company) {
    throw new NotFoundError('Company not found', 'COMPANY_NOT_FOUND');
  }

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);

  const updated = await prisma.$transaction(async (tx) => {
    const admin = await tx.user.update({
      where: { id: existing.id },
      data: {
        passwordHash,
        mustChangePassword: true,
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'ADMIN_PASSWORD_RESET',
      entityType: 'USER',
      entityId: admin.id,
      metadata: { email: admin.email },
      context,
    });

    return admin;
  });

  const env = getEnv();
  let emailSent = false;
  try {
    await emailSender.sendEmail(
      buildPasswordResetEmail({
        appName: env.APP_NAME,
        companyName: company.name,
        recipientName: updated.name,
        roleLabel: 'Admin',
        email: updated.email,
        temporaryPassword,
        loginUrl: env.APP_LOGIN_URL,
      }),
    );
    emailSent = true;
  } catch (err) {
    await recordAuditLog(prisma, {
      actorId: actor.userId,
      action: 'ADMIN_CREDENTIAL_EMAIL_FAILED',
      entityType: 'USER',
      entityId: updated.id,
      metadata: {
        email: updated.email,
        error: err instanceof Error ? err.message : 'Unknown email error',
      },
      context,
    });
  }

  return {
    admin: toAdminSummary(updated),
    notifications: { emailSent },
  };
}
