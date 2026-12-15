import { Prisma, PrismaClient } from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../services/audit.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import {
  assertActorHasBranchModulePermission,
  assertActorHasModulePermissionInAnyDepartment,
  hasFullCompanyAuthority,
} from '../../services/permission.service';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { formatCalendarDate, parseCalendarDate } from '../hr/hr.utils';
import {
  CreateConsultationFeeInput,
  ListConsultationFeesQuery,
  UpdateConsultationFeeInput,
} from './branch.validation';

const feeInclude = {
  branch: {
    select: { id: true, branchCode: true, name: true, city: true, isActive: true },
  },
} satisfies Prisma.ConsultationFeeInclude;

type FeeWithRelations = Prisma.ConsultationFeeGetPayload<{
  include: typeof feeInclude;
}>;

function toFeeSummary(record: FeeWithRelations) {
  return {
    id: record.id,
    companyId: record.companyId,
    branchId: record.branchId,
    branch: record.branch,
    applicability: record.branchId ? 'BRANCH' : 'COMPANY_WIDE',
    feeName: record.feeName,
    consultationType: record.consultationType,
    amount: Number(Number(record.amount).toFixed(2)),
    currency: record.currency,
    effectiveFrom: formatCalendarDate(record.effectiveFrom),
    effectiveTo: record.effectiveTo ? formatCalendarDate(record.effectiveTo) : null,
    isActive: record.isActive,
    notes: record.notes,
    createdById: record.createdById,
    updatedById: record.updatedById,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

async function authorizeFeeAction(
  prisma: PrismaClient,
  actor: AuthContext,
  action: 'READ' | 'WRITE' | 'EDIT' | 'DELETE',
  branchId?: string | null,
) {
  if (hasFullCompanyAuthority(actor)) {
    return;
  }
  if (branchId) {
    try {
      await assertActorHasBranchModulePermission(
        prisma,
        actor,
        SYSTEM_MODULE_CODES.CONSULTATION_FEE_MASTER,
        action,
        [branchId],
      );
      return;
    } catch {
      // Fall back to department-level permission if actor has company-wide fee authority
    }
  }
  await assertActorHasModulePermissionInAnyDepartment(
    prisma,
    actor,
    SYSTEM_MODULE_CODES.CONSULTATION_FEE_MASTER,
    action,
  );
}

export async function createConsultationFee(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateConsultationFeeInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await authorizeFeeAction(prisma, actor, 'WRITE', input.branchId);

  if (input.branchId) {
    const branch = await prisma.branch.findFirst({
      where: { id: input.branchId, companyId: actor.companyId },
    });
    if (!branch) {
      throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
    }
    if (!branch.isActive) {
      throw new ValidationError('Cannot create consultation fee for an inactive branch', 'INACTIVE_BRANCH');
    }
  }

  const effectiveFrom = parseCalendarDate(input.effectiveFrom);
  const effectiveTo = input.effectiveTo ? parseCalendarDate(input.effectiveTo) : null;
  if (effectiveTo && effectiveTo < effectiveFrom) {
    throw new ValidationError('effectiveTo cannot be earlier than effectiveFrom', 'INVALID_DATE_RANGE');
  }

  const created = await prisma.$transaction(async (tx) => {
    const fee = await tx.consultationFee.create({
      data: {
        companyId: actor.companyId,
        branchId: input.branchId ?? null,
        feeName: input.feeName,
        consultationType: input.consultationType,
        amount: input.amount,
        currency: input.currency,
        effectiveFrom,
        effectiveTo,
        isActive: true,
        notes: input.notes ?? null,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
      include: feeInclude,
    });

    await tx.consultationFeeHistory.create({
      data: {
        companyId: actor.companyId,
        consultationFeeId: fee.id,
        previousAmount: null,
        newAmount: input.amount,
        previousEffectiveFrom: null,
        newEffectiveFrom: effectiveFrom,
        previousEffectiveTo: null,
        newEffectiveTo: effectiveTo,
        changeReason: 'Initial fee configuration',
        changedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'CONSULTATION_FEE_CREATED',
      entityType: 'CONSULTATION_FEE',
      entityId: fee.id,
      metadata: {
        branchId: fee.branchId,
        feeName: fee.feeName,
        consultationType: fee.consultationType,
        amount: Number(fee.amount),
        currency: fee.currency,
        effectiveFrom: input.effectiveFrom,
        effectiveTo: input.effectiveTo ?? null,
      },
      context,
    });

    return fee;
  });

  return toFeeSummary(created);
}

export async function listConsultationFees(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListConsultationFeesQuery,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);
  await authorizeFeeAction(prisma, actor, 'READ', query.branchId);

  const where: Prisma.ConsultationFeeWhereInput = {
    companyId: actor.companyId,
    ...(query.companyWideOnly ? { branchId: null } : query.branchId ? { branchId: query.branchId } : {}),
    ...(query.consultationType ? { consultationType: query.consultationType } : {}),
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(query.search
      ? {
          OR: [
            { feeName: { contains: query.search, mode: 'insensitive' } },
            { consultationType: { contains: query.search, mode: 'insensitive' } },
            { notes: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items] = await Promise.all([
    prisma.consultationFee.count({ where }),
    prisma.consultationFee.findMany({
      where,
      include: feeInclude,
      orderBy: [{ effectiveFrom: 'desc' }, { feeName: 'asc' }],
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: items.map(toFeeSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getConsultationFeeById(
  prisma: PrismaClient,
  actor: AuthContext,
  feeId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const fee = await prisma.consultationFee.findFirst({
    where: { id: feeId, companyId: actor.companyId },
    include: feeInclude,
  });

  if (!fee) {
    throw new NotFoundError('Consultation fee not found', 'CONSULTATION_FEE_NOT_FOUND');
  }

  await authorizeFeeAction(prisma, actor, 'READ', fee.branchId);
  return toFeeSummary(fee);
}

export async function updateConsultationFee(
  prisma: PrismaClient,
  actor: AuthContext,
  feeId: string,
  input: UpdateConsultationFeeInput,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const existing = await prisma.consultationFee.findFirst({
    where: { id: feeId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Consultation fee not found', 'CONSULTATION_FEE_NOT_FOUND');
  }

  await authorizeFeeAction(prisma, actor, 'EDIT', input.branchId ?? existing.branchId);

  if (input.branchId) {
    const branch = await prisma.branch.findFirst({
      where: { id: input.branchId, companyId: actor.companyId },
    });
    if (!branch || !branch.isActive) {
      throw new ValidationError('Target branch not found or inactive', 'INVALID_BRANCH');
    }
  }

  const nextEffectiveFrom = input.effectiveFrom
    ? parseCalendarDate(input.effectiveFrom)
    : existing.effectiveFrom;
  const nextEffectiveTo =
    input.effectiveTo === undefined
      ? existing.effectiveTo
      : input.effectiveTo === null
        ? null
        : parseCalendarDate(input.effectiveTo);

  if (nextEffectiveTo && nextEffectiveTo < nextEffectiveFrom) {
    throw new ValidationError('effectiveTo cannot be earlier than effectiveFrom', 'INVALID_DATE_RANGE');
  }

  const nextAmount = input.amount !== undefined ? input.amount : Number(existing.amount);

  const updated = await prisma.$transaction(async (tx) => {
    const fee = await tx.consultationFee.update({
      where: { id: existing.id },
      data: {
        ...(input.feeName !== undefined ? { feeName: input.feeName } : {}),
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
        ...(input.consultationType !== undefined ? { consultationType: input.consultationType } : {}),
        ...(input.amount !== undefined ? { amount: input.amount } : {}),
        effectiveFrom: nextEffectiveFrom,
        effectiveTo: nextEffectiveTo,
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        updatedById: actor.userId,
      },
      include: feeInclude,
    });

    if (
      input.amount !== undefined ||
      input.effectiveFrom !== undefined ||
      input.effectiveTo !== undefined
    ) {
      await tx.consultationFeeHistory.create({
        data: {
          companyId: actor.companyId,
          consultationFeeId: fee.id,
          previousAmount: existing.amount,
          newAmount: nextAmount,
          previousEffectiveFrom: existing.effectiveFrom,
          newEffectiveFrom: nextEffectiveFrom,
          previousEffectiveTo: existing.effectiveTo,
          newEffectiveTo: nextEffectiveTo,
          changeReason: input.changeReason ?? 'Fee updated',
          changedById: actor.userId,
        },
      });
    }

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'CONSULTATION_FEE_UPDATED',
      entityType: 'CONSULTATION_FEE',
      entityId: fee.id,
      metadata: {
        branchId: fee.branchId,
        previous: {
          amount: Number(existing.amount),
          effectiveFrom: formatCalendarDate(existing.effectiveFrom),
          effectiveTo: existing.effectiveTo ? formatCalendarDate(existing.effectiveTo) : null,
          isActive: existing.isActive,
        },
        current: {
          amount: Number(fee.amount),
          effectiveFrom: formatCalendarDate(fee.effectiveFrom),
          effectiveTo: fee.effectiveTo ? formatCalendarDate(fee.effectiveTo) : null,
          isActive: fee.isActive,
        },
        changeReason: input.changeReason ?? null,
      },
      context,
    });

    return fee;
  });

  return toFeeSummary(updated);
}

export async function getConsultationFeeHistory(
  prisma: PrismaClient,
  actor: AuthContext,
  feeId: string,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const fee = await prisma.consultationFee.findFirst({
    where: { id: feeId, companyId: actor.companyId },
    select: { id: true, branchId: true, feeName: true, consultationType: true, currency: true },
  });
  if (!fee) {
    throw new NotFoundError('Consultation fee not found', 'CONSULTATION_FEE_NOT_FOUND');
  }

  await authorizeFeeAction(prisma, actor, 'READ', fee.branchId);

  const history = await prisma.consultationFeeHistory.findMany({
    where: { consultationFeeId: fee.id, companyId: actor.companyId },
    include: {
      changedBy: { select: { id: true, name: true, email: true } },
    },
    orderBy: { changedAt: 'desc' },
  });

  return {
    fee: {
      id: fee.id,
      feeName: fee.feeName,
      consultationType: fee.consultationType,
      currency: fee.currency,
    },
    items: history.map((h) => ({
      id: h.id,
      previousAmount: h.previousAmount !== null ? Number(Number(h.previousAmount).toFixed(2)) : null,
      newAmount: Number(Number(h.newAmount).toFixed(2)),
      previousEffectiveFrom: h.previousEffectiveFrom
        ? formatCalendarDate(h.previousEffectiveFrom)
        : null,
      newEffectiveFrom: formatCalendarDate(h.newEffectiveFrom),
      previousEffectiveTo: h.previousEffectiveTo
        ? formatCalendarDate(h.previousEffectiveTo)
        : null,
      newEffectiveTo: h.newEffectiveTo ? formatCalendarDate(h.newEffectiveTo) : null,
      changeReason: h.changeReason,
      changedBy: h.changedBy,
      changedAt: h.changedAt,
    })),
  };
}

export async function deleteConsultationFee(
  prisma: PrismaClient,
  actor: AuthContext,
  feeId: string,
  context?: RequestContext,
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const existing = await prisma.consultationFee.findFirst({
    where: { id: feeId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Consultation fee not found', 'CONSULTATION_FEE_NOT_FOUND');
  }

  await authorizeFeeAction(prisma, actor, 'DELETE', existing.branchId);

  const updated = await prisma.$transaction(async (tx) => {
    const deactivated = await tx.consultationFee.update({
      where: { id: existing.id },
      data: { isActive: false, updatedById: actor.userId },
      include: feeInclude,
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'CONSULTATION_FEE_DEACTIVATED',
      entityType: 'CONSULTATION_FEE',
      entityId: existing.id,
      metadata: {
        branchId: existing.branchId,
        feeName: existing.feeName,
        consultationType: existing.consultationType,
      },
      context,
    });

    return deactivated;
  });

  return toFeeSummary(updated);
}
