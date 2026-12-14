import { Prisma, PrismaClient, UserRole } from '@prisma/client';
import { hashPassword } from '../utils/crypto';
import { SetupAlreadyCompletedError, ValidationError } from '../utils/errors';
import { SetupInput, setupInputSchema } from '../utils/validation';
import { recordAuditLog } from './audit.service';

export interface SetupResult {
  company: {
    id: string;
    name: string;
    gstNumber: string;
    email: string;
    contactNumber: string;
  };
  superAdmin: {
    id: string;
    name: string;
    email: string;
    mobileNumber: string;
    role: UserRole;
    mustChangePassword: boolean;
    mfaEnabled: boolean;
  };
}

export async function hasSuperAdmin(prisma: PrismaClient): Promise<boolean> {
  const existing = await prisma.user.findFirst({
    where: { role: UserRole.SUPER_ADMIN },
    select: { id: true },
  });
  return Boolean(existing);
}

export async function performOneTimeSetup(
  prisma: PrismaClient,
  rawInput: SetupInput,
): Promise<SetupResult> {
  const parsed = setupInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new ValidationError(`Invalid setup input: ${details}`);
  }

  const input = parsed.data;
  const passwordHash = await hashPassword(input.superAdmin.password);

  try {
    return await prisma.$transaction(
      async (tx) => {
        const existingSuperAdmin = await tx.user.findFirst({
          where: { role: UserRole.SUPER_ADMIN },
          select: { id: true },
        });

        if (existingSuperAdmin) {
          throw new SetupAlreadyCompletedError();
        }

        const company = await tx.company.create({
          data: {
            name: input.company.name,
            address: input.company.address,
            gstNumber: input.company.gstNumber,
            contactNumber: input.company.contactNumber,
            email: input.company.email,
          },
        });

        const superAdmin = await tx.user.create({
          data: {
            companyId: company.id,
            role: UserRole.SUPER_ADMIN,
            name: input.superAdmin.name,
            email: input.superAdmin.email,
            mobileNumber: input.superAdmin.mobileNumber,
            passwordHash,
            mustChangePassword: true,
            mfaEnabled: false,
            isActive: true,
          },
        });

        await recordAuditLog(tx, {
          actorId: superAdmin.id,
          action: 'COMPANY_CREATED',
          entityType: 'COMPANY',
          entityId: company.id,
          metadata: {
            name: company.name,
            gstNumber: company.gstNumber,
            email: company.email,
            contactNumber: company.contactNumber,
            source: 'CLI_INITIAL_SETUP',
          },
        });

        await recordAuditLog(tx, {
          actorId: superAdmin.id,
          action: 'SUPER_ADMIN_CREATED',
          entityType: 'USER',
          entityId: superAdmin.id,
          metadata: {
            name: superAdmin.name,
            email: superAdmin.email,
            mobileNumber: superAdmin.mobileNumber,
            role: superAdmin.role,
            companyId: company.id,
            mustChangePassword: true,
            mfaEnabled: false,
            source: 'CLI_INITIAL_SETUP',
          },
        });

        return {
          company: {
            id: company.id,
            name: company.name,
            gstNumber: company.gstNumber,
            email: company.email,
            contactNumber: company.contactNumber,
          },
          superAdmin: {
            id: superAdmin.id,
            name: superAdmin.name,
            email: superAdmin.email,
            mobileNumber: superAdmin.mobileNumber,
            role: superAdmin.role,
            mustChangePassword: superAdmin.mustChangePassword,
            mfaEnabled: superAdmin.mfaEnabled,
          },
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  } catch (error) {
    if (error instanceof SetupAlreadyCompletedError) {
      throw error;
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      // Unique constraint hit (including users_single_super_admin_idx)
      if (await hasSuperAdmin(prisma)) {
        throw new SetupAlreadyCompletedError();
      }
      throw new ValidationError('Duplicate company GST, email, or mobile number detected');
    }
    throw error;
  }
}
