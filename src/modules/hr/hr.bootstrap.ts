import { Prisma, PrismaClient } from '@prisma/client';
import { DbClient } from '../../services/audit.service';
import { ensureSystemModulesBootstrap } from '../../services/module-registry.service';
import { hasPrismaModel } from '../../services/permission.service';
import {
  DEFAULT_DOCUMENT_CATEGORIES,
  DEFAULT_HR_MODULES,
  DEFAULT_HR_SETTINGS,
  DEFAULT_LEAVE_TYPES,
} from './hr.constants';

const bootstrappedCompanies = new Set<string>();

/**
 * Ensures HR RBAC modules (`HR_DASHBOARD`, `EMPLOYEES`, `HR_ATTENDANCE`, `HR_LEAVE`),
 * default HR settings, and default leave types exist for a company.
 * Safe to invoke repeatedly and concurrently.
 */
export async function ensureHrBootstrap(db: PrismaClient | DbClient, companyId: string) {
  if (bootstrappedCompanies.has(companyId)) {
    const existingSettings = await db.hrSettings.findUnique({
      where: { companyId },
    });
    if (existingSettings) {
      return existingSettings;
    }
    bootstrappedCompanies.delete(companyId);
  }

  for (const modDef of DEFAULT_HR_MODULES) {
    const existing = await db.module.findFirst({
      where: {
        companyId,
        code: { equals: modDef.code, mode: 'insensitive' },
      },
      select: { id: true },
    });

    if (!existing) {
      try {
        await db.module.create({
          data: {
            companyId,
            code: modDef.code,
            name: modDef.name,
            description: modDef.description,
            isActive: true,
          },
        });
      } catch (err) {
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
          throw err;
        }
      }
    }
  }

  let settings = await db.hrSettings.findUnique({
    where: { companyId },
  });

  if (!settings) {
    try {
      settings = await db.hrSettings.create({
        data: {
          companyId,
          workStartTime: DEFAULT_HR_SETTINGS.workStartTime,
          workEndTime: DEFAULT_HR_SETTINGS.workEndTime,
          lateGraceMinutes: DEFAULT_HR_SETTINGS.lateGraceMinutes,
          standardWorkMinutes: DEFAULT_HR_SETTINGS.standardWorkMinutes,
          halfDayMinutes: DEFAULT_HR_SETTINGS.halfDayMinutes,
          timezoneOffsetMinutes: DEFAULT_HR_SETTINGS.timezoneOffsetMinutes,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        settings = await db.hrSettings.findUnique({ where: { companyId } });
      } else {
        throw err;
      }
    }
  }

  const leaveTypeCount = await db.leaveType.count({ where: { companyId } });
  if (leaveTypeCount === 0) {
    for (const lt of DEFAULT_LEAVE_TYPES) {
      const existingLt = await db.leaveType.findFirst({
        where: { companyId, code: { equals: lt.code, mode: 'insensitive' } },
        select: { id: true },
      });
      if (!existingLt) {
        try {
          await db.leaveType.create({
            data: {
              companyId,
              name: lt.name,
              code: lt.code,
              description: lt.description,
              annualAllowance: lt.annualAllowance,
              isPaid: lt.isPaid,
              requiresBalance: lt.requiresBalance,
              isActive: true,
            },
          });
        } catch (err) {
          if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
            throw err;
          }
        }
      }
    }
  }

  if (db.documentCategory) {
    const categoryCount = await db.documentCategory.count({ where: { companyId } });
    if (categoryCount === 0) {
      for (const cat of DEFAULT_DOCUMENT_CATEGORIES) {
        const existingCat = await db.documentCategory.findFirst({
          where: { companyId, code: { equals: cat.code, mode: 'insensitive' } },
          select: { id: true },
        });
        if (!existingCat) {
          try {
            await db.documentCategory.create({
              data: {
                companyId,
                name: cat.name,
                code: cat.code,
                description: cat.description,
                isSystem: true,
                isActive: true,
              },
            });
          } catch (err) {
            if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
              throw err;
            }
          }
        }
      }
    }
  }

  if (hasPrismaModel(db, 'moduleFeature')) {
    await ensureSystemModulesBootstrap(db, companyId);
  }

  bootstrappedCompanies.add(companyId);
  return settings!;
}

export function resetHrBootstrapCacheForTests(): void {
  bootstrappedCompanies.clear();
}
