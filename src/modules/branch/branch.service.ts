import {
  AttendanceStatus,
  BranchAssignmentStatus,
  BranchScheduleType,
  LeaveRequestStatus,
  Prisma,
  PrismaClient,
  StorageDriver,
  UserRole,
} from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { DbClient, recordAuditLog, RequestContext } from '../../services/audit.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import {
  assertActorCanGrantPermissions,
  assertActorHasBranchModulePermission,
  assertActorHasModulePermissionInAnyDepartment,
  assertCanManageTargetUserAccess,
  DepartmentModuleGrant,
  expandRoleGrantsForDepartment,
  getAuthorizedBranchIdsForModuleAction,
  getUserBranchEffectiveAccess,
  getUserEffectiveAccess,
  hasFullCompanyAuthority,
  hasPrismaModel,
  normalizeModuleCode,
  resolveModule,
  resolveModuleFeature,
} from '../../services/permission.service';
import { storageService } from '../../services/storage.service';
import { submitApprovalRequest } from '../workflow/approval.service';
import { findMatchingActiveWorkflow } from '../workflow/workflow.service';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../utils/errors';
import { uploadBranchLogoToStorage } from '../../utils/upload';
import { HR_MODULE_CODES } from '../hr/hr.constants';
import {
  formatCalendarDate,
  getCompanyCalendarDate,
  parseCalendarDate,
  parseTimeToMinutes,
} from '../hr/hr.utils';
import { DEFAULT_BRANCH_TIMEZONE } from './branch.constants';
import {
  BranchDashboardQuery,
  CreateBranchInput,
  CreateHolidayInput,
  ListBranchesQuery,
  OperatingHourEntryInput,
  SetEmployeeBranchPermissionsInput,
  TransferEmployeeBranchInput,
  UpdateBranchInput,
  UpdateHolidayInput,
} from './branch.validation';

export function formatBranchCode(seq: number): string {
  return `BR-${String(seq).padStart(4, '0')}`;
}

export async function allocateNextBranchCode(
  tx: Prisma.TransactionClient,
  companyId: string,
): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ last_value: number | bigint }>>`
    INSERT INTO "branch_sequences" ("company_id", "last_value", "updated_at")
    VALUES (${companyId}::uuid, 1, NOW())
    ON CONFLICT ("company_id")
    DO UPDATE SET
      "last_value" = "branch_sequences"."last_value" + 1,
      "updated_at" = NOW()
    RETURNING "last_value"
  `;

  if (!rows.length || rows[0].last_value === undefined || rows[0].last_value === null) {
    throw new Error('Failed to allocate sequential branch code');
  }

  return formatBranchCode(Number(rows[0].last_value));
}

const branchInclude = {
  branchManager: {
    include: {
      user: { select: { id: true, name: true, email: true, mobileNumber: true, isActive: true } },
    },
  },
  _count: {
    select: {
      employeeAssignments: { where: { status: BranchAssignmentStatus.ACTIVE } },
      branchDepartments: { where: { isActive: true } },
      documents: { where: { isActive: true } },
    },
  },
} satisfies Prisma.BranchInclude;

type BranchWithRelations = Prisma.BranchGetPayload<{
  include: typeof branchInclude;
}>;

export function toBranchSummary(branch: BranchWithRelations) {
  return {
    id: branch.id,
    companyId: branch.companyId,
    branchCode: branch.branchCode,
    name: branch.name,
    branchType: branch.branchType,
    logoKey: branch.logoKey,
    logoUrl: branch.logoKey ? `/api/branches/${branch.id}/logo` : null,
    addressLine1: branch.addressLine1,
    addressLine2: branch.addressLine2,
    city: branch.city,
    state: branch.state,
    pinCode: branch.pinCode,
    country: branch.country,
    contactNumber: branch.contactNumber,
    alternateContactNumber: branch.alternateContactNumber,
    email: branch.email,
    centralHelplineNumber: branch.centralHelplineNumber,
    gstNumber: branch.gstNumber,
    clinicRegistrationNumber: branch.clinicRegistrationNumber,
    clinicLicenceNumber: branch.clinicLicenceNumber,
    openingDate: branch.openingDate ? formatCalendarDate(branch.openingDate) : null,
    branchManager: branch.branchManager
      ? {
          id: branch.branchManager.id,
          employeeCode: branch.branchManager.employeeCode,
          name: branch.branchManager.user.name,
          email: branch.branchManager.user.email,
          mobileNumber: branch.branchManager.user.mobileNumber,
          designation: branch.branchManager.designation,
          isActive: branch.branchManager.user.isActive,
        }
      : null,
    latitude: branch.latitude !== null ? Number(branch.latitude) : null,
    longitude: branch.longitude !== null ? Number(branch.longitude) : null,
    timezone: branch.timezone,
    isActive: branch.isActive,
    activeEmployeeCount: branch._count.employeeAssignments,
    activeDepartmentCount: branch._count.branchDepartments,
    documentCount: branch._count.documents,
    createdById: branch.createdById,
    updatedById: branch.updatedById,
    createdAt: branch.createdAt,
    updatedAt: branch.updatedAt,
  };
}

async function authorizeBranchAction(
  prisma: PrismaClient,
  actor: AuthContext,
  action: 'READ' | 'WRITE' | 'EDIT' | 'DELETE',
  branchId?: string,
  featureCode?: string,
) {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }
  if (branchId) {
    try {
      await assertActorHasBranchModulePermission(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
        action,
        [branchId],
        featureCode,
      );
      return;
    } catch {
      // Fallback to company-wide department permission if assigned
    }
  }
  await assertActorHasModulePermissionInAnyDepartment(
    prisma,
    actor,
    SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
    action,
  );
}

// ============================================================================
// 4.1 Branch Management CRUD, Status, Overview
// ============================================================================

export async function createBranch(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateBranchInput,
  logoFile?: Express.Multer.File,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
      'WRITE',
    );
  }

  const nameConflict = await prisma.branch.findFirst({
    where: {
      companyId: actor.companyId,
      name: { equals: input.name, mode: 'insensitive' },
    },
    select: { id: true },
  });
  if (nameConflict) {
    throw new ConflictError(`Branch "${input.name}" already exists`, 'DUPLICATE_BRANCH');
  }

  const uploadedLogo = await uploadBranchLogoToStorage(actor.companyId, logoFile);

  try {
    const created = await prisma.$transaction(async (tx) => {
      const branchCode = await allocateNextBranchCode(tx, actor.companyId);

      const branch = await tx.branch.create({
        data: {
          companyId: actor.companyId,
          branchCode,
          name: input.name,
          branchType: input.branchType,
          logoKey: uploadedLogo?.key ?? null,
          logoDriver: uploadedLogo?.driver ?? null,
          addressLine1: input.addressLine1,
          addressLine2: input.addressLine2 ?? null,
          city: input.city,
          state: input.state,
          pinCode: input.pinCode,
          country: input.country,
          contactNumber: input.contactNumber,
          alternateContactNumber: input.alternateContactNumber ?? null,
          email: input.email,
          centralHelplineNumber: input.centralHelplineNumber ?? null,
          gstNumber: input.gstNumber ?? null,
          clinicRegistrationNumber: input.clinicRegistrationNumber ?? null,
          clinicLicenceNumber: input.clinicLicenceNumber ?? null,
          openingDate: input.openingDate ? parseCalendarDate(input.openingDate) : null,
          latitude: input.latitude ?? null,
          longitude: input.longitude ?? null,
          timezone: input.timezone ?? DEFAULT_BRANCH_TIMEZONE,
          isActive: true,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
        include: branchInclude,
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'BRANCH_CREATED',
        entityType: 'BRANCH',
        entityId: branch.id,
        metadata: {
          branchCode: branch.branchCode,
          name: branch.name,
          branchType: branch.branchType,
          city: branch.city,
          state: branch.state,
        },
        context,
      });

      return branch;
    });

    return toBranchSummary(created);
  } catch (err) {
    if (uploadedLogo) {
      try {
        await storageService.deleteFile(uploadedLogo.key, uploadedLogo.driver);
      } catch {
        // Ignore cleanup failure
      }
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new ConflictError('Branch with this name or code already exists', 'DUPLICATE_BRANCH');
    }
    throw err;
  }
}

export async function listBranches(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListBranchesQuery,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  let authorizedBranchIds: string[] | null = null;
  if (!hasFullCompanyAuthority(actor)) {
    const branchPermIds = await getAuthorizedBranchIdsForModuleAction(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
      'READ',
    );
    if (branchPermIds && branchPermIds.length > 0) {
      authorizedBranchIds = branchPermIds;
    } else {
      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
        'READ',
      );
    }
  }

  const where: Prisma.BranchWhereInput = {
    companyId: actor.companyId,
    ...(authorizedBranchIds !== null ? { id: { in: authorizedBranchIds } } : {}),
    ...(query.city ? { city: { equals: query.city, mode: 'insensitive' } } : {}),
    ...(query.state ? { state: { equals: query.state, mode: 'insensitive' } } : {}),
    ...(query.branchType
      ? { branchType: { equals: query.branchType, mode: 'insensitive' } }
      : {}),
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(query.search
      ? {
          OR: [
            { branchCode: { contains: query.search, mode: 'insensitive' } },
            { name: { contains: query.search, mode: 'insensitive' } },
            { city: { contains: query.search, mode: 'insensitive' } },
            { state: { contains: query.search, mode: 'insensitive' } },
            { branchType: { contains: query.search, mode: 'insensitive' } },
            { email: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const orderBy: Prisma.BranchOrderByWithRelationInput = {
    [query.sortBy]: query.sortOrder,
  };

  const skip = (query.page - 1) * query.limit;
  const [total, branches] = await Promise.all([
    prisma.branch.count({ where }),
    prisma.branch.findMany({
      where,
      include: branchInclude,
      orderBy,
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: branches.map(toBranchSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getBranchById(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
    include: branchInclude,
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'READ', branch.id, 'BRANCH_CRUD');
  return toBranchSummary(branch);
}

export async function getBranchLogoAccess(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  delivery: 'stream' | 'url' = 'stream',
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
    select: { id: true, branchCode: true, logoKey: true, logoDriver: true },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }
  await authorizeBranchAction(prisma, actor, 'READ', branch.id, 'BRANCH_CRUD');

  if (!branch.logoKey) {
    throw new NotFoundError('Branch logo not found', 'LOGO_NOT_FOUND');
  }

  if (delivery === 'url') {
    const signed = await storageService.getSignedUrl(
      branch.logoKey,
      {
        disposition: 'inline',
        localFallbackUrl: `/api/branches/${branch.id}/logo`,
      },
      branch.logoDriver ?? undefined,
    );
    return {
      mode: 'url' as const,
      url: signed.url,
      expiresInSeconds: signed.expiresInSeconds,
      driver: signed.driver,
    };
  }

  const stored = await storageService.getFile(branch.logoKey, branch.logoDriver ?? undefined);
  const ext = branch.logoKey.split('.').pop()?.toLowerCase();
  const contentType =
    stored.contentType ??
    (ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg');

  return {
    mode: 'stream' as const,
    buffer: stored.buffer,
    contentType,
    filename: `${branch.branchCode}-logo.${ext || 'png'}`,
  };
}

export async function updateBranch(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  input: UpdateBranchInput,
  logoFile?: Express.Multer.File,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const existing = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_CRUD');

  if (input.name) {
    const conflict = await prisma.branch.findFirst({
      where: {
        companyId: actor.companyId,
        id: { not: existing.id },
        name: { equals: input.name, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (conflict) {
      throw new ConflictError(`Branch "${input.name}" already exists`, 'DUPLICATE_BRANCH');
    }
  }

  const uploadedLogo = logoFile
    ? await storageService.replaceFile(
        existing.logoKey,
        {
          folder: `branches/${actor.companyId}/logos`,
          buffer: logoFile.buffer,
          mimeType: logoFile.mimetype,
          extension: `.${logoFile.originalname.split('.').pop()?.toLowerCase() || 'png'}`,
          originalName: logoFile.originalname,
        },
        existing.logoDriver ?? undefined,
      )
    : undefined;

  const updated = await prisma.$transaction(async (tx) => {
    const branch = await tx.branch.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.branchType !== undefined ? { branchType: input.branchType } : {}),
        ...(uploadedLogo ? { logoKey: uploadedLogo.key, logoDriver: uploadedLogo.driver } : {}),
        ...(input.addressLine1 !== undefined ? { addressLine1: input.addressLine1 } : {}),
        ...(input.addressLine2 !== undefined ? { addressLine2: input.addressLine2 } : {}),
        ...(input.city !== undefined ? { city: input.city } : {}),
        ...(input.state !== undefined ? { state: input.state } : {}),
        ...(input.pinCode !== undefined ? { pinCode: input.pinCode } : {}),
        ...(input.country !== undefined ? { country: input.country } : {}),
        ...(input.contactNumber !== undefined ? { contactNumber: input.contactNumber } : {}),
        ...(input.alternateContactNumber !== undefined
          ? { alternateContactNumber: input.alternateContactNumber }
          : {}),
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.centralHelplineNumber !== undefined
          ? { centralHelplineNumber: input.centralHelplineNumber }
          : {}),
        ...(input.gstNumber !== undefined ? { gstNumber: input.gstNumber } : {}),
        ...(input.clinicRegistrationNumber !== undefined
          ? { clinicRegistrationNumber: input.clinicRegistrationNumber }
          : {}),
        ...(input.clinicLicenceNumber !== undefined
          ? { clinicLicenceNumber: input.clinicLicenceNumber }
          : {}),
        ...(input.openingDate !== undefined
          ? { openingDate: input.openingDate ? parseCalendarDate(input.openingDate) : null }
          : {}),
        ...(input.latitude !== undefined ? { latitude: input.latitude } : {}),
        ...(input.longitude !== undefined ? { longitude: input.longitude } : {}),
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        updatedById: actor.userId,
      },
      include: branchInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_UPDATED',
      entityType: 'BRANCH',
      entityId: branch.id,
      metadata: {
        branchCode: branch.branchCode,
        changes: Object.keys(input),
        previous: {
          name: existing.name,
          branchType: existing.branchType,
          city: existing.city,
          state: existing.state,
        },
        current: {
          name: branch.name,
          branchType: branch.branchType,
          city: branch.city,
          state: branch.state,
        },
      },
      context,
    });

    return branch;
  });

  return toBranchSummary(updated);
}

export async function setBranchStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  isActive: boolean,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const existing = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_CRUD');

  const updated = await prisma.$transaction(async (tx) => {
    const branch = await tx.branch.update({
      where: { id: existing.id },
      data: { isActive, updatedById: actor.userId },
      include: branchInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: isActive ? 'BRANCH_ACTIVATED' : 'BRANCH_DEACTIVATED',
      entityType: 'BRANCH',
      entityId: branch.id,
      metadata: {
        branchCode: branch.branchCode,
        name: branch.name,
        previousIsActive: existing.isActive,
        isActive: branch.isActive,
      },
      context,
    });

    return branch;
  });

  return toBranchSummary(updated);
}

export async function getBranchesOverview(
  prisma: PrismaClient,
  actor: AuthContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  let authorizedBranchIds: string[] | null = null;
  if (!hasFullCompanyAuthority(actor)) {
    const branchPermIds = await getAuthorizedBranchIdsForModuleAction(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
      'READ',
    );
    if (branchPermIds && branchPermIds.length > 0) {
      authorizedBranchIds = branchPermIds;
    } else {
      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
        'READ',
      );
    }
  }

  const branchWhere: Prisma.BranchWhereInput = {
    companyId: actor.companyId,
    ...(authorizedBranchIds !== null ? { id: { in: authorizedBranchIds } } : {}),
  };

  const branches = await prisma.branch.findMany({
    where: branchWhere,
    include: branchInclude,
    orderBy: { branchCode: 'asc' },
  });

  const activeBranches = branches.filter((b) => b.isActive);
  const inactiveBranches = branches.filter((b) => !b.isActive);

  const byState = new Map<string, number>();
  const byType = new Map<string, number>();
  for (const b of branches) {
    byState.set(b.state, (byState.get(b.state) ?? 0) + 1);
    byType.set(b.branchType, (byType.get(b.branchType) ?? 0) + 1);
  }

  return {
    totalBranches: branches.length,
    activeBranches: activeBranches.length,
    inactiveBranches: inactiveBranches.length,
    byState: Array.from(byState.entries()).map(([state, count]) => ({ state, count })),
    byType: Array.from(byType.entries()).map(([branchType, count]) => ({ branchType, count })),
    branches: branches.map(toBranchSummary),
  };
}

// ============================================================================
// 4.11 Branch Dashboard APIs
// ============================================================================

export async function getBranchDashboard(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  query: BranchDashboardQuery,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
    include: branchInclude,
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'READ', branchId, 'BRANCH_DASHBOARD');

  const hrSettings = await prisma.hrSettings.findUnique({
    where: { companyId: actor.companyId },
  });
  const tzOffset = hrSettings?.timezoneOffsetMinutes ?? 330;
  const targetDate = query.date
    ? parseCalendarDate(query.date)
    : getCompanyCalendarDate(new Date(), tzOffset);
  const targetDateStr = formatCalendarDate(targetDate);

  const payYear = query.year ?? targetDate.getUTCFullYear();
  const payMonth = query.month ?? targetDate.getUTCMonth() + 1;

  const soonCutoff = new Date(targetDate.getTime() + query.expiringWithinDays * 86_400_000);

  const [
    totalBranches,
    activeBranches,
    assignments,
    assignedDepts,
    expiringDocs,
    expiredDocsCount,
  ] = await Promise.all([
    prisma.branch.count({ where: { companyId: actor.companyId } }),
    prisma.branch.count({ where: { companyId: actor.companyId, isActive: true } }),
    prisma.employeeBranchAssignment.findMany({
      where: {
        companyId: actor.companyId,
        branchId,
        status: BranchAssignmentStatus.ACTIVE,
      },
      include: {
        employee: {
          include: {
            user: { select: { isActive: true } },
          },
        },
      },
    }),
    prisma.branchDepartment.findMany({
      where: { companyId: actor.companyId, branchId, isActive: true },
      include: { department: { select: { id: true, name: true, code: true, isActive: true } } },
    }),
    prisma.branchDocument.findMany({
      where: {
        companyId: actor.companyId,
        branchId,
        isActive: true,
        expiryDate: { gte: targetDate, lte: soonCutoff },
      },
      orderBy: { expiryDate: 'asc' },
    }),
    prisma.branchDocument.count({
      where: {
        companyId: actor.companyId,
        branchId,
        isActive: true,
        expiryDate: { lt: targetDate },
      },
    }),
  ]);

  const employeeIds = assignments.map((a) => a.employeeId);
  const activeEmployeeIds = assignments
    .filter((a) => a.employee.user.isActive)
    .map((a) => a.employeeId);
  const activeEmployeeSet = new Set(activeEmployeeIds);

  const [attendanceRecords, approvedLeavesToday, pendingLeaveCount] = await Promise.all([
    activeEmployeeIds.length === 0
      ? []
      : prisma.attendanceRecord.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: activeEmployeeIds },
            attendanceDate: targetDate,
          },
        }),
    activeEmployeeIds.length === 0
      ? []
      : prisma.leaveRequest.findMany({
          where: {
            companyId: actor.companyId,
            employeeId: { in: activeEmployeeIds },
            status: LeaveRequestStatus.APPROVED,
            startDate: { lte: targetDate },
            endDate: { gte: targetDate },
          },
          select: { employeeId: true },
        }),
    activeEmployeeIds.length === 0
      ? 0
      : prisma.leaveRequest.count({
          where: {
            companyId: actor.companyId,
            employeeId: { in: activeEmployeeIds },
            status: LeaveRequestStatus.PENDING,
          },
        }),
  ]);

  const presentSet = new Set<string>();
  const onLeaveSet = new Set<string>();
  for (const rec of attendanceRecords) {
    if (!activeEmployeeSet.has(rec.employeeId)) continue;
    if (rec.status === AttendanceStatus.PRESENT || rec.status === AttendanceStatus.HALF_DAY) {
      presentSet.add(rec.employeeId);
    } else if (rec.status === AttendanceStatus.ON_LEAVE) {
      onLeaveSet.add(rec.employeeId);
    }
  }
  for (const lr of approvedLeavesToday) {
    if (!presentSet.has(lr.employeeId)) {
      onLeaveSet.add(lr.employeeId);
    }
  }

  let absentToday = 0;
  for (const empId of activeEmployeeIds) {
    if (!presentSet.has(empId) && !onLeaveSet.has(empId)) {
      absentToday++;
    }
  }

  let canViewPayroll = hasFullCompanyAuthority(actor);
  if (!canViewPayroll) {
    try {
      await assertActorHasBranchModulePermission(
        prisma,
        actor,
        HR_MODULE_CODES.PAYROLL,
        'READ',
        [branchId],
      );
      canViewPayroll = true;
    } catch {
      try {
        await assertActorHasModulePermissionInAnyDepartment(
          prisma,
          actor,
          HR_MODULE_CODES.PAYROLL,
          'READ',
        );
        canViewPayroll = true;
      } catch {
        canViewPayroll = false;
      }
    }
  }

  let payrollSummary: {
    year: number;
    month: number;
    recordCount: number;
    totalGrossSalary: number;
    totalDeductions: number;
    totalNetSalary: number;
  } | null = null;

  if (canViewPayroll) {
    const records = await prisma.payrollRecord.findMany({
      where: {
        companyId: actor.companyId,
        year: payYear,
        month: payMonth,
        OR: [
          { branchId },
          ...(employeeIds.length > 0 ? [{ branchId: null, employeeId: { in: employeeIds } }] : []),
        ],
      },
      select: {
        grossSalary: true,
        totalDeductions: true,
        netSalary: true,
      },
    });
    payrollSummary = {
      year: payYear,
      month: payMonth,
      recordCount: records.length,
      totalGrossSalary: Number(records.reduce((s, r) => s + Number(r.grossSalary), 0).toFixed(2)),
      totalDeductions: Number(records.reduce((s, r) => s + Number(r.totalDeductions), 0).toFixed(2)),
      totalNetSalary: Number(records.reduce((s, r) => s + Number(r.netSalary), 0).toFixed(2)),
    };
  }

  return {
    date: targetDateStr,
    companySummary: {
      totalBranches,
      activeBranches,
      inactiveBranches: totalBranches - activeBranches,
    },
    branch: toBranchSummary(branch),
    branchManager: branch.branchManager
      ? {
          id: branch.branchManager.id,
          employeeCode: branch.branchManager.employeeCode,
          name: branch.branchManager.user.name,
          email: branch.branchManager.user.email,
        }
      : null,
    totalEmployees: assignments.length,
    activeEmployees: activeEmployeeIds.length,
    assignedDepartments: assignedDepts.map((bd) => bd.department),
    presentToday: presentSet.size,
    absentToday,
    employeesOnLeave: onLeaveSet.size,
    pendingLeaveRequests: pendingLeaveCount,
    payrollSummary,
    expiringBranchDocuments: {
      withinDays: query.expiringWithinDays,
      expiringCount: expiringDocs.length,
      expiredCount: expiredDocsCount,
      items: expiringDocs.map((d) => ({
        id: d.id,
        documentName: d.documentName,
        documentCategory: d.documentCategory,
        documentNumber: d.documentNumber,
        expiryDate: d.expiryDate ? formatCalendarDate(d.expiryDate) : null,
      })),
    },
  };
}

// ============================================================================
// 4.2 Branch Operating Hours & Holiday Calendar
// ============================================================================

function validateOperatingHourEntries(entries: OperatingHourEntryInput[]) {
  const regularOpenSlots = new Map<number, Array<{ start: number; end: number; period: number }>>();
  const regularClosedDays = new Set<number>();
  const specialOpenSlots = new Map<string, Array<{ start: number; end: number; period: number }>>();
  const specialClosedDates = new Set<string>();

  for (const entry of entries) {
    if (entry.scheduleType === BranchScheduleType.REGULAR) {
      if (entry.dayOfWeek === null || entry.dayOfWeek === undefined) {
        throw new ValidationError(
          'dayOfWeek (0-6) is required for REGULAR operating hours',
          'DAY_OF_WEEK_REQUIRED',
        );
      }
      if (entry.isClosed) {
        if (regularOpenSlots.has(entry.dayOfWeek)) {
          throw new ValidationError(
            `Day ${entry.dayOfWeek} cannot be both open and marked closed`,
            'CONFLICTING_OPERATING_HOURS',
          );
        }
        regularClosedDays.add(entry.dayOfWeek);
        continue;
      }
      if (regularClosedDays.has(entry.dayOfWeek)) {
        throw new ValidationError(
          `Day ${entry.dayOfWeek} is marked closed and cannot have open periods`,
          'CONFLICTING_OPERATING_HOURS',
        );
      }
    } else if (entry.scheduleType === BranchScheduleType.SPECIAL) {
      if (!entry.specificDate) {
        throw new ValidationError(
          'specificDate is required for SPECIAL operating hours',
          'SPECIFIC_DATE_REQUIRED',
        );
      }
      if (entry.isClosed) {
        if (specialOpenSlots.has(entry.specificDate)) {
          throw new ValidationError(
            `Date ${entry.specificDate} cannot be both open and marked closed`,
            'CONFLICTING_OPERATING_HOURS',
          );
        }
        specialClosedDates.add(entry.specificDate);
        continue;
      }
      if (specialClosedDates.has(entry.specificDate)) {
        throw new ValidationError(
          `Date ${entry.specificDate} is marked closed and cannot have open periods`,
          'CONFLICTING_OPERATING_HOURS',
        );
      }
    } else if (entry.scheduleType === BranchScheduleType.TEMPORARY_CLOSURE) {
      if (!entry.specificDate) {
        throw new ValidationError(
          'specificDate is required for TEMPORARY_CLOSURE',
          'SPECIFIC_DATE_REQUIRED',
        );
      }
      const start = parseCalendarDate(entry.specificDate);
      const end = entry.endDate ? parseCalendarDate(entry.endDate) : start;
      if (end < start) {
        throw new ValidationError(
          'endDate cannot be earlier than specificDate for temporary closure',
          'INVALID_DATE_RANGE',
        );
      }
      continue;
    }

    if (!entry.openTime || !entry.closeTime) {
      throw new ValidationError(
        'openTime and closeTime are required when the branch is not closed',
        'TIME_RANGE_REQUIRED',
      );
    }

    const openMin = parseTimeToMinutes(entry.openTime);
    const closeMin = parseTimeToMinutes(entry.closeTime);
    if (closeMin <= openMin) {
      throw new ValidationError(
        `closeTime (${entry.closeTime}) must be after openTime (${entry.openTime})`,
        'INVALID_TIME_RANGE',
      );
    }

    if (entry.breakStartTime || entry.breakEndTime) {
      if (!entry.breakStartTime || !entry.breakEndTime) {
        throw new ValidationError(
          'Both breakStartTime and breakEndTime must be provided together',
          'INVALID_BREAK_TIME',
        );
      }
      const breakStart = parseTimeToMinutes(entry.breakStartTime);
      const breakEnd = parseTimeToMinutes(entry.breakEndTime);
      if (breakEnd <= breakStart) {
        throw new ValidationError(
          'breakEndTime must be after breakStartTime',
          'INVALID_BREAK_TIME',
        );
      }
      if (breakStart < openMin || breakEnd > closeMin) {
        throw new ValidationError(
          'Break window must fall within operating openTime and closeTime',
          'INVALID_BREAK_TIME',
        );
      }
    }

    const slots =
      entry.scheduleType === BranchScheduleType.REGULAR
        ? regularOpenSlots.get(entry.dayOfWeek!) ?? []
        : specialOpenSlots.get(entry.specificDate!) ?? [];

    for (const existing of slots) {
      if (existing.period === entry.periodNumber) {
        throw new ValidationError(
          `Duplicate periodNumber ${entry.periodNumber} on the same day/date`,
          'DUPLICATE_OPERATING_PERIOD',
        );
      }
      if (openMin < existing.end && closeMin > existing.start) {
        throw new ValidationError(
          `Overlapping operating periods detected (${entry.openTime}-${entry.closeTime})`,
          'OVERLAPPING_OPERATING_HOURS',
        );
      }
    }

    slots.push({ start: openMin, end: closeMin, period: entry.periodNumber });
    if (entry.scheduleType === BranchScheduleType.REGULAR) {
      regularOpenSlots.set(entry.dayOfWeek!, slots);
    } else {
      specialOpenSlots.set(entry.specificDate!, slots);
    }
  }
}

export async function getBranchOperatingHours(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
    select: { id: true, branchCode: true, name: true, timezone: true },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'READ', branchId, 'BRANCH_OPERATING_HOURS');

  const hours = await prisma.branchOperatingHour.findMany({
    where: { branchId, companyId: actor.companyId, isActive: true },
    orderBy: [{ scheduleType: 'asc' }, { dayOfWeek: 'asc' }, { specificDate: 'asc' }, { periodNumber: 'asc' }],
  });

  return {
    branch,
    items: hours.map((h) => ({
      id: h.id,
      scheduleType: h.scheduleType,
      dayOfWeek: h.dayOfWeek,
      specificDate: h.specificDate ? formatCalendarDate(h.specificDate) : null,
      endDate: h.endDate ? formatCalendarDate(h.endDate) : null,
      periodNumber: h.periodNumber,
      isClosed: h.isClosed,
      openTime: h.openTime,
      closeTime: h.closeTime,
      breakStartTime: h.breakStartTime,
      breakEndTime: h.breakEndTime,
      timezone: h.timezone,
      notes: h.notes,
      isActive: h.isActive,
    })),
  };
}

export async function replaceBranchOperatingHours(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  entries: OperatingHourEntryInput[],
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_OPERATING_HOURS');
  validateOperatingHourEntries(entries);

  await prisma.$transaction(async (tx) => {
    await tx.branchOperatingHour.deleteMany({
      where: { branchId: branch.id, companyId: actor.companyId },
    });

    for (const entry of entries) {
      await tx.branchOperatingHour.create({
        data: {
          companyId: actor.companyId,
          branchId: branch.id,
          scheduleType: entry.scheduleType,
          dayOfWeek: entry.dayOfWeek ?? null,
          specificDate: entry.specificDate ? parseCalendarDate(entry.specificDate) : null,
          endDate: entry.endDate ? parseCalendarDate(entry.endDate) : null,
          periodNumber: entry.periodNumber,
          isClosed:
            entry.scheduleType === BranchScheduleType.TEMPORARY_CLOSURE ? true : entry.isClosed,
          openTime: entry.isClosed ? null : entry.openTime ?? null,
          closeTime: entry.isClosed ? null : entry.closeTime ?? null,
          breakStartTime: entry.isClosed ? null : entry.breakStartTime ?? null,
          breakEndTime: entry.isClosed ? null : entry.breakEndTime ?? null,
          timezone: entry.timezone || branch.timezone || DEFAULT_BRANCH_TIMEZONE,
          notes: entry.notes ?? null,
          isActive: true,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_OPERATING_HOURS_UPDATED',
      entityType: 'BRANCH',
      entityId: branch.id,
      metadata: {
        branchCode: branch.branchCode,
        entryCount: entries.length,
      },
      context,
    });
  });

  return getBranchOperatingHours(prisma, actor, branchId);
}

export async function createBranchHoliday(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateHolidayInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (input.branchId) {
    const branch = await prisma.branch.findFirst({
      where: { id: input.branchId, companyId: actor.companyId },
    });
    if (!branch) {
      throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
    }
    await authorizeBranchAction(prisma, actor, 'WRITE', input.branchId, 'BRANCH_HOLIDAYS');
  } else if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
      'WRITE',
    );
  }

  const holidayDate = parseCalendarDate(input.holidayDate);

  const created = await prisma.$transaction(async (tx) => {
    const holiday = await tx.branchHoliday.create({
      data: {
        companyId: actor.companyId,
        branchId: input.branchId ?? null,
        name: input.name,
        holidayDate,
        holidayType: input.holidayType,
        isOptional: input.isOptional,
        description: input.description ?? null,
        isActive: true,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_HOLIDAY_CREATED',
      entityType: 'BRANCH_HOLIDAY',
      entityId: holiday.id,
      metadata: {
        branchId: holiday.branchId,
        name: holiday.name,
        holidayDate: input.holidayDate,
      },
      context,
    });

    return holiday;
  });

  return {
    ...created,
    holidayDate: formatCalendarDate(created.holidayDate),
  };
}

export async function listBranchHolidays(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string | null,
  query: { year?: number; includeCompanyWide?: boolean; isActive?: boolean },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (branchId) {
    const branch = await prisma.branch.findFirst({
      where: { id: branchId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!branch) {
      throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
    }
    await authorizeBranchAction(prisma, actor, 'READ', branchId, 'BRANCH_HOLIDAYS');
  } else if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
      'READ',
    );
  }

  const dateFilter = query.year
    ? {
        gte: new Date(Date.UTC(query.year, 0, 1)),
        lte: new Date(Date.UTC(query.year, 11, 31)),
      }
    : undefined;

  const where: Prisma.BranchHolidayWhereInput = {
    companyId: actor.companyId,
    ...(query.isActive !== undefined ? { isActive: query.isActive } : { isActive: true }),
    ...(dateFilter ? { holidayDate: dateFilter } : {}),
    ...(branchId
      ? query.includeCompanyWide
        ? { OR: [{ branchId }, { branchId: null }] }
        : { branchId }
      : { branchId: null }),
  };

  const items = await prisma.branchHoliday.findMany({
    where,
    orderBy: [{ holidayDate: 'asc' }, { name: 'asc' }],
  });

  return {
    items: items.map((h) => ({
      ...h,
      holidayDate: formatCalendarDate(h.holidayDate),
    })),
  };
}

export async function updateBranchHoliday(
  prisma: PrismaClient,
  actor: AuthContext,
  holidayId: string,
  input: UpdateHolidayInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const existing = await prisma.branchHoliday.findFirst({
    where: { id: holidayId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Holiday not found', 'HOLIDAY_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', existing.branchId ?? undefined, 'BRANCH_HOLIDAYS');

  const updated = await prisma.$transaction(async (tx) => {
    const holiday = await tx.branchHoliday.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.holidayDate !== undefined
          ? { holidayDate: parseCalendarDate(input.holidayDate) }
          : {}),
        ...(input.holidayType !== undefined ? { holidayType: input.holidayType } : {}),
        ...(input.isOptional !== undefined ? { isOptional: input.isOptional } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_HOLIDAY_UPDATED',
      entityType: 'BRANCH_HOLIDAY',
      entityId: holiday.id,
      metadata: {
        branchId: holiday.branchId,
        name: holiday.name,
        holidayDate: formatCalendarDate(holiday.holidayDate),
      },
      context,
    });

    return holiday;
  });

  return {
    ...updated,
    holidayDate: formatCalendarDate(updated.holidayDate),
  };
}

export async function deleteBranchHoliday(
  prisma: PrismaClient,
  actor: AuthContext,
  holidayId: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const existing = await prisma.branchHoliday.findFirst({
    where: { id: holidayId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Holiday not found', 'HOLIDAY_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'DELETE', existing.branchId ?? undefined, 'BRANCH_HOLIDAYS');

  await prisma.$transaction(async (tx) => {
    await tx.branchHoliday.delete({ where: { id: existing.id } });
    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_HOLIDAY_DELETED',
      entityType: 'BRANCH_HOLIDAY',
      entityId: existing.id,
      metadata: { branchId: existing.branchId, name: existing.name },
      context,
    });
  });

  return { deleted: true, id: existing.id };
}

// ============================================================================
// 4.3 Branch Manager Assignment
// ============================================================================

export async function assignBranchManager(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  employeeId: string,
  reason?: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const [branch, employee] = await Promise.all([
    prisma.branch.findFirst({
      where: { id: branchId, companyId: actor.companyId },
    }),
    prisma.employee.findFirst({
      where: { id: employeeId, companyId: actor.companyId },
      include: {
        user: { select: { id: true, name: true, email: true, isActive: true } },
        branchAssignments: {
          where: { branchId, status: BranchAssignmentStatus.ACTIVE },
        },
      },
    }),
  ]);

  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }
  if (!branch.isActive) {
    throw new ValidationError('Cannot assign a manager to an inactive branch', 'INACTIVE_BRANCH');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_MANAGERS');

  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }
  if (!employee.user.isActive) {
    throw new ValidationError(
      'Only active employees can be assigned as branch manager',
      'INACTIVE_EMPLOYEE',
    );
  }
  if (employee.branchAssignments.length === 0) {
    throw new ValidationError(
      'Only active employees assigned to this branch are eligible to be branch manager',
      'EMPLOYEE_NOT_ASSIGNED_TO_BRANCH',
    );
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const activeAssignments = await tx.branchManagerAssignment.findMany({
      where: { branchId: branch.id, isActive: true },
    });

    for (const prev of activeAssignments) {
      await tx.branchManagerAssignment.update({
        where: { id: prev.id },
        data: {
          isActive: false,
          endedAt: now,
          endedById: actor.userId,
        },
      });
    }

    await tx.branchManagerAssignment.create({
      data: {
        companyId: actor.companyId,
        branchId: branch.id,
        employeeId: employee.id,
        assignedAt: now,
        isActive: true,
        reason: reason ?? null,
        assignedById: actor.userId,
      },
    });

    const nextBranch = await tx.branch.update({
      where: { id: branch.id },
      data: {
        branchManagerEmployeeId: employee.id,
        updatedById: actor.userId,
      },
      include: branchInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action:
        branch.branchManagerEmployeeId && branch.branchManagerEmployeeId !== employee.id
          ? 'BRANCH_MANAGER_REPLACED'
          : 'BRANCH_MANAGER_ASSIGNED',
      entityType: 'BRANCH',
      entityId: branch.id,
      metadata: {
        branchCode: branch.branchCode,
        previousManagerEmployeeId: branch.branchManagerEmployeeId,
        newManagerEmployeeId: employee.id,
        newManagerEmployeeCode: employee.employeeCode,
        reason: reason ?? null,
      },
      context,
    });

    return nextBranch;
  });

  return toBranchSummary(updated);
}

export async function removeBranchManager(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  reason?: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_MANAGERS');

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    await tx.branchManagerAssignment.updateMany({
      where: { branchId: branch.id, isActive: true },
      data: {
        isActive: false,
        endedAt: now,
        endedById: actor.userId,
      },
    });

    const nextBranch = await tx.branch.update({
      where: { id: branch.id },
      data: {
        branchManagerEmployeeId: null,
        updatedById: actor.userId,
      },
      include: branchInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_MANAGER_REMOVED',
      entityType: 'BRANCH',
      entityId: branch.id,
      metadata: {
        branchCode: branch.branchCode,
        previousManagerEmployeeId: branch.branchManagerEmployeeId,
        reason: reason ?? null,
      },
      context,
    });

    return nextBranch;
  });

  return toBranchSummary(updated);
}

export async function getBranchManagerDetails(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
    include: {
      branchManager: {
        include: {
          user: { select: { id: true, name: true, email: true, mobileNumber: true, isActive: true } },
          department: { select: { id: true, name: true, code: true } },
        },
      },
    },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'READ', branchId, 'BRANCH_MANAGERS');

  const history = await prisma.branchManagerAssignment.findMany({
    where: { branchId: branch.id, companyId: actor.companyId },
    include: {
      employee: {
        include: {
          user: { select: { id: true, name: true, email: true } },
        },
      },
      assignedBy: { select: { id: true, name: true, email: true } },
      endedBy: { select: { id: true, name: true, email: true } },
    },
    orderBy: { assignedAt: 'desc' },
  });

  return {
    branchId: branch.id,
    branchCode: branch.branchCode,
    branchName: branch.name,
    currentManager: branch.branchManager
      ? {
          id: branch.branchManager.id,
          employeeCode: branch.branchManager.employeeCode,
          name: branch.branchManager.user.name,
          email: branch.branchManager.user.email,
          mobileNumber: branch.branchManager.user.mobileNumber,
          designation: branch.branchManager.designation,
          department: branch.branchManager.department,
          isActive: branch.branchManager.user.isActive,
        }
      : null,
    history: history.map((h) => ({
      id: h.id,
      employeeId: h.employeeId,
      employeeCode: h.employee.employeeCode,
      employeeName: h.employee.user.name,
      assignedAt: h.assignedAt,
      endedAt: h.endedAt,
      isActive: h.isActive,
      reason: h.reason,
      assignedBy: h.assignedBy,
      endedBy: h.endedBy,
    })),
  };
}

// ============================================================================
// 4.4 Employee Branch Assignment & Transfers
// ============================================================================

export async function assignEmployeesToBranch(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  input: { employeeIds: string[]; isPrimary: boolean; assignmentStartDate?: string },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }
  if (!branch.isActive) {
    throw new ValidationError('Cannot assign employees to an inactive branch', 'INACTIVE_BRANCH');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_EMPLOYEES');

  const uniqueEmployeeIds = Array.from(new Set(input.employeeIds));
  const employees = await prisma.employee.findMany({
    where: { companyId: actor.companyId, id: { in: uniqueEmployeeIds } },
    include: {
      user: { select: { id: true, name: true, isActive: true } },
    },
  });
  if (employees.length !== uniqueEmployeeIds.length) {
    throw new NotFoundError('One or more employees were not found', 'EMPLOYEE_NOT_FOUND');
  }
  for (const emp of employees) {
    if (!emp.user.isActive) {
      throw new ValidationError(
        `Cannot assign inactive employee ${emp.employeeCode} to a branch`,
        'INACTIVE_EMPLOYEE',
      );
    }
  }

  const startDate = input.assignmentStartDate
    ? parseCalendarDate(input.assignmentStartDate)
    : getCompanyCalendarDate(new Date(), 330);

  const createdAssignments = await prisma.$transaction(async (tx) => {
    const results = [];
    for (const emp of employees) {
      const existingActive = await tx.employeeBranchAssignment.findFirst({
        where: {
          employeeId: emp.id,
          branchId: branch.id,
          status: BranchAssignmentStatus.ACTIVE,
        },
      });
      if (existingActive) {
        throw new ConflictError(
          `Employee ${emp.employeeCode} is already actively assigned to branch ${branch.branchCode}`,
          'DUPLICATE_BRANCH_ASSIGNMENT',
        );
      }

      const activeCount = await tx.employeeBranchAssignment.count({
        where: { employeeId: emp.id, status: BranchAssignmentStatus.ACTIVE },
      });

      const shouldBePrimary = input.isPrimary || activeCount === 0;
      if (shouldBePrimary) {
        await tx.employeeBranchAssignment.updateMany({
          where: {
            employeeId: emp.id,
            status: BranchAssignmentStatus.ACTIVE,
            isPrimary: true,
          },
          data: { isPrimary: false },
        });
      }

      const assignment = await tx.employeeBranchAssignment.create({
        data: {
          companyId: actor.companyId,
          employeeId: emp.id,
          branchId: branch.id,
          isPrimary: shouldBePrimary,
          assignmentStartDate: startDate,
          status: BranchAssignmentStatus.ACTIVE,
          assignedById: actor.userId,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'EMPLOYEE_BRANCH_ASSIGNED',
        entityType: 'EMPLOYEE_BRANCH_ASSIGNMENT',
        entityId: assignment.id,
        metadata: {
          employeeId: emp.id,
          employeeCode: emp.employeeCode,
          branchId: branch.id,
          branchCode: branch.branchCode,
          isPrimary: shouldBePrimary,
        },
        context,
      });

      results.push(assignment);
    }
    return results;
  });

  return {
    branchId: branch.id,
    branchCode: branch.branchCode,
    assignedCount: createdAssignments.length,
    assignments: createdAssignments,
  };
}

export async function getBranchEmployees(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  params: { page: number; limit: number; search?: string; isActive?: boolean },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
    select: { id: true, branchCode: true, name: true },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'READ', branchId, 'BRANCH_EMPLOYEES');

  const where: Prisma.EmployeeBranchAssignmentWhereInput = {
    companyId: actor.companyId,
    branchId,
    status: BranchAssignmentStatus.ACTIVE,
    employee: {
      ...(params.isActive !== undefined ? { user: { isActive: params.isActive } } : {}),
      ...(params.search
        ? {
            OR: [
              { employeeCode: { contains: params.search, mode: 'insensitive' } },
              { designation: { contains: params.search, mode: 'insensitive' } },
              { user: { name: { contains: params.search, mode: 'insensitive' } } },
              { user: { email: { contains: params.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    },
  };

  const skip = (params.page - 1) * params.limit;
  const [total, items] = await Promise.all([
    prisma.employeeBranchAssignment.count({ where }),
    prisma.employeeBranchAssignment.findMany({
      where,
      include: {
        employee: {
          include: {
            user: {
              select: { id: true, name: true, email: true, mobileNumber: true, isActive: true },
            },
            department: { select: { id: true, name: true, code: true } },
          },
        },
      },
      orderBy: [{ isPrimary: 'desc' }, { employee: { employeeCode: 'asc' } }],
      skip,
      take: params.limit,
    }),
  ]);

  return {
    branch,
    items: items.map((a) => ({
      assignmentId: a.id,
      employeeId: a.employee.id,
      employeeCode: a.employee.employeeCode,
      name: a.employee.user.name,
      email: a.employee.user.email,
      phoneNumber: a.employee.user.mobileNumber,
      designation: a.employee.designation,
      department: a.employee.department,
      isActive: a.employee.user.isActive,
      isPrimary: a.isPrimary,
      assignmentStartDate: formatCalendarDate(a.assignmentStartDate),
      status: a.status,
    })),
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.limit)),
    },
  };
}

export async function getEmployeeBranches(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: {
      user: { select: { id: true, name: true, email: true } },
      branchAssignments: {
        where: { status: BranchAssignmentStatus.ACTIVE },
        include: {
          branch: {
            select: {
              id: true,
              branchCode: true,
              name: true,
              branchType: true,
              city: true,
              state: true,
              isActive: true,
            },
          },
        },
        orderBy: [{ isPrimary: 'desc' }, { assignmentStartDate: 'asc' }],
      },
    },
  });
  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  if (employee.userId !== actor.userId && !hasFullCompanyAuthority(actor)) {
    const empBranchIds = employee.branchAssignments.map((b) => b.branchId);
    try {
      await assertActorHasBranchModulePermission(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
        'READ',
        empBranchIds.length > 0 ? empBranchIds : undefined,
        'BRANCH_EMPLOYEES',
      );
    } catch {
      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        HR_MODULE_CODES.EMPLOYEES,
        'READ',
      );
    }
  }

  return {
    employeeId: employee.id,
    employeeCode: employee.employeeCode,
    employeeName: employee.user.name,
    branches: employee.branchAssignments.map((a) => ({
      assignmentId: a.id,
      branch: a.branch,
      isPrimary: a.isPrimary,
      assignmentStartDate: formatCalendarDate(a.assignmentStartDate),
      status: a.status,
    })),
  };
}

export async function getEmployeeBranchHistory(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: {
      user: { select: { id: true, name: true, email: true } },
    },
  });
  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  if (employee.userId !== actor.userId && !hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.EMPLOYEES,
      'READ',
    );
  }

  const history = await prisma.employeeBranchAssignment.findMany({
    where: { employeeId: employee.id, companyId: actor.companyId },
    include: {
      branch: {
        select: { id: true, branchCode: true, name: true, city: true, state: true, branchType: true },
      },
      assignedBy: { select: { id: true, name: true, email: true } },
      endedBy: { select: { id: true, name: true, email: true } },
    },
    orderBy: [{ createdAt: 'desc' }],
  });

  return {
    employeeId: employee.id,
    employeeCode: employee.employeeCode,
    employeeName: employee.user.name,
    history: history.map((h) => ({
      id: h.id,
      branch: h.branch,
      isPrimary: h.isPrimary,
      status: h.status,
      assignmentStartDate: formatCalendarDate(h.assignmentStartDate),
      assignmentEndDate: h.assignmentEndDate ? formatCalendarDate(h.assignmentEndDate) : null,
      transferReason: h.transferReason,
      assignedBy: h.assignedBy,
      endedBy: h.endedBy,
      createdAt: h.createdAt,
      updatedAt: h.updatedAt,
    })),
  };
}

export async function syncEmployeeBranches(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  input: { branchIds: string[]; primaryBranchId?: string; assignmentStartDate?: string },
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: {
      user: { select: { id: true, isActive: true } },
      branchAssignments: { where: { status: BranchAssignmentStatus.ACTIVE } },
    },
  });
  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
      'EDIT',
    );
  }

  const uniqueBranchIds = Array.from(new Set(input.branchIds));
  const branches = await prisma.branch.findMany({
    where: { id: { in: uniqueBranchIds }, companyId: actor.companyId },
  });
  if (branches.length !== uniqueBranchIds.length) {
    throw new NotFoundError('One or more branches were not found', 'BRANCH_NOT_FOUND');
  }
  for (const br of branches) {
    if (!br.isActive) {
      throw new ValidationError(`Branch "${br.name}" is inactive`, 'INACTIVE_BRANCH');
    }
  }

  const currentPrimary = employee.branchAssignments.find((a) => a.isPrimary)?.branchId;
  const primaryBranchId = input.primaryBranchId
    ? input.primaryBranchId
    : currentPrimary && uniqueBranchIds.includes(currentPrimary)
      ? currentPrimary
      : uniqueBranchIds[0];

  if (!uniqueBranchIds.includes(primaryBranchId)) {
    throw new ValidationError(
      'primaryBranchId must be included in branchIds',
      'INVALID_PRIMARY_BRANCH',
    );
  }

  const today = input.assignmentStartDate
    ? parseCalendarDate(input.assignmentStartDate)
    : getCompanyCalendarDate(new Date(), 330);
  const nextSet = new Set(uniqueBranchIds);

  await prisma.$transaction(async (tx) => {
    const removed = employee.branchAssignments.filter((a) => !nextSet.has(a.branchId));
    for (const rem of removed) {
      await tx.employeeBranchAssignment.update({
        where: { id: rem.id },
        data: {
          status: BranchAssignmentStatus.ENDED,
          isPrimary: false,
          assignmentEndDate: today,
          endedById: actor.userId,
        },
      });
      await tx.branchRoleAssignment.deleteMany({
        where: { userId: employee.userId, branchId: rem.branchId, companyId: actor.companyId },
      });
      await tx.branchPermissionGrant.deleteMany({
        where: { userId: employee.userId, branchId: rem.branchId, companyId: actor.companyId },
      });
    }

    // Clear primary flag first to avoid partial unique index conflict
    await tx.employeeBranchAssignment.updateMany({
      where: {
        employeeId: employee.id,
        status: BranchAssignmentStatus.ACTIVE,
        isPrimary: true,
      },
      data: { isPrimary: false },
    });

    for (const bId of uniqueBranchIds) {
      const existing = employee.branchAssignments.find((a) => a.branchId === bId);
      if (existing) {
        if (bId === primaryBranchId) {
          await tx.employeeBranchAssignment.update({
            where: { id: existing.id },
            data: { isPrimary: true },
          });
        }
      } else {
        await tx.employeeBranchAssignment.create({
          data: {
            companyId: actor.companyId,
            employeeId: employee.id,
            branchId: bId,
            isPrimary: bId === primaryBranchId,
            assignmentStartDate: today,
            status: BranchAssignmentStatus.ACTIVE,
            assignedById: actor.userId,
          },
        });
      }
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_BRANCHES_SYNCED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        branchIds: uniqueBranchIds,
        primaryBranchId,
      },
      context,
    });
  });

  return getEmployeeBranches(prisma, actor, employeeId);
}

export async function setEmployeePrimaryBranch(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  branchId: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: {
      branchAssignments: { where: { status: BranchAssignmentStatus.ACTIVE } },
    },
  });
  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_EMPLOYEES');

  const targetAssignment = employee.branchAssignments.find((a) => a.branchId === branchId);
  if (!targetAssignment) {
    throw new ValidationError(
      'Employee does not have an active assignment to the target branch',
      'EMPLOYEE_NOT_IN_BRANCH',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.employeeBranchAssignment.updateMany({
      where: {
        employeeId: employee.id,
        status: BranchAssignmentStatus.ACTIVE,
        isPrimary: true,
      },
      data: { isPrimary: false },
    });

    await tx.employeeBranchAssignment.update({
      where: { id: targetAssignment.id },
      data: { isPrimary: true },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_PRIMARY_BRANCH_CHANGED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        primaryBranchId: branchId,
      },
      context,
    });
  });

  return getEmployeeBranches(prisma, actor, employeeId);
}

export async function removeEmployeeBranchAssignment(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  branchId: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: {
      branchAssignments: { where: { status: BranchAssignmentStatus.ACTIVE } },
    },
  });
  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_EMPLOYEES');

  const target = employee.branchAssignments.find((a) => a.branchId === branchId);
  if (!target) {
    throw new NotFoundError(
      'Employee does not have an active assignment for this branch',
      'BRANCH_ASSIGNMENT_NOT_FOUND',
    );
  }

  const remaining = employee.branchAssignments.filter((a) => a.branchId !== branchId);
  const today = getCompanyCalendarDate(new Date(), 330);

  await prisma.$transaction(async (tx) => {
    await tx.employeeBranchAssignment.update({
      where: { id: target.id },
      data: {
        status: BranchAssignmentStatus.ENDED,
        isPrimary: false,
        assignmentEndDate: today,
        endedById: actor.userId,
      },
    });

    if (target.isPrimary && remaining.length > 0) {
      await tx.employeeBranchAssignment.update({
        where: { id: remaining[0].id },
        data: { isPrimary: true },
      });
    }

    // Also revoke branch-specific roles/permissions on removal & clear branch manager if applicable
    await tx.branchRoleAssignment.deleteMany({
      where: { userId: employee.userId, branchId, companyId: actor.companyId },
    });
    await tx.branchPermissionGrant.deleteMany({
      where: { userId: employee.userId, branchId, companyId: actor.companyId },
    });

    const branchRecord = await tx.branch.findUnique({
      where: { id: branchId },
      select: { branchManagerEmployeeId: true },
    });
    if (branchRecord?.branchManagerEmployeeId === employee.id) {
      await tx.branch.update({
        where: { id: branchId },
        data: { branchManagerEmployeeId: null, updatedById: actor.userId },
      });
      await tx.branchManagerAssignment.updateMany({
        where: { branchId, employeeId: employee.id, isActive: true },
        data: { isActive: false, endedAt: new Date(), endedById: actor.userId },
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_BRANCH_REMOVED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        branchId,
      },
      context,
    });
  });

  return getEmployeeBranches(prisma, actor, employeeId);
}

/**
 * Transaction-safe employee branch transfer execution (also reusable by Phase 5 Workflow approvals).
 */
export async function executeEmployeeBranchTransferTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    employeeId: string;
    input: TransferEmployeeBranchInput;
    context?: RequestContext;
  },
) {
  const employee = await tx.employee.findFirst({
    where: { id: params.employeeId, companyId: params.companyId },
    include: {
      user: { select: { id: true, isActive: true } },
      branchAssignments: { where: { status: BranchAssignmentStatus.ACTIVE } },
    },
  });
  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }
  if (!employee.user.isActive) {
    throw new ValidationError('Cannot transfer an inactive employee', 'INACTIVE_EMPLOYEE');
  }

  const targetBranch = await tx.branch.findFirst({
    where: { id: params.input.toBranchId, companyId: params.companyId },
  });
  if (!targetBranch) {
    throw new NotFoundError('Target branch not found', 'BRANCH_NOT_FOUND');
  }
  if (!targetBranch.isActive) {
    throw new ValidationError('Cannot transfer employee to an inactive branch', 'INACTIVE_BRANCH');
  }

  const sourceAssignment = params.input.fromBranchId
    ? employee.branchAssignments.find((a) => a.branchId === params.input.fromBranchId)
    : employee.branchAssignments.find((a) => a.isPrimary) ?? employee.branchAssignments[0];

  if (params.input.fromBranchId && !sourceAssignment) {
    throw new ValidationError(
      'Employee is not actively assigned to the specified source branch',
      'EMPLOYEE_NOT_IN_SOURCE_BRANCH',
    );
  }
  if (sourceAssignment && sourceAssignment.branchId === targetBranch.id) {
    throw new ValidationError(
      'Source and target branches cannot be the same for transfer',
      'SAME_BRANCH_TRANSFER',
    );
  }

  const effectiveDate = params.input.effectiveDate
    ? parseCalendarDate(params.input.effectiveDate)
    : getCompanyCalendarDate(new Date(), 330);

  if (sourceAssignment && !params.input.keepSourceBranch) {
    await tx.employeeBranchAssignment.update({
      where: { id: sourceAssignment.id },
      data: {
        status: BranchAssignmentStatus.TRANSFERRED,
        isPrimary: false,
        assignmentEndDate: effectiveDate,
        endedById: params.actorUserId,
        transferReason: params.input.transferReason,
      },
    });

    await tx.branchRoleAssignment.deleteMany({
      where: {
        userId: employee.userId,
        branchId: sourceAssignment.branchId,
        companyId: params.companyId,
      },
    });
    await tx.branchPermissionGrant.deleteMany({
      where: {
        userId: employee.userId,
        branchId: sourceAssignment.branchId,
        companyId: params.companyId,
      },
    });

    const srcBranch = await tx.branch.findUnique({
      where: { id: sourceAssignment.branchId },
      select: { branchManagerEmployeeId: true },
    });
    if (srcBranch?.branchManagerEmployeeId === employee.id) {
      await tx.branch.update({
        where: { id: sourceAssignment.branchId },
        data: { branchManagerEmployeeId: null, updatedById: params.actorUserId },
      });
      await tx.branchManagerAssignment.updateMany({
        where: { branchId: sourceAssignment.branchId, employeeId: employee.id, isActive: true },
        data: { isActive: false, endedAt: new Date(), endedById: params.actorUserId },
      });
    }
  }

  const existingTarget = employee.branchAssignments.find((a) => a.branchId === targetBranch.id);
  const makePrimary = params.input.makePrimary || Boolean(sourceAssignment?.isPrimary) || employee.branchAssignments.length === 0;

  if (makePrimary) {
    await tx.employeeBranchAssignment.updateMany({
      where: {
        employeeId: employee.id,
        status: BranchAssignmentStatus.ACTIVE,
        isPrimary: true,
      },
      data: { isPrimary: false },
    });
  }

  if (existingTarget) {
    await tx.employeeBranchAssignment.update({
      where: { id: existingTarget.id },
      data: {
        isPrimary: makePrimary,
        transferReason: params.input.transferReason,
      },
    });
  } else {
    await tx.employeeBranchAssignment.create({
      data: {
        companyId: params.companyId,
        employeeId: employee.id,
        branchId: targetBranch.id,
        isPrimary: makePrimary,
        assignmentStartDate: effectiveDate,
        status: BranchAssignmentStatus.ACTIVE,
        assignedById: params.actorUserId,
        transferReason: params.input.transferReason,
      },
    });
  }

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'EMPLOYEE_BRANCH_TRANSFERRED',
    entityType: 'EMPLOYEE',
    entityId: employee.id,
    metadata: {
      employeeCode: employee.employeeCode,
      fromBranchId: sourceAssignment?.branchId ?? null,
      toBranchId: targetBranch.id,
      toBranchCode: targetBranch.branchCode,
      makePrimary,
      keepSourceBranch: params.input.keepSourceBranch,
      effectiveDate: formatCalendarDate(effectiveDate),
      transferReason: params.input.transferReason,
    },
    context: params.context,
  });

  return {
    employeeId: employee.id,
    employeeCode: employee.employeeCode,
    fromBranchId: sourceAssignment?.branchId ?? null,
    toBranchId: targetBranch.id,
    toBranchCode: targetBranch.branchCode,
    effectiveDate: formatCalendarDate(effectiveDate),
    makePrimary,
  };
}

export async function transferEmployeeBranch(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  input: TransferEmployeeBranchInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await authorizeBranchAction(prisma, actor, 'EDIT', input.toBranchId, 'BRANCH_EMPLOYEES');
  }

  if (hasPrismaModel(prisma, 'workflow')) {
    const matchedWorkflow = await findMatchingActiveWorkflow(prisma, {
      companyId: actor.companyId,
      applicableModule: SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
      requestType: 'EMPLOYEE_TRANSFER',
      branchId: input.toBranchId,
    });
    if (matchedWorkflow) {
      const approval = await submitApprovalRequest(
        prisma,
        {},
        actor,
        {
          workflowId: matchedWorkflow.id,
          sourceModule: SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
          requestType: 'EMPLOYEE_TRANSFER',
          sourceRecordId: employeeId,
          branchId: input.toBranchId,
          description: `Employee branch transfer to ${input.toBranchId}: ${input.transferReason}`,
          requestPayload: input as Record<string, unknown>,
          asDraft: false,
        },
        context,
      );
      return {
        pendingApproval: true,
        approvalRequestId: approval.id,
        approvalRequestCode: approval.requestCode,
      };
    }
  }

  const transferResult = await prisma.$transaction(async (tx) => {
    return executeEmployeeBranchTransferTx(tx, {
      companyId: actor.companyId,
      actorUserId: actor.userId,
      employeeId,
      input,
      context,
    });
  });

  const branches = await getEmployeeBranches(prisma, actor, employeeId);
  return {
    transfer: transferResult,
    ...branches,
  };
}

// ============================================================================
// 4.5 Branch Department Management (M:N)
// ============================================================================

export async function assignBranchDepartments(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  departmentIds: string[],
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_DEPARTMENTS');

  const uniqueDeptIds = Array.from(new Set(departmentIds));
  const depts = await prisma.department.findMany({
    where: { id: { in: uniqueDeptIds }, companyId: actor.companyId },
  });
  if (depts.length !== uniqueDeptIds.length) {
    throw new NotFoundError('One or more departments were not found', 'DEPARTMENT_NOT_FOUND');
  }
  for (const d of depts) {
    if (!d.isActive) {
      throw new ValidationError(`Department "${d.name}" is inactive`, 'INACTIVE_DEPARTMENT');
    }
  }

  await prisma.$transaction(async (tx) => {
    for (const deptId of uniqueDeptIds) {
      const existing = await tx.branchDepartment.findUnique({
        where: { branchId_departmentId: { branchId: branch.id, departmentId: deptId } },
      });
      if (existing) {
        if (!existing.isActive) {
          await tx.branchDepartment.update({
            where: { id: existing.id },
            data: { isActive: true, assignedById: actor.userId },
          });
        }
      } else {
        await tx.branchDepartment.create({
          data: {
            companyId: actor.companyId,
            branchId: branch.id,
            departmentId: deptId,
            isActive: true,
            assignedById: actor.userId,
          },
        });
      }
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_DEPARTMENTS_ASSIGNED',
      entityType: 'BRANCH',
      entityId: branch.id,
      metadata: {
        branchCode: branch.branchCode,
        departmentIds: uniqueDeptIds,
      },
      context,
    });
  });

  return listBranchDepartments(prisma, actor, branchId);
}

export async function listBranchDepartments(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  includeInactive = false,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const branch = await prisma.branch.findFirst({
    where: { id: branchId, companyId: actor.companyId },
    select: { id: true, branchCode: true, name: true },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }

  await authorizeBranchAction(prisma, actor, 'READ', branchId, 'BRANCH_DEPARTMENTS');

  const items = await prisma.branchDepartment.findMany({
    where: {
      branchId,
      companyId: actor.companyId,
      ...(includeInactive ? {} : { isActive: true }),
    },
    include: {
      department: {
        select: { id: true, name: true, code: true, description: true, isActive: true },
      },
    },
    orderBy: { department: { name: 'asc' } },
  });

  return {
    branch,
    items: items.map((bd) => ({
      id: bd.id,
      departmentId: bd.departmentId,
      isActive: bd.isActive,
      department: bd.department,
      assignedAt: bd.createdAt,
    })),
  };
}

export async function listDepartmentBranches(
  prisma: PrismaClient,
  actor: AuthContext,
  departmentId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const dept = await prisma.department.findFirst({
    where: { id: departmentId, companyId: actor.companyId },
    select: { id: true, name: true, code: true },
  });
  if (!dept) {
    throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
      'READ',
    );
  }

  const items = await prisma.branchDepartment.findMany({
    where: { departmentId, companyId: actor.companyId, isActive: true },
    include: {
      branch: {
        select: {
          id: true,
          branchCode: true,
          name: true,
          branchType: true,
          city: true,
          state: true,
          isActive: true,
        },
      },
    },
    orderBy: { branch: { branchCode: 'asc' } },
  });

  return {
    department: dept,
    items: items.map((bd) => ({
      id: bd.id,
      isActive: bd.isActive,
      branch: bd.branch,
    })),
  };
}

export async function setBranchDepartmentStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  departmentId: string,
  isActive: boolean,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_DEPARTMENTS');

  const existing = await prisma.branchDepartment.findUnique({
    where: { branchId_departmentId: { branchId, departmentId } },
  });
  if (!existing || existing.companyId !== actor.companyId) {
    throw new NotFoundError(
      'Department assignment not found for this branch',
      'BRANCH_DEPARTMENT_NOT_FOUND',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.branchDepartment.update({
      where: { id: existing.id },
      data: { isActive },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: isActive ? 'BRANCH_DEPARTMENT_ACTIVATED' : 'BRANCH_DEPARTMENT_DEACTIVATED',
      entityType: 'BRANCH_DEPARTMENT',
      entityId: existing.id,
      metadata: { branchId, departmentId, isActive },
      context,
    });
  });

  return listBranchDepartments(prisma, actor, branchId, true);
}

export async function removeBranchDepartment(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId: string,
  departmentId: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  await authorizeBranchAction(prisma, actor, 'EDIT', branchId, 'BRANCH_DEPARTMENTS');

  const existing = await prisma.branchDepartment.findUnique({
    where: { branchId_departmentId: { branchId, departmentId } },
  });
  if (!existing || existing.companyId !== actor.companyId) {
    throw new NotFoundError(
      'Department assignment not found for this branch',
      'BRANCH_DEPARTMENT_NOT_FOUND',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.branchDepartment.delete({ where: { id: existing.id } });
    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_DEPARTMENT_REMOVED',
      entityType: 'BRANCH_DEPARTMENT',
      entityId: existing.id,
      metadata: { branchId, departmentId },
      context,
    });
  });

  return { deleted: true, branchId, departmentId };
}

// ============================================================================
// 4.6 Branch-wise Roles and Permissions
// ============================================================================

export async function setEmployeeBranchPermissions(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  input: SetEmployeeBranchPermissionsInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: {
      user: true,
      employeeDepartments: { include: { department: true } },
      branchAssignments: { where: { status: BranchAssignmentStatus.ACTIVE } },
    },
  });
  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  assertCanManageTargetUserAccess(actor, employee.user);

  const branch = await prisma.branch.findFirst({
    where: { id: input.branchId, companyId: actor.companyId },
  });
  if (!branch) {
    throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
  }
  if (!branch.isActive) {
    throw new ValidationError('Cannot configure permissions on an inactive branch', 'INACTIVE_BRANCH');
  }

  if (!employee.branchAssignments.some((a) => a.branchId === branch.id)) {
    throw new ValidationError(
      'Employee must have an active branch assignment before configuring branch permissions',
      'EMPLOYEE_NOT_IN_BRANCH',
    );
  }

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasBranchModulePermission(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_PERMISSIONS,
      'EDIT',
      [branch.id],
      'BRANCH_PERMISSION_CONFIG',
    );
  }

  const empDeptSet = new Set(employee.employeeDepartments.map((ed) => ed.departmentId));
  const deptRoles = input.departmentRoles ?? [];
  const directPerms = input.permissions ?? [];

  const grantsToVerify: DepartmentModuleGrant[] = [];
  const resolvedRolePairs: Array<{ departmentId: string; roleId: string }> = [];

  for (const dr of deptRoles) {
    if (!empDeptSet.has(dr.departmentId)) {
      throw new ValidationError(
        'Employee is not assigned to the specified department',
        'EMPLOYEE_NOT_IN_DEPARTMENT',
      );
    }
    for (const roleId of Array.from(new Set(dr.roleIds))) {
      const grants = await expandRoleGrantsForDepartment(
        prisma,
        actor.companyId,
        roleId,
        dr.departmentId,
      );
      grantsToVerify.push(...grants);
      resolvedRolePairs.push({ departmentId: dr.departmentId, roleId });
    }
  }

  const resolvedDirectGrants: Array<{
    departmentId: string;
    moduleId: string;
    moduleCode: string;
    featureId: string | null;
    featureCode: string | null;
    canRead: boolean;
    canWrite: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canApprove: boolean;
    canExport: boolean;
  }> = [];

  const seenPermKeys = new Set<string>();
  for (const perm of directPerms) {
    if (perm.branchId && perm.branchId !== branch.id) {
      throw new ValidationError('Permission branchId must match input.branchId', 'BRANCH_MISMATCH');
    }
    if (!empDeptSet.has(perm.departmentId)) {
      throw new ValidationError(
        'Employee is not assigned to the specified department',
        'EMPLOYEE_NOT_IN_DEPARTMENT',
      );
    }

    const mod = await resolveModule(prisma, actor.companyId, {
      moduleId: perm.moduleId,
      moduleCode: perm.moduleCode,
    });
    if (!mod) {
      throw new NotFoundError(
        `Module "${perm.moduleCode ?? perm.moduleId}" not found`,
        'MODULE_NOT_FOUND',
      );
    }
    if (!mod.isActive) {
      throw new ValidationError(`Module "${mod.code}" is inactive`, 'INACTIVE_MODULE');
    }

    let featureId: string | null = null;
    let featureCode: string | null = null;
    if (perm.featureId || perm.featureCode) {
      const feat = await resolveModuleFeature(prisma, actor.companyId, mod.id, {
        featureId: perm.featureId,
        featureCode: perm.featureCode,
      });
      if (!feat) {
        throw new NotFoundError(
          `Feature "${perm.featureCode ?? perm.featureId}" not found for module "${mod.code}"`,
          'FEATURE_NOT_FOUND',
        );
      }
      if (!feat.isActive) {
        throw new ValidationError(`Feature "${feat.code}" is inactive`, 'INACTIVE_FEATURE');
      }
      featureId = feat.id;
      featureCode = feat.code;
    }

    const key = `${perm.departmentId}:${mod.id}:${featureId ?? '*'}`;
    if (seenPermKeys.has(key)) {
      throw new ValidationError(
        `Duplicate branch permission entry for ${mod.code}${featureCode ? `:${featureCode}` : ''}`,
        'DUPLICATE_PERMISSION_ENTRY',
      );
    }
    seenPermKeys.add(key);

    grantsToVerify.push({
      departmentId: perm.departmentId,
      moduleId: mod.id,
      canRead: perm.canRead,
      canWrite: perm.canWrite,
      canEdit: perm.canEdit,
      canDelete: perm.canDelete,
      canApprove: perm.canApprove,
      canExport: perm.canExport,
    });

    resolvedDirectGrants.push({
      departmentId: perm.departmentId,
      moduleId: mod.id,
      moduleCode: mod.code,
      featureId,
      featureCode,
      canRead: perm.canRead,
      canWrite: perm.canWrite,
      canEdit: perm.canEdit,
      canDelete: perm.canDelete,
      canApprove: perm.canApprove,
      canExport: perm.canExport,
    });
  }

  if (!hasFullCompanyAuthority(actor)) {
    const actorBranchAccess = await getUserBranchEffectiveAccess(
      prisma,
      actor.companyId,
      actor.userId,
    );
    const branchEntry = actorBranchAccess.branches.find((b) => b.branchId === branch.id);
    if (!branchEntry) {
      throw new ForbiddenError(
        'You cannot grant permissions in a branch where you lack access',
        'PRIVILEGE_ESCALATION_DENIED',
      );
    }
    for (const grant of grantsToVerify) {
      const hasFlag =
        grant.canRead ||
        grant.canWrite ||
        grant.canEdit ||
        grant.canDelete ||
        grant.canApprove ||
        grant.canExport;
      if (!hasFlag) continue;
      const actorDept = branchEntry.departments.find((d) => d.departmentId === grant.departmentId);
      const actorMod = actorDept?.modules.find((m) => m.moduleId === grant.moduleId);
      if (
        !actorMod ||
        (grant.canRead && !actorMod.canRead) ||
        (grant.canWrite && !actorMod.canWrite) ||
        (grant.canEdit && !actorMod.canEdit) ||
        (grant.canDelete && !actorMod.canDelete) ||
        (grant.canApprove && !actorMod.canApprove) ||
        (grant.canExport && !actorMod.canExport)
      ) {
        throw new ForbiddenError(
          'Cannot grant branch permissions higher than your own authority in this branch',
          'PRIVILEGE_ESCALATION_DENIED',
        );
      }
    }
  }

  await prisma.$transaction(async (tx) => {
    if (input.departmentRoles !== undefined) {
      await tx.branchRoleAssignment.deleteMany({
        where: {
          companyId: actor.companyId,
          userId: employee.userId,
          branchId: branch.id,
        },
      });
      for (const pair of resolvedRolePairs) {
        await tx.branchRoleAssignment.create({
          data: {
            companyId: actor.companyId,
            userId: employee.userId,
            branchId: branch.id,
            departmentId: pair.departmentId,
            roleId: pair.roleId,
            assignedById: actor.userId,
          },
        });
      }
    }

    if (input.permissions !== undefined) {
      await tx.branchPermissionGrant.deleteMany({
        where: {
          companyId: actor.companyId,
          userId: employee.userId,
          branchId: branch.id,
        },
      });
      for (const perm of resolvedDirectGrants) {
        await tx.branchPermissionGrant.create({
          data: {
            companyId: actor.companyId,
            userId: employee.userId,
            branchId: branch.id,
            departmentId: perm.departmentId,
            moduleId: perm.moduleId,
            featureId: perm.featureId,
            canRead: perm.canRead,
            canWrite: perm.canWrite,
            canEdit: perm.canEdit,
            canDelete: perm.canDelete,
            canApprove: perm.canApprove,
            canExport: perm.canExport,
            assignedById: actor.userId,
          },
        });
      }
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_PERMISSIONS_UPDATED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        branchId: branch.id,
        branchCode: branch.branchCode,
        departmentRoles: resolvedRolePairs,
        permissions: resolvedDirectGrants,
      },
      context,
    });
  });

  return getEmployeeBranchPermissions(prisma, actor, employeeId);
}

export async function revokeEmployeeBranchPermissions(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  branchId: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: { user: true },
  });
  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }
  assertCanManageTargetUserAccess(actor, employee.user);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasBranchModulePermission(
      prisma,
      actor,
      SYSTEM_MODULE_CODES.BRANCH_PERMISSIONS,
      'EDIT',
      [branchId],
      'BRANCH_PERMISSION_CONFIG',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.branchRoleAssignment.deleteMany({
      where: { companyId: actor.companyId, userId: employee.userId, branchId },
    });
    await tx.branchPermissionGrant.deleteMany({
      where: { companyId: actor.companyId, userId: employee.userId, branchId },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'BRANCH_PERMISSIONS_REVOKED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        branchId,
      },
      context,
    });
  });

  return getEmployeeBranchPermissions(prisma, actor, employeeId);
}

export async function getEmployeeBranchPermissions(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: {
      user: { select: { id: true, name: true, email: true } },
    },
  });
  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  if (employee.userId !== actor.userId && !hasFullCompanyAuthority(actor)) {
    try {
      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.BRANCH_PERMISSIONS,
        'READ',
      );
    } catch {
      await assertActorHasBranchModulePermission(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.BRANCH_PERMISSIONS,
        'READ',
        undefined,
        'BRANCH_ACCESS_VIEW',
      );
    }
  }

  const [branchAccess, departmentAccess] = await Promise.all([
    getUserBranchEffectiveAccess(prisma, actor.companyId, employee.userId),
    getUserEffectiveAccess(prisma, actor.companyId, employee.userId),
  ]);

  return {
    employeeId: employee.id,
    employeeCode: employee.employeeCode,
    employeeName: employee.user.name,
    userId: employee.userId,
    isUnrestricted: branchAccess.isUnrestricted,
    branches: branchAccess.branches,
    companyDepartments: departmentAccess.departments,
  };
}
